package finance

import (
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
)

// DupCandidate is the minimum needed to compare two transactions for duplication.
type DupCandidate struct {
	Date   string
	Amount int64
	Payee  string
}

// IsProbableDuplicate: same amount, and either the same day or within 3 days with a similar payee.
func IsProbableDuplicate(a, b DupCandidate) bool {
	if a.Amount != b.Amount {
		return false
	}
	da, err1 := time.Parse("2006-01-02", a.Date)
	db, err2 := time.Parse("2006-01-02", b.Date)
	if err1 != nil || err2 != nil {
		return false
	}
	days := da.Sub(db).Hours() / 24
	if days < 0 {
		days = -days
	}
	if days == 0 {
		return true
	}
	return days <= 3 && SimilarPayee(a.Payee, b.Payee)
}

// SimilarPayee compares normalized payee strings loosely (bank descriptors vary a lot).
func SimilarPayee(a, b string) bool {
	na, nb := normalize(a), normalize(b)
	if na == "" || nb == "" {
		return true
	}
	if strings.Contains(na, nb) || strings.Contains(nb, na) {
		return true
	}
	if len(na) >= 6 && len(nb) >= 6 && na[:6] == nb[:6] {
		return true
	}
	ta, tb := tokens(a), tokens(b)
	if len(ta) == 0 || len(tb) == 0 {
		return false
	}
	common := 0
	for t := range ta {
		if tb[t] {
			common++
		}
	}
	union := len(ta) + len(tb) - common
	return float64(common)/float64(union) >= 0.5
}

func normalize(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func tokens(s string) map[string]bool {
	out := map[string]bool{}
	for _, f := range strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) }) {
		if len(f) >= 3 {
			out[f] = true
		}
	}
	return out
}

// Rule auto-categorizes transactions by payee / description.
type Rule struct {
	ID           string  `json:"id"`
	Field        string  `json:"field"`     // payee | description | any
	MatchType    string  `json:"matchType"` // contains | equals | regex
	Pattern      string  `json:"pattern"`
	CategoryID   *string `json:"categoryId"`
	MarkTransfer bool    `json:"markTransfer"`
	Priority     int     `json:"priority"`
}

var (
	reMu    sync.Mutex
	reCache = map[string]*regexp.Regexp{}
)

func compiled(p string) *regexp.Regexp {
	reMu.Lock()
	defer reMu.Unlock()
	if re, ok := reCache[p]; ok {
		return re
	}
	re, err := regexp.Compile("(?i)" + p)
	if err != nil {
		re = nil
	}
	reCache[p] = re
	return re
}

// ValidPattern reports whether a rule's pattern compiles (for regex rules).
func ValidPattern(matchType, pattern string) bool {
	if strings.TrimSpace(pattern) == "" {
		return false
	}
	if matchType == "regex" {
		_, err := regexp.Compile("(?i)" + pattern)
		return err == nil
	}
	return true
}

// Matches reports whether the rule applies to a transaction's payee / description.
func (r Rule) Matches(payee, description string) bool {
	var fields []string
	switch r.Field {
	case "payee":
		fields = []string{payee}
	case "description":
		fields = []string{description}
	default:
		fields = []string{payee, description}
	}
	for _, f := range fields {
		switch r.MatchType {
		case "equals":
			if strings.EqualFold(strings.TrimSpace(f), strings.TrimSpace(r.Pattern)) {
				return true
			}
		case "regex":
			if re := compiled(r.Pattern); re != nil && re.MatchString(f) {
				return true
			}
		default:
			if strings.Contains(strings.ToLower(f), strings.ToLower(r.Pattern)) {
				return true
			}
		}
	}
	return false
}

// FirstMatch returns the first matching rule; rules must already be sorted by priority.
func FirstMatch(rules []Rule, payee, description string) *Rule {
	for i := range rules {
		if rules[i].Matches(payee, description) {
			return &rules[i]
		}
	}
	return nil
}
