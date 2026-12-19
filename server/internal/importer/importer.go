// Package importer parses bank statement files (CSV with a column mapping, OFX/QFX).
package importer

import (
	"encoding/csv"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/nickprivalov/cash-flow/server/internal/finance"
)

// Txn is one parsed statement row. Error is set when the row could not be read.
type Txn struct {
	Row         int    `json:"row"`
	Date        string `json:"date"`
	AmountCents int64  `json:"amountCents"`
	Payee       string `json:"payee"`
	Description string `json:"description"`
	ExternalID  string `json:"externalId"`
	Error       string `json:"error,omitempty"`
}

// Mapping tells the CSV parser which column holds what. Column indexes are 0-based; -1 = none.
type Mapping struct {
	Delimiter         string `json:"delimiter"`
	HasHeader         bool   `json:"hasHeader"`
	SkipRows          int    `json:"skipRows"`
	DateColumn        int    `json:"dateColumn"`
	DateFormat        string `json:"dateFormat"` // auto | YMD | MDY | DMY
	AmountMode        string `json:"amountMode"` // single | split
	AmountColumn      int    `json:"amountColumn"`
	DebitColumn       int    `json:"debitColumn"`
	CreditColumn      int    `json:"creditColumn"`
	Invert            bool   `json:"invert"` // flip signs (e.g. card exports where purchases are positive)
	PayeeColumn       int    `json:"payeeColumn"`
	DescriptionColumn int    `json:"descriptionColumn"`
	ExternalIDColumn  int    `json:"externalIdColumn"`
}

// Result is a parsed file.
type Result struct {
	Format      string     `json:"format"` // csv | ofx
	Headers     []string   `json:"headers,omitempty"`
	SampleRows  [][]string `json:"sampleRows,omitempty"`
	Mapping     *Mapping   `json:"mapping,omitempty"`
	Txns        []Txn      `json:"transactions"`
	Balance     *int64     `json:"balanceCents,omitempty"`
	BalanceDate string     `json:"balanceDate,omitempty"`
}

// DetectFormat sniffs whether content is OFX/QFX or CSV.
func DetectFormat(content string) string {
	head := strings.ToUpper(content[:min(len(content), 2000)])
	if strings.Contains(head, "OFXHEADER") || strings.Contains(head, "<OFX>") {
		return "ofx"
	}
	return "csv"
}

// Parse reads any supported file. For CSV with a nil mapping, the mapping is guessed.
func Parse(content string, m *Mapping) (*Result, error) {
	content = strings.TrimPrefix(content, "\ufeff")
	if strings.TrimSpace(content) == "" {
		return nil, errors.New("file is empty")
	}
	if DetectFormat(content) == "ofx" {
		return ParseOFX(content)
	}
	return ParseCSV(content, m)
}

// ---------------- CSV ----------------

func detectDelimiter(firstLine string) string {
	best, bestN := ",", 0
	for _, d := range []string{",", ";", "\t", "|"} {
		if n := strings.Count(firstLine, d); n > bestN {
			best, bestN = d, n
		}
	}
	return best
}

func readCSV(content, delim string) ([][]string, error) {
	r := csv.NewReader(strings.NewReader(content))
	r.Comma = []rune(delim)[0]
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	r.TrimLeadingSpace = true
	rows, err := r.ReadAll()
	if err != nil {
		return nil, fmt.Errorf("read csv: %w", err)
	}
	out := rows[:0]
	for _, row := range rows {
		empty := true
		for _, c := range row {
			if strings.TrimSpace(c) != "" {
				empty = false
				break
			}
		}
		if !empty {
			out = append(out, row)
		}
	}
	return out, nil
}

// ParseCSV parses with the given mapping, or a guessed one when m is nil.
func ParseCSV(content string, m *Mapping) (*Result, error) {
	firstLine, _, _ := strings.Cut(content, "\n")
	delim := detectDelimiter(firstLine)
	if m != nil && m.Delimiter != "" {
		delim = m.Delimiter
	}
	rows, err := readCSV(content, delim)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, errors.New("no rows found")
	}
	if m == nil {
		g := GuessMapping(rows, delim)
		m = &g
	}
	if m.SkipRows > 0 {
		if m.SkipRows >= len(rows) {
			return nil, errors.New("skipped every row")
		}
		rows = rows[m.SkipRows:]
	}
	res := &Result{Format: "csv", Mapping: m}
	body := rows
	if m.HasHeader {
		res.Headers = rows[0]
		body = rows[1:]
	} else {
		for i := range rows[0] {
			res.Headers = append(res.Headers, fmt.Sprintf("Column %d", i+1))
		}
	}
	res.SampleRows = body[:min(len(body), 8)]
	offset := m.SkipRows + 1
	if m.HasHeader {
		offset++
	}
	for i, row := range body {
		res.Txns = append(res.Txns, parseRow(row, m, i+offset))
	}
	return res, nil
}

