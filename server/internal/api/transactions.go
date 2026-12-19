package api

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nickprivalov/cash-flow/server/internal/finance"
)

// TransferPeer is the other side of a transfer. Hidden = it lives in a moneyline outside the view.
type TransferPeer struct {
	ID            *string `json:"id"`
	MoneylineID   *string `json:"moneylineId"`
	MoneylineName *string `json:"moneylineName"`
	Hidden        bool    `json:"hidden"`
}

// Split is one category portion of a transaction.
type Split struct {
	ID           string  `json:"id"`
	CategoryID   *string `json:"categoryId"`
	CategoryName *string `json:"categoryName"`
	AmountCents  int64   `json:"amountCents"`
	Note         string  `json:"note"`
}

// Transaction is a line item on a moneyline.
type Transaction struct {
	ID            string        `json:"id"`
	MoneylineID   string        `json:"moneylineId"`
	MoneylineName string        `json:"moneylineName"`
	PostedOn      string        `json:"postedOn"`
	AmountCents   int64         `json:"amountCents"`
	Payee         string        `json:"payee"`
	Description   string        `json:"description"`
	CategoryID    *string       `json:"categoryId"`
	CategoryName  *string       `json:"categoryName"`
	CategoryColor *string       `json:"categoryColor"`
	Notes         string        `json:"notes"`
	Pending       bool          `json:"pending"`
	IsTransfer    bool          `json:"isTransfer"`
	TransferPeer  *TransferPeer `json:"transferPeer"`
	Source        string        `json:"source"`
	ImportBatchID *string       `json:"importBatchId"`
	ReviewStatus  string        `json:"reviewStatus"`
	DuplicateOf   *string       `json:"duplicateOf"`
	CreatedBy     *string       `json:"createdBy"`
	CreatedAt     time.Time     `json:"createdAt"`
	Splits        []Split       `json:"splits"`
}

// txnSelect needs a peer-scope expression (on alias pm) substituted for %s.
const txnSelect = `SELECT t.id, t.moneyline_id, m.name, t.posted_on::text, t.amount_cents, t.payee, t.description,
	t.category_id, c.name, COALESCE(c.color, pc.color), t.notes, t.pending, t.is_transfer,
	t.transfer_peer_id, pm.id, pm.name, COALESCE(%s, false),
	t.source, t.import_batch_id, t.review_status, t.duplicate_of, cu.display_name, t.created_at
	FROM transactions t
	JOIN moneylines m ON m.id = t.moneyline_id
	LEFT JOIN categories c ON c.id = t.category_id
	LEFT JOIN categories pc ON pc.id = c.parent_id
	LEFT JOIN transactions pt ON pt.id = t.transfer_peer_id
	LEFT JOIN moneylines pm ON pm.id = pt.moneyline_id
	LEFT JOIN users cu ON cu.id = t.created_by`

func scanTxn(row pgx.CollectableRow) (Transaction, error) {
	var t Transaction
	var peerID, peerMID, peerMName *string
	var peerVisible bool
	err := row.Scan(&t.ID, &t.MoneylineID, &t.MoneylineName, &t.PostedOn, &t.AmountCents, &t.Payee, &t.Description,
		&t.CategoryID, &t.CategoryName, &t.CategoryColor, &t.Notes, &t.Pending, &t.IsTransfer,
		&peerID, &peerMID, &peerMName, &peerVisible,
		&t.Source, &t.ImportBatchID, &t.ReviewStatus, &t.DuplicateOf, &t.CreatedBy, &t.CreatedAt)
	if peerID != nil {
		if peerVisible {
			t.TransferPeer = &TransferPeer{ID: peerID, MoneylineID: peerMID, MoneylineName: peerMName}
		} else {
			t.TransferPeer = &TransferPeer{Hidden: true}
		}
	}
	t.Splits = []Split{}
	return t, err
}

