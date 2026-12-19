package api

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nickprivalov/cash-flow/server/internal/finance"
	"github.com/nickprivalov/cash-flow/server/internal/importer"
)

type importBody struct {
	MoneylineID      string            `json:"moneylineId"`
	Filename         string            `json:"filename"`
	Content          string            `json:"content"`
	Mapping          *importer.Mapping `json:"mapping"`
	SkipRows         []int             `json:"skipRows"`
	NotDuplicateRows []int             `json:"notDuplicateRows"`
	SaveProfile      string            `json:"saveProfile"`
}

// previewRow is a parsed row plus what would happen to it.
type previewRow struct {
	importer.Txn
	Status    string     `json:"status"` // new | exact | possible | error
	Duplicate *dupTarget `json:"duplicate,omitempty"`
}

type dupTarget struct {
	ID          string `json:"id"`
	PostedOn    string `json:"postedOn"`
	Payee       string `json:"payee"`
	AmountCents int64  `json:"amountCents"`
}

// externalID: the file's own id (OFX FITID / CSV id column), else a content hash with an occurrence counter
// so re-importing the same file is recognized exactly, while two identical coffees on one day stay distinct.
func externalIDs(txns []importer.Txn, format string) []string {
	out := make([]string, len(txns))
	seen := map[string]int{}
	for i, t := range txns {
		if t.ExternalID != "" {
			out[i] = format + ":" + t.ExternalID
			continue
		}
		key := fmt.Sprintf("%s|%d|%s", t.Date, t.AmountCents, strings.ToLower(strings.TrimSpace(t.Payee)))
		seen[key]++
		h := sha1.Sum([]byte(fmt.Sprintf("%s|%d", key, seen[key])))
		out[i] = "hash:" + hex.EncodeToString(h[:12])
	}
	return out
}