func cell(row []string, i int) string {
	if i < 0 || i >= len(row) {
		return ""
	}
	return strings.TrimSpace(row[i])
}

func parseRow(row []string, m *Mapping, rowNum int) Txn {
	t := Txn{Row: rowNum, Payee: cell(row, m.PayeeColumn), Description: cell(row, m.DescriptionColumn), ExternalID: cell(row, m.ExternalIDColumn)}
	if t.Payee == "" {
		t.Payee = t.Description
	}
	d, err := ParseDate(cell(row, m.DateColumn), m.DateFormat)
	if err != nil {
		t.Error = err.Error()
		return t
	}
	t.Date = d
	if m.AmountMode == "split" {
		debit, credit := cell(row, m.DebitColumn), cell(row, m.CreditColumn)
		var amt int64
		if debit != "" {
			v, err := finance.ParseAmount(debit)
			if err != nil {
				t.Error = "bad debit amount"
				return t
			}
			amt -= abs(v)
		}
		if credit != "" {
			v, err := finance.ParseAmount(credit)
			if err != nil {
				t.Error = "bad credit amount"
				return t
			}
			amt += abs(v)
		}
		if debit == "" && credit == "" {
			t.Error = "no amount"
			return t
		}
		t.AmountCents = amt
	} else {
		v, err := finance.ParseAmount(cell(row, m.AmountColumn))
		if err != nil {
			t.Error = "bad amount"
			return t
		}
		t.AmountCents = v
	}
	if m.Invert {
		t.AmountCents = -t.AmountCents
	}
	return t
}

func abs(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

var (
	reDate   = regexp.MustCompile(`(?i)date|posted`)
	reAmount = regexp.MustCompile(`(?i)^amount|amount$|^amt`)
	reDebit  = regexp.MustCompile(`(?i)debit|withdrawal|money out|outflow`)
	reCredit = regexp.MustCompile(`(?i)credit|deposit|money in|inflow`)
	rePayee  = regexp.MustCompile(`(?i)payee|merchant|name|description`)
	reDesc   = regexp.MustCompile(`(?i)memo|description|details|narrative`)
	reID     = regexp.MustCompile(`(?i)^(transaction )?id$|reference|fitid`)
)

// GuessMapping picks columns from header names, falling back to sniffing values.
func GuessMapping(rows [][]string, delim string) Mapping {
	m := Mapping{Delimiter: delim, DateColumn: -1, DateFormat: "auto", AmountMode: "single", AmountColumn: -1,
		DebitColumn: -1, CreditColumn: -1, PayeeColumn: -1, DescriptionColumn: -1, ExternalIDColumn: -1}
	head := rows[0]
	// A header row has no parseable date and no parseable amount.
	m.HasHeader = true
	for _, c := range head {
		if _, err := ParseDate(c, "auto"); err == nil {
			m.HasHeader = false
		}
	}
	if m.HasHeader {
		find := func(re *regexp.Regexp, skip ...int) int {
		outer:
			for i, h := range head {
				for _, s := range skip {
					if s == i {
						continue outer
					}
				}
				if re.MatchString(strings.TrimSpace(h)) {
					return i
				}
			}
			return -1
		}
		m.DateColumn = find(reDate)
		m.AmountColumn = find(reAmount, m.DateColumn)
		if m.AmountColumn < 0 {
			m.DebitColumn = find(reDebit)
			m.CreditColumn = find(reCredit, m.DebitColumn)
			if m.DebitColumn >= 0 || m.CreditColumn >= 0 {
				m.AmountMode = "split"
			}
		}
		m.PayeeColumn = find(rePayee, m.DateColumn, m.AmountColumn)
		m.DescriptionColumn = find(reDesc, m.DateColumn, m.AmountColumn, m.PayeeColumn)
		m.ExternalIDColumn = find(reID, m.DateColumn, m.AmountColumn, m.PayeeColumn, m.DescriptionColumn)
	}
	// Sniff values for anything still missing.
	sample := rows[len(rows)-1]
	if len(rows) > 1 {
		sample = rows[1]
	}
	if m.DateColumn < 0 {
		for i, c := range sample {
			if _, err := ParseDate(c, "auto"); err == nil {
				m.DateColumn = i
				break
			}
		}
	}
	if m.AmountColumn < 0 && m.AmountMode == "single" {
		for i, c := range sample {
			if i == m.DateColumn || !strings.ContainsAny(c, ".0123456789") {
				continue
			}
			if _, err := finance.ParseAmount(c); err == nil && strings.Contains(c, ".") {
				m.AmountColumn = i
				break
			}
		}
	}
	if m.PayeeColumn < 0 {
		longest := -1
		for i, c := range sample {
			if i != m.DateColumn && i != m.AmountColumn && (longest < 0 || len(c) > len(sample[longest])) {
				longest = i
			}
		}
		m.PayeeColumn = longest
	}
	return m
}

var dateLayouts = map[string][]string{
	"YMD": {"2006-01-02", "2006/01/02", "2006-1-2", "20060102", "2006-01-02T15:04:05", "2006-01-02 15:04:05", "2006-01-02T15:04:05Z07:00"},
	"MDY": {"01/02/2006", "1/2/2006", "01/02/06", "1/2/06", "01-02-2006", "1-2-2006", "Jan 2, 2006", "January 2, 2006", "Jan 02 2006"},
	"DMY": {"02/01/2006", "2/1/2006", "02/01/06", "2/1/06", "02-01-2006", "02.01.2006", "2 Jan 2006", "02 Jan 2006", "2-Jan-2006", "02-Jan-06"},
}

// ParseDate reads a statement date into ISO form. "auto" tries YMD, then MDY, then DMY.
func ParseDate(s, format string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", errors.New("no date")
	}
	order := []string{"YMD", "MDY", "DMY"}
	switch format {
	case "YMD", "MDY", "DMY":
		order = []string{format, "YMD"}
	}
	for _, key := range order {
		for _, layout := range dateLayouts[key] {
			if t, err := time.Parse(layout, s); err == nil && t.Year() > 1900 {
				return t.Format("2006-01-02"), nil
			}
		}
	}
	return "", fmt.Errorf("unreadable date %q", s)
}