// queryTxns runs txnSelect with extra WHERE/ORDER (using the same args builder) and attaches splits.
func (s *Server) queryTxns(ctx context.Context, u *User, v view, a *args, where string) ([]Transaction, error) {
	peerScope := scopeSQL("pm", u, v, a)
	rows, _ := s.db.Query(ctx, fmt.Sprintf(txnSelect, peerScope)+" "+where, *a...)
	list, err := pgx.CollectRows(rows, scanTxn)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return list, nil
	}
	idx := map[string]int{}
	ids := make([]string, len(list))
	for i, t := range list {
		idx[t.ID], ids[i] = i, t.ID
	}
	srows, _ := s.db.Query(ctx, `SELECT s.transaction_id, s.id, s.category_id, c.name, s.amount_cents, s.note
		FROM transaction_splits s LEFT JOIN categories c ON c.id = s.category_id
		WHERE s.transaction_id = ANY($1::uuid[]) ORDER BY s.amount_cents`, ids)
	var tid string
	var sp Split
	_, err = pgx.ForEachRow(srows, []any{&tid, &sp.ID, &sp.CategoryID, &sp.CategoryName, &sp.AmountCents, &sp.Note}, func() error {
		list[idx[tid]].Splits = append(list[idx[tid]].Splits, sp)
		return nil
	})
	return list, err
}

func (s *Server) getTxn(ctx context.Context, u *User, id string) (*Transaction, error) {
	a := args{}
	where := "WHERE t.id = " + a.add(id) + " AND " + visibleSQL("m", u, &a)
	list, err := s.queryTxns(ctx, u, view{all: true}, &a, where)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, errNotFound
	}
	return &list[0], nil
}

// ---------- rules ----------

func (s *Server) loadRules(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}) ([]finance.Rule, error) {
	rows, _ := q.Query(ctx, `SELECT id, field, match_type, pattern, category_id, mark_transfer, priority FROM rules
		ORDER BY priority DESC, created_at`)
	return pgx.CollectRows(rows, pgx.RowToStructByPos[finance.Rule])
}

// newTxn is what every insert path (manual, import, SimpleFin) provides.
type newTxn struct {
	MoneylineID   string
	PostedOn      string
	AmountCents   int64
	Payee         string
	Description   string
	CategoryID    *string
	Notes         string
	Pending       bool
	Source        string
	ExternalID    *string
	ImportBatchID *string
	DuplicateOf   *string
	CreatedBy     *string
}

// insertTxn applies auto-categorize rules when no category is given.
func insertTxn(ctx context.Context, tx pgx.Tx, rules []finance.Rule, t newTxn) (string, error) {
	isTransfer := false
	if t.CategoryID == nil {
		if r := finance.FirstMatch(rules, t.Payee, t.Description); r != nil {
			t.CategoryID, isTransfer = r.CategoryID, r.MarkTransfer
			if isTransfer {
				t.CategoryID = nil
			}
		}
	}
	status := "ok"
	if t.DuplicateOf != nil {
		status = "possible_duplicate"
	}
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO transactions (moneyline_id, posted_on, amount_cents, payee, description, category_id,
		notes, pending, is_transfer, source, external_id, import_batch_id, review_status, duplicate_of, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
		t.MoneylineID, t.PostedOn, t.AmountCents, trimmed(t.Payee, 300), trimmed(t.Description, 1000), t.CategoryID,
		t.Notes, t.Pending, isTransfer, t.Source, t.ExternalID, t.ImportBatchID, status, t.DuplicateOf, t.CreatedBy).Scan(&id)
	return id, err
}