func (s *Server) analyzeImport(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}, b importBody) (*importer.Result, []previewRow, []string, error) {
	res, err := importer.Parse(b.Content, b.Mapping)
	if err != nil {
		return nil, nil, nil, badRequest("%v", err)
	}
	ids := externalIDs(res.Txns, res.Format)
	rows := make([]previewRow, len(res.Txns))
	for i, t := range res.Txns {
		row := previewRow{Txn: t, Status: "new"}
		switch {
		case t.Error != "":
			row.Status = "error"
		default:
			var exists bool
			if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM transactions WHERE moneyline_id = $1 AND external_id = $2)
				OR EXISTS (SELECT 1 FROM ignored_external_ids WHERE moneyline_id = $1 AND external_id = $2)`, b.MoneylineID, ids[i]).Scan(&exists); err != nil {
				return nil, nil, nil, err
			}
			if exists {
				row.Status = "exact"
				break
			}
			dup, err := findDuplicate(ctx, q, b.MoneylineID, finance.DupCandidate{Date: t.Date, Amount: t.AmountCents, Payee: t.Payee},
				[]string{"manual", "import", "simplefin"})
			if err != nil {
				return nil, nil, nil, err
			}
			if dup != nil {
				row.Status = "possible"
				var d dupTarget
				if err := q.QueryRow(ctx, `SELECT id, posted_on::text, payee, amount_cents FROM transactions WHERE id = $1`, *dup).
					Scan(&d.ID, &d.PostedOn, &d.Payee, &d.AmountCents); err != nil {
					return nil, nil, nil, err
				}
				row.Duplicate = &d
			}
		}
		rows[i] = row
	}
	return res, rows, ids, nil
}

func (s *Server) routesImports(auth func(string, handlerFunc)) {
	auth("POST /api/imports/preview", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b importBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if !isUUID(b.MoneylineID) {
			return badRequest("choose a moneyline")
		}
		if err := s.requireMoneyline(r.Context(), u, b.MoneylineID); err != nil {
			return err
		}
		res, rows, _, err := s.analyzeImport(r.Context(), s.db, b)
		if err != nil {
			return err
		}
		return ok(w, map[string]any{
			"format": res.Format, "headers": res.Headers, "sampleRows": res.SampleRows, "mapping": res.Mapping,
			"rows": rows, "balanceCents": res.Balance, "balanceDate": res.BalanceDate,
		})
	})

	auth("POST /api/imports/commit", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b importBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if !isUUID(b.MoneylineID) {
			return badRequest("choose a moneyline")
		}
		if err := s.requireMoneyline(r.Context(), u, b.MoneylineID); err != nil {
			return err
		}
		skip := map[int]bool{}
		for _, n := range b.SkipRows {
			skip[n] = true
		}
		notDup := map[int]bool{}
		for _, n := range b.NotDuplicateRows {
			notDup[n] = true
		}
		var batchID string
		inserted, flagged, skipped := 0, 0, 0
		err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			res, rows, ids, err := s.analyzeImport(r.Context(), tx, b)
			if err != nil {
				return err
			}
			rules, err := s.loadRules(r.Context(), tx)
			if err != nil {
				return err
			}
			name := trimmed(b.Filename, 200)
			if name == "" {
				name = "statement"
			}
			if err := tx.QueryRow(r.Context(), `INSERT INTO import_batches (moneyline_id, filename, format, created_by)
				VALUES ($1, $2, $3, $4) RETURNING id`, b.MoneylineID, name, res.Format, u.ID).Scan(&batchID); err != nil {
				return err
			}
			for i, row := range rows {
				if row.Status == "error" || row.Status == "exact" || skip[row.Row] {
					skipped++
					continue
				}
				var dupOf *string
				if row.Status == "possible" && !notDup[row.Row] {
					dupOf = &row.Duplicate.ID
					flagged++
				}
				ext := ids[i]
				if _, err := insertTxn(r.Context(), tx, rules, newTxn{MoneylineID: b.MoneylineID, PostedOn: row.Date,
					AmountCents: row.AmountCents, Payee: row.Payee, Description: row.Description, Source: "import",
					ExternalID: &ext, ImportBatchID: &batchID, DuplicateOf: dupOf, CreatedBy: &u.ID}); err != nil {
					return err
				}
				inserted++
			}
			if _, err := tx.Exec(r.Context(), `UPDATE import_batches SET row_count = $2 WHERE id = $1`, batchID, inserted); err != nil {
				return err
			}
			if res.Balance != nil {
				if _, err := tx.Exec(r.Context(), `INSERT INTO balances (moneyline_id, as_of, balance_cents, source) VALUES ($1, $2, $3, 'import')
					ON CONFLICT (moneyline_id, as_of) DO UPDATE SET balance_cents = EXCLUDED.balance_cents, source = 'import'`,
					b.MoneylineID, res.BalanceDate, *res.Balance); err != nil {
					return err
				}
			}
			if name := trimmed(b.SaveProfile, 80); name != "" && res.Mapping != nil {
				if _, err := tx.Exec(r.Context(), `INSERT INTO import_profiles (name, moneyline_id, mapping) VALUES ($1, $2, $3)
					ON CONFLICT (name) DO UPDATE SET moneyline_id = EXCLUDED.moneyline_id, mapping = EXCLUDED.mapping`,
					name, b.MoneylineID, res.Mapping); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		return ok(w, map[string]any{"batchId": batchID, "inserted": inserted, "flagged": flagged, "skipped": skipped})
	})

	auth("GET /api/imports", func(w http.ResponseWriter, r *http.Request, u *User) error {
		a := args{}
		rows, _ := s.db.Query(r.Context(), `SELECT b.id, b.moneyline_id, m.name, b.filename, b.format, b.row_count, cu.display_name, b.created_at
			FROM import_batches b JOIN moneylines m ON m.id = b.moneyline_id LEFT JOIN users cu ON cu.id = b.created_by
			WHERE `+visibleSQL("m", u, &a)+` ORDER BY b.created_at DESC LIMIT 50`, a...)
		type batch struct {
			ID            string    `json:"id"`
			MoneylineID   string    `json:"moneylineId"`
			MoneylineName string    `json:"moneylineName"`
			Filename      string    `json:"filename"`
			Format        string    `json:"format"`
			RowCount      int       `json:"rowCount"`
			CreatedBy     *string   `json:"createdBy"`
			CreatedAt     time.Time `json:"createdAt"`
		}
		list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[batch])
		if err != nil {
			return err
		}
		return ok(w, list)
	})

	// Undo an import: deletes the batch and every transaction it created.
	auth("DELETE /api/imports/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var mid string
		if err := s.db.QueryRow(r.Context(), `SELECT moneyline_id FROM import_batches WHERE id = $1`, id).Scan(&mid); err != nil {
			return err
		}
		if err := s.requireMoneyline(r.Context(), u, mid); err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM import_batches WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("GET /api/import-profiles", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		type profile struct {
			ID          string           `json:"id"`
			Name        string           `json:"name"`
			MoneylineID *string          `json:"moneylineId"`
			Mapping     importer.Mapping `json:"mapping"`
		}
		rows, _ := s.db.Query(r.Context(), `SELECT id, name, moneyline_id, mapping FROM import_profiles ORDER BY name`)
		list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[profile])
		if err != nil {
			return err
		}
		return ok(w, list)
	})

	auth("DELETE /api/import-profiles/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM import_profiles WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})
}