// ---------------- OFX / QFX ----------------

var (
	reTxnStart = regexp.MustCompile(`(?i)<STMTTRN>`)
	reTxnEnd   = regexp.MustCompile(`(?i)</STMTTRN>|</BANKTRANLIST>`)
	reTag      = regexp.MustCompile(`(?i)<([A-Z0-9.]+)>([^<\r\n]*)`)
	reLedger   = regexp.MustCompile(`(?is)<LEDGERBAL>(.*?)(?:</LEDGERBAL>|<AVAILBAL>|$)`)
)

func tags(block string) map[string]string {
	out := map[string]string{}
	for _, m := range reTag.FindAllStringSubmatch(block, -1) {
		k := strings.ToUpper(m[1])
		if _, seen := out[k]; !seen {
			out[k] = strings.TrimSpace(m[2])
		}
	}
	return out
}

func ofxDate(s string) (string, error) {
	if len(s) < 8 {
		return "", fmt.Errorf("bad OFX date %q", s)
	}
	t, err := time.Parse("20060102", s[:8])
	if err != nil {
		return "", fmt.Errorf("bad OFX date %q", s)
	}
	return t.Format("2006-01-02"), nil
}

// ParseOFX handles both SGML (OFX 1.x, unclosed tags) and XML (OFX 2.x).
func ParseOFX(content string) (*Result, error) {
	norm := strings.ReplaceAll(content, "\r", "")
	res := &Result{Format: "ofx"}
	starts := reTxnStart.FindAllStringIndex(norm, -1)
	for i, st := range starts {
		// A block ends at its closing tag, the next block, or the end of the list (SGML may omit closers).
		end := len(norm)
		if i+1 < len(starts) {
			end = starts[i+1][0]
		}
		block := norm[st[1]:end]
		if loc := reTxnEnd.FindStringIndex(block); loc != nil {
			block = block[:loc[0]]
		}
		t := tags(block)
		txn := Txn{Row: i + 1, Payee: t["NAME"], Description: t["MEMO"], ExternalID: t["FITID"]}
		if txn.Payee == "" {
			txn.Payee = txn.Description
		}
		if d, err := ofxDate(t["DTPOSTED"]); err != nil {
			txn.Error = err.Error()
		} else {
			txn.Date = d
		}
		if v, err := finance.ParseAmount(t["TRNAMT"]); err != nil {
			txn.Error = "bad amount"
		} else {
			txn.AmountCents = v
		}
		res.Txns = append(res.Txns, txn)
	}
	if m := reLedger.FindStringSubmatch(norm); m != nil {
		t := tags(m[1])
		if v, err := finance.ParseAmount(t["BALAMT"]); err == nil {
			if d, err := ofxDate(t["DTASOF"]); err == nil {
				res.Balance, res.BalanceDate = &v, d
			}
		}
	}
	if len(res.Txns) == 0 && res.Balance == nil {
		return nil, errors.New("no OFX transactions found")
	}
	return res, nil
}