// findDuplicate looks for an existing settled transaction on the moneyline that looks like t.
// sources limits which existing rows count (e.g. SimpleFin checks manual + imported rows).
func findDuplicate(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, moneylineID string, t finance.DupCandidate, sources []string) (*string, error) {
	rows, _ := q.Query(ctx, `SELECT id, posted_on::text, payee FROM transactions
		WHERE moneyline_id = $1 AND amount_cents = $2 AND review_status = 'ok' AND source = ANY($4)
		  AND posted_on BETWEEN $3::date - 3 AND $3::date + 3
		ORDER BY abs(posted_on - $3::date)`, moneylineID, t.Amount, t.Date, sources)
	type cand struct{ ID, Date, Payee string }
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[cand])
	if err != nil {
		return nil, err
	}
	for _, c := range list {
		if finance.IsProbableDuplicate(t, finance.DupCandidate{Date: c.Date, Amount: t.Amount, Payee: c.Payee}) {
			id := c.ID
			return &id, nil
		}
	}
	return nil, nil
}

type splitBody struct {
	CategoryID  *string `json:"categoryId"`
	AmountCents int64   `json:"amountCents"`
	Note        string  `json:"note"`
}

func (s *Server) routesTransactions(auth func(string, handlerFunc)) {
	auth("GET /api/transactions", func(w http.ResponseWriter, r *http.Request, u *User) error {
		v, err := s.parseView(r.Context(), r)
		if err != nil {
			return err
		}
		q := r.URL.Query()
		a := args{}
		conds := []string{scopeSQL("m", u, v, &a)}
		if id := q.Get("moneylineId"); id != "" {
			if !isUUID(id) {
				return badRequest("bad moneylineId")
			}
			conds = append(conds, "t.moneyline_id = "+a.add(id))
		}
		switch cat := q.Get("categoryId"); {
		case cat == "none":
			conds = append(conds, "t.category_id IS NULL AND NOT t.is_transfer AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)")
		case cat != "":
			if !isUUID(cat) {
				return badRequest("bad categoryId")
			}
			p := a.add(cat)
			conds = append(conds, "NOT t.is_transfer AND EXISTS (SELECT 1 FROM txn_lines l JOIN categories lc ON lc.id = l.category_id WHERE l.transaction_id = t.id AND (lc.id = "+p+" OR lc.parent_id = "+p+"))")
		}
		if from := q.Get("from"); validDate(from) {
			conds = append(conds, "t.posted_on >= "+a.add(from)+"::date")
		}
		if to := q.Get("to"); validDate(to) {
			conds = append(conds, "t.posted_on <= "+a.add(to)+"::date")
		}
		if text := strings.TrimSpace(q.Get("q")); text != "" {
			p := a.add("%" + strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(text) + "%")
			conds = append(conds, "(t.payee ILIKE "+p+" OR t.description ILIKE "+p+" OR t.notes ILIKE "+p+")")
		}
		switch q.Get("type") {
		case "expense":
			conds = append(conds, "NOT t.is_transfer AND t.amount_cents < 0")
		case "income":
			conds = append(conds, "NOT t.is_transfer AND t.amount_cents > 0")
		case "transfer":
			conds = append(conds, "t.is_transfer")
		case "nontransfer":
			conds = append(conds, "NOT t.is_transfer")
		}
		if q.Get("includeDuplicates") != "true" {
			conds = append(conds, "t.review_status = 'ok'")
		}
		where := "WHERE " + strings.Join(conds, " AND ")
		var total int
		countArgs := append(args{}, a...)
		if err := s.db.QueryRow(r.Context(), `SELECT count(*) FROM transactions t JOIN moneylines m ON m.id = t.moneyline_id `+where, countArgs...).Scan(&total); err != nil {
			return err
		}
		limit := queryInt(r, "limit", 50, 1, 500)
		offset := queryInt(r, "offset", 0, 0, 1<<30)
		order := "t.posted_on DESC, t.created_at DESC"
		switch q.Get("sort") {
		case "amount":
			order = "t.amount_cents, t.posted_on DESC"
		case "-amount":
			order = "t.amount_cents DESC, t.posted_on DESC"
		case "date":
			order = "t.posted_on, t.created_at"
		}
		list, err := s.queryTxns(r.Context(), u, v, &a, fmt.Sprintf("%s ORDER BY %s LIMIT %d OFFSET %d", where, order, limit, offset))
		if err != nil {
			return err
		}
		return ok(w, map[string]any{"items": list, "total": total})
	})

	auth("POST /api/transactions", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b struct {
			MoneylineID string  `json:"moneylineId"`
			PostedOn    string  `json:"postedOn"`
			AmountCents int64   `json:"amountCents"`
			Payee       string  `json:"payee"`
			Description string  `json:"description"`
			CategoryID  *string `json:"categoryId"`
			Notes       string  `json:"notes"`
			Pending     bool    `json:"pending"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if !isUUID(b.MoneylineID) {
			return badRequest("moneylineId is required")
		}
		if err := s.requireMoneyline(r.Context(), u, b.MoneylineID); err != nil {
			return err
		}
		if !validDate(b.PostedOn) {
			return badRequest("postedOn must be YYYY-MM-DD")
		}
		if b.AmountCents == 0 {
			return badRequest("amount cannot be zero")
		}
		var id string
		err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			rules, err := s.loadRules(r.Context(), tx)
			if err != nil {
				return err
			}
			id, err = insertTxn(r.Context(), tx, rules, newTxn{MoneylineID: b.MoneylineID, PostedOn: b.PostedOn, AmountCents: b.AmountCents,
				Payee: b.Payee, Description: b.Description, CategoryID: b.CategoryID, Notes: b.Notes, Pending: b.Pending,
				Source: "manual", CreatedBy: &u.ID})
			return err
		})
		if err != nil {
			return err
		}
		t, err := s.getTxn(r.Context(), u, id)
		if err != nil {
			return err
		}
		return writeJSON(w, http.StatusCreated, t)
	})

	auth("PATCH /api/transactions/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.requireTransaction(r.Context(), u, id); err != nil {
			return err
		}
		var b struct {
			MoneylineID optional[string]      `json:"moneylineId"`
			PostedOn    optional[string]      `json:"postedOn"`
			AmountCents optional[int64]       `json:"amountCents"`
			Payee       optional[string]      `json:"payee"`
			Description optional[string]      `json:"description"`
			CategoryID  optional[string]      `json:"categoryId"`
			Notes       optional[string]      `json:"notes"`
			Pending     optional[bool]        `json:"pending"`
			Splits      optional[[]splitBody] `json:"splits"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		var p patch
		if b.MoneylineID.Set {
			if b.MoneylineID.Value == nil || !isUUID(*b.MoneylineID.Value) {
				return badRequest("bad moneylineId")
			}
			if err := s.requireMoneyline(r.Context(), u, *b.MoneylineID.Value); err != nil {
				return err
			}
			p.set("moneyline_id", *b.MoneylineID.Value)
		}
		if b.PostedOn.Set {
			if b.PostedOn.Value == nil || !validDate(*b.PostedOn.Value) {
				return badRequest("postedOn must be YYYY-MM-DD")
			}
			p.set("posted_on", *b.PostedOn.Value)
		}
		if b.AmountCents.Set {
			if b.AmountCents.Value == nil || *b.AmountCents.Value == 0 {
				return badRequest("amount cannot be zero")
			}
			p.set("amount_cents", *b.AmountCents.Value)
		}
		for col, o := range map[string]optional[string]{"payee": b.Payee, "description": b.Description, "notes": b.Notes} {
			if o.Set {
				v := ""
				if o.Value != nil {
					v = *o.Value
				}
				p.set(col, v)
			}
		}
		patchField(&p, "category_id", b.CategoryID)
		if b.CategoryID.Set && b.CategoryID.Value != nil {
			p.set("is_transfer", false) // categorizing means it's not a transfer
		}
		if b.Pending.Set && b.Pending.Value != nil {
			p.set("pending", *b.Pending.Value)
		}
		// Categorizing or splitting a transfer turns it back into spending/income: drop its transfer link too.
		unlink := (b.CategoryID.Set && b.CategoryID.Value != nil) || (b.Splits.Set && b.Splits.Value != nil && len(*b.Splits.Value) > 0)
		err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			if len(p.sets) > 0 {
				sql := "UPDATE transactions SET " + strings.Join(p.sets, ", ") + " WHERE id = " + p.a.add(id)
				if _, err := tx.Exec(r.Context(), sql, p.a...); err != nil {
					return err
				}
			}
			if unlink {
				if err := unlinkPeers(r.Context(), tx, []string{id}); err != nil {
					return err
				}
			}
			if b.Splits.Set {
				if _, err := tx.Exec(r.Context(), `DELETE FROM transaction_splits WHERE transaction_id = $1`, id); err != nil {
					return err
				}
				if b.Splits.Value != nil {
					for _, sp := range *b.Splits.Value {
						if _, err := tx.Exec(r.Context(), `INSERT INTO transaction_splits (transaction_id, category_id, amount_cents, note) VALUES ($1, $2, $3, $4)`,
							id, sp.CategoryID, sp.AmountCents, trimmed(sp.Note, 300)); err != nil {
							return err
						}
					}
					if len(*b.Splits.Value) > 0 {
						if _, err := tx.Exec(r.Context(), `UPDATE transactions SET category_id = NULL, is_transfer = false WHERE id = $1`, id); err != nil {
							return err
						}
					}
				}
			}
			// Splits must add up to the transaction amount.
			var amount, splitSum int64
			var n int
			if err := tx.QueryRow(r.Context(), `SELECT t.amount_cents, COALESCE(sum(s.amount_cents), 0)::bigint, count(s.id)::int
				FROM transactions t LEFT JOIN transaction_splits s ON s.transaction_id = t.id WHERE t.id = $1 GROUP BY t.id`, id).Scan(&amount, &splitSum, &n); err != nil {
				return err
			}
			if n > 0 && amount != splitSum {
				return badRequest("splits add up to %s but the transaction is %s", cents(splitSum), cents(amount))
			}
			return nil
		})
		if err != nil {
			return err
		}
		t, err := s.getTxn(r.Context(), u, id)
		if err != nil {
			return err
		}
		return ok(w, t)
	})

	auth("DELETE /api/transactions/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.requireTransaction(r.Context(), u, id); err != nil {
			return err
		}
		err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			return deleteTxns(r.Context(), tx, []string{id})
		})
		if err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("POST /api/transactions/bulk", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b struct {
			IDs        []string `json:"ids"`
			Action     string   `json:"action"` // categorize | delete
			CategoryID *string  `json:"categoryId"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		for _, id := range b.IDs {
			if !isUUID(id) {
				return badRequest("bad id")
			}
		}
		a := args{b.IDs}
		visible := `id IN (SELECT t.id FROM transactions t JOIN moneylines m ON m.id = t.moneyline_id WHERE t.id = ANY($1::uuid[]) AND ` + visibleSQL("m", u, &a) + `)`
		var n int64
		switch b.Action {
		case "categorize":
			p := a.add(b.CategoryID)
			err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
				rows, _ := tx.Query(r.Context(), `UPDATE transactions SET category_id = `+p+`, is_transfer = false WHERE `+visible+
					` AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = transactions.id) RETURNING id`, a...)
				ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
				if err != nil {
					return err
				}
				n = int64(len(ids))
				return unlinkPeers(r.Context(), tx, ids)
			})
			if err != nil {
				return err
			}
		case "delete":
			err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
				rows, _ := tx.Query(r.Context(), `SELECT id FROM transactions WHERE `+visible, a...)
				ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
				if err != nil {
					return err
				}
				n = int64(len(ids))
				return deleteTxns(r.Context(), tx, ids)
			})
			if err != nil {
				return err
			}
		default:
			return badRequest("unknown action")
		}
		return ok(w, map[string]int64{"updated": n})
	})

	// Mark / link / unlink a transfer.
	auth("POST /api/transactions/{id}/transfer", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		mid, err := s.requireTransaction(r.Context(), u, id)
		if err != nil {
			return err
		}
		var b struct {
			IsTransfer bool    `json:"isTransfer"`
			PeerID     *string `json:"peerId"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if b.PeerID != nil {
			if !b.IsTransfer || !isUUID(*b.PeerID) || *b.PeerID == id {
				return badRequest("bad peerId")
			}
			pmid, err := s.requireTransaction(r.Context(), u, *b.PeerID)
			if err != nil {
				return err
			}
			if pmid == mid {
				return badRequest("a transfer needs two different moneylines")
			}
		}
		err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			return linkTransfer(r.Context(), tx, id, b.IsTransfer, b.PeerID)
		})
		if err != nil {
			return err
		}
		t, err := s.getTxn(r.Context(), u, id)
		if err != nil {
			return err
		}
		return ok(w, t)
	})

	auth("GET /api/transactions/{id}/transfer-candidates", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.requireTransaction(r.Context(), u, id); err != nil {
			return err
		}
		a := args{}
		p := a.add(id)
		where := `WHERE ` + visibleSQL("m", u, &a) + ` AND t.id <> ` + p + ` AND t.transfer_peer_id IS NULL AND t.review_status = 'ok'
			AND t.moneyline_id <> (SELECT moneyline_id FROM transactions WHERE id = ` + p + `)
			AND t.amount_cents = -(SELECT amount_cents FROM transactions WHERE id = ` + p + `)
			AND abs(t.posted_on - (SELECT posted_on FROM transactions WHERE id = ` + p + `)) <= 7
			ORDER BY abs(t.posted_on - (SELECT posted_on FROM transactions WHERE id = ` + p + `)) LIMIT 20`
		list, err := s.queryTxns(r.Context(), u, view{all: true}, &a, where)
		if err != nil {
			return err
		}
		return ok(w, list)
	})
}

