package api

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"
)

const transferPairsSQL = `SELECT a.id, b.id FROM transactions a
	JOIN transactions b ON b.amount_cents = -a.amount_cents AND b.moneyline_id <> a.moneyline_id
	  AND abs(b.posted_on - a.posted_on) <= 4
	JOIN moneylines ma ON ma.id = a.moneyline_id
	JOIN moneylines mb ON mb.id = b.moneyline_id
	WHERE a.amount_cents < 0 AND NOT a.is_transfer AND NOT b.is_transfer
	  AND a.review_status = 'ok' AND b.review_status = 'ok' AND NOT a.pending AND NOT b.pending
	  AND NOT EXISTS (SELECT 1 FROM transfer_dismissals d WHERE d.a = LEAST(a.id, b.id) AND d.b = GREATEST(a.id, b.id))`

func (s *Server) transferPairs(ctx context.Context, u *User, limit int) ([][2]string, error) {
	a := args{}
	sql := transferPairsSQL + " AND a.posted_on > " + a.add(s.today().AddDate(0, 0, -120).Format("2006-01-02")) + "::date AND " + visibleSQL("ma", u, &a) + " AND " + visibleSQL("mb", u, &a) +
		" ORDER BY a.posted_on DESC LIMIT " + a.add(limit)
	rows, _ := s.db.Query(ctx, sql, a...)
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) ([2]string, error) {
		var p [2]string
		err := row.Scan(&p[0], &p[1])
		return p, err
	})
}

func (s *Server) txnsByID(ctx context.Context, u *User, ids []string) (map[string]Transaction, error) {
	out := map[string]Transaction{}
	if len(ids) == 0 {
		return out, nil
	}
	a := args{}
	where := "WHERE t.id = ANY(" + a.add(ids) + "::uuid[]) AND " + visibleSQL("m", u, &a)
	list, err := s.queryTxns(ctx, u, view{all: true}, &a, where)
	if err != nil {
		return nil, err
	}
	for _, t := range list {
		out[t.ID] = t
	}
	return out, nil
}

func (s *Server) routesReview(auth func(string, handlerFunc)) {
	auth("GET /api/review/count", func(w http.ResponseWriter, r *http.Request, u *User) error {
		a := args{}
		var dups int
		if err := s.db.QueryRow(r.Context(), `SELECT count(*) FROM transactions t JOIN moneylines m ON m.id = t.moneyline_id
			WHERE t.review_status = 'possible_duplicate' AND `+visibleSQL("m", u, &a), a...).Scan(&dups); err != nil {
			return err
		}
		pairs, err := s.transferPairs(r.Context(), u, 100)
		if err != nil {
			return err
		}
		return ok(w, map[string]int{"duplicates": dups, "transfers": len(pairs), "total": dups + len(pairs)})
	})

	auth("GET /api/review", func(w http.ResponseWriter, r *http.Request, u *User) error {
		a := args{}
		where := "WHERE t.review_status = 'possible_duplicate' AND " + visibleSQL("m", u, &a) + " ORDER BY t.posted_on DESC LIMIT 200"
		incoming, err := s.queryTxns(r.Context(), u, view{all: true}, &a, where)
		if err != nil {
			return err
		}
		var existingIDs []string
		for _, t := range incoming {
			if t.DuplicateOf != nil {
				existingIDs = append(existingIDs, *t.DuplicateOf)
			}
		}
		existing, err := s.txnsByID(r.Context(), u, existingIDs)
		if err != nil {
			return err
		}
		type dupPair struct {
			Incoming Transaction  `json:"incoming"`
			Existing *Transaction `json:"existing"`
		}
		dups := []dupPair{}
		for _, t := range incoming {
			p := dupPair{Incoming: t}
			if t.DuplicateOf != nil {
				if e, found := existing[*t.DuplicateOf]; found {
					p.Existing = &e
				}
			}
			dups = append(dups, p)
		}

		pairs, err := s.transferPairs(r.Context(), u, 100)
		if err != nil {
			return err
		}
		var ids []string
		for _, p := range pairs {
			ids = append(ids, p[0], p[1])
		}
		byID, err := s.txnsByID(r.Context(), u, ids)
		if err != nil {
			return err
		}
		type transferPair struct {
			Out Transaction `json:"out"`
			In  Transaction `json:"in"`
		}
		transfers := []transferPair{}
		for _, p := range pairs {
			o, ok1 := byID[p[0]]
			i, ok2 := byID[p[1]]
			if ok1 && ok2 {
				transfers = append(transfers, transferPair{Out: o, In: i})
			}
		}
		return ok(w, map[string]any{"duplicates": dups, "transfers": transfers})
	})

	// keep = not a duplicate; discard = delete the incoming copy (its external id is remembered).
	auth("POST /api/review/duplicates/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.requireTransaction(r.Context(), u, id); err != nil {
			return err
		}
		var b struct {
			Action string `json:"action"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		switch b.Action {
		case "keep":
			_, err = s.db.Exec(r.Context(), `UPDATE transactions SET review_status = 'ok', duplicate_of = NULL WHERE id = $1`, id)
		case "discard":
			err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
				// Carry the user's notes over to the copy we keep.
				if _, err := tx.Exec(r.Context(), `UPDATE transactions e SET notes = CASE WHEN e.notes = '' THEN i.notes ELSE e.notes END
					FROM transactions i WHERE i.id = $1 AND e.id = i.duplicate_of AND i.notes <> ''`, id); err != nil {
					return err
				}
				return deleteTxns(r.Context(), tx, []string{id})
			})
		default:
			return badRequest("action must be keep or discard")
		}
		if err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("POST /api/review/transfers", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b struct {
			OutID  string `json:"outId"`
			InID   string `json:"inId"`
			Action string `json:"action"` // link | dismiss
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if !isUUID(b.OutID) || !isUUID(b.InID) {
			return badRequest("bad ids")
		}
		for _, id := range []string{b.OutID, b.InID} {
			if _, err := s.requireTransaction(r.Context(), u, id); err != nil {
				return err
			}
		}
		var err error
		switch b.Action {
		case "link":
			err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
				return linkTransfer(r.Context(), tx, b.OutID, true, &b.InID)
			})
		case "dismiss":
			lo, hi := b.OutID, b.InID
			if hi < lo {
				lo, hi = hi, lo
			}
			_, err = s.db.Exec(r.Context(), `INSERT INTO transfer_dismissals (a, b) VALUES ($1, $2) ON CONFLICT DO NOTHING`, lo, hi)
		default:
			return badRequest("action must be link or dismiss")
		}
		if err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})
}