// linkTransfer clears old links on both sides, then marks (and optionally pairs) the transfer.
// unlinkPeers clears the transfer link on the given transactions and on whatever they were linked to.
func unlinkPeers(ctx context.Context, tx pgx.Tx, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE transactions SET transfer_peer_id = NULL
		WHERE transfer_peer_id = ANY($1::uuid[]) OR id = ANY($1::uuid[])`, ids)
	return err
}

func linkTransfer(ctx context.Context, tx pgx.Tx, id string, isTransfer bool, peerID *string) error {
	ids := []string{id}
	if peerID != nil {
		ids = append(ids, *peerID)
	}
	// Unlink old peers of either side.
	if err := unlinkPeers(ctx, tx, ids); err != nil {
		return err
	}
	if !isTransfer {
		_, err := tx.Exec(ctx, `UPDATE transactions SET is_transfer = false WHERE id = $1`, id)
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE transactions SET is_transfer = true, category_id = NULL WHERE id = ANY($1::uuid[])`, ids); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM transaction_splits WHERE transaction_id = ANY($1::uuid[])`, ids); err != nil {
		return err
	}
	if peerID != nil {
		if _, err := tx.Exec(ctx, `UPDATE transactions SET transfer_peer_id = $2 WHERE id = $1`, id, *peerID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE transactions SET transfer_peer_id = $1 WHERE id = $2`, id, *peerID); err != nil {
			return err
		}
	}
	return nil
}

// deleteTxns removes transactions and remembers their external ids so syncs/imports don't re-add them.
// A transfer peer stays marked as a transfer but loses its link (ON DELETE SET NULL).
func deleteTxns(ctx context.Context, tx pgx.Tx, ids []string) error {
	if _, err := tx.Exec(ctx, `INSERT INTO ignored_external_ids (moneyline_id, external_id)
		SELECT moneyline_id, external_id FROM transactions WHERE id = ANY($1::uuid[]) AND external_id IS NOT NULL
		ON CONFLICT DO NOTHING`, ids); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `DELETE FROM transactions WHERE id = ANY($1::uuid[])`, ids)
	return err
}

func cents(c int64) string {
	sign := ""
	if c < 0 {
		sign, c = "-", -c
	}
	return fmt.Sprintf("%s$%d.%02d", sign, c/100, c%100)
}
