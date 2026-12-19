package api

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nickprivalov/cash-flow/server/internal/finance"
)

// Moneyline is any account: bank, card, loan, investment, property...
type Moneyline struct {
	ID               string    `json:"id"`
	Name             string    `json:"name"`
	Kind             string    `json:"kind"`
	Class            string    `json:"class"` // asset | liability
	OwnerID          *string   `json:"ownerId"`
	OwnerName        *string   `json:"ownerName"`
	IsPrivate        bool      `json:"isPrivate"`
	InstitutionID    *string   `json:"institutionId"`
	InstitutionName  *string   `json:"institutionName"`
	Currency         string    `json:"currency"`
	InterestRate     *float64  `json:"interestRate"`
	CreditLimitCents *int64    `json:"creditLimitCents"`
	PaymentCents     *int64    `json:"paymentCents"`
	Color            *string   `json:"color"`
	Notes            string    `json:"notes"`
	Callout          string    `json:"callout"`
	CalloutUntil     *string   `json:"calloutUntil"`
	Archived         bool      `json:"archived"`
	SortOrder        int       `json:"sortOrder"`
	Linked           bool      `json:"linked"`
	BalanceCents     int64     `json:"balanceCents"`
	AvailableCents   *int64    `json:"availableCents"`
	BalanceAsOf      *string   `json:"balanceAsOf"`
	AllocatedCents   int64     `json:"allocatedCents"`
	BucketCount      int       `json:"bucketCount"`
	CreatedAt        time.Time `json:"createdAt"`
}

const moneylineSelect = `SELECT m.id, m.name, m.kind, m.owner_id, ou.display_name, m.is_private, m.institution_id, i.name,
	m.currency, m.interest_rate::float8, m.credit_limit_cents, m.payment_cents, m.color, m.notes, m.callout, m.callout_until::text, m.archived, m.sort_order,
	EXISTS (SELECT 1 FROM simplefin_accounts sa WHERE sa.moneyline_id = m.id),
	(SELECT b.available_cents FROM balances b WHERE b.moneyline_id = m.id ORDER BY b.as_of DESC LIMIT 1),
	COALESCE((SELECT sum(e.amount_cents) FROM bucket_entries e JOIN buckets bk ON bk.id = e.bucket_id
	          WHERE bk.moneyline_id = m.id AND NOT bk.archived), 0)::bigint,
	(SELECT count(*) FROM buckets bk WHERE bk.moneyline_id = m.id AND NOT bk.archived)::int,
	m.created_at
	FROM moneylines m
	LEFT JOIN users ou ON ou.id = m.owner_id
	LEFT JOIN institutions i ON i.id = m.institution_id`

func scanMoneyline(row pgx.CollectableRow) (Moneyline, error) {
	var m Moneyline
	err := row.Scan(&m.ID, &m.Name, &m.Kind, &m.OwnerID, &m.OwnerName, &m.IsPrivate, &m.InstitutionID, &m.InstitutionName,
		&m.Currency, &m.InterestRate, &m.CreditLimitCents, &m.PaymentCents, &m.Color, &m.Notes, &m.Callout, &m.CalloutUntil, &m.Archived, &m.SortOrder,
		&m.Linked, &m.AvailableCents, &m.AllocatedCents, &m.BucketCount, &m.CreatedAt)
	m.Class = "asset"
	if finance.IsLiability(m.Kind) {
		m.Class = "liability"
	}
	return m, err
}

// loadSeries builds balance calculators for the given moneylines.
func (s *Server) loadSeries(ctx context.Context, ids []string) (map[string]*finance.BalanceSeries, error) {
	snaps := map[string][]finance.Snapshot{}
	days := map[string][]finance.DailySum{}
	rows, _ := s.db.Query(ctx, `SELECT moneyline_id, as_of::text, balance_cents FROM balances WHERE moneyline_id = ANY($1::uuid[])`, ids)
	var id string
	var sn finance.Snapshot
	if _, err := pgx.ForEachRow(rows, []any{&id, &sn.Date, &sn.Cents}, func() error {
		snaps[id] = append(snaps[id], sn)
		return nil
	}); err != nil {
		return nil, err
	}
	rows, _ = s.db.Query(ctx, `SELECT moneyline_id, posted_on::text, sum(amount_cents)::bigint FROM transactions
		WHERE moneyline_id = ANY($1::uuid[]) AND NOT pending AND review_status = 'ok' GROUP BY 1, 2`, ids)
	var d finance.DailySum
	if _, err := pgx.ForEachRow(rows, []any{&id, &d.Date, &d.Cents}, func() error {
		days[id] = append(days[id], d)
		return nil
	}); err != nil {
		return nil, err
	}
	out := make(map[string]*finance.BalanceSeries, len(ids))
	for _, id := range ids {
		out[id] = finance.NewBalanceSeries(snaps[id], days[id])
	}
	return out, nil
}

// listMoneylines returns moneylines in a view with current balances.
func (s *Server) listMoneylines(ctx context.Context, u *User, v view, includeArchived bool) ([]Moneyline, error) {
	var a args
	where := " WHERE " + scopeSQL("m", u, v, &a)
	if !includeArchived {
		where += " AND NOT m.archived"
	}
	rows, _ := s.db.Query(ctx, moneylineSelect+where+" ORDER BY m.archived, m.sort_order, m.name", a...)
	list, err := pgx.CollectRows(rows, scanMoneyline)
	if err != nil {
		return nil, err
	}
	return list, s.fillBalances(ctx, list)
}

func (s *Server) fillBalances(ctx context.Context, list []Moneyline) error {
	ids := make([]string, len(list))
	for i := range list {
		ids[i] = list[i].ID
	}
	series, err := s.loadSeries(ctx, ids)
	if err != nil {
		return err
	}
	today := s.todayISO()
	for i := range list {
		ser := series[list[i].ID]
		list[i].BalanceCents = ser.At(today)
		if d := ser.LatestSnapshotDate(); d != "" {
			list[i].BalanceAsOf = &d
		}
	}
	return nil
}

func (s *Server) getMoneyline(ctx context.Context, u *User, id string) (*Moneyline, error) {
	a := args{id}
	rows, _ := s.db.Query(ctx, moneylineSelect+" WHERE m.id = $1 AND "+visibleSQL("m", u, &a), a...)
	m, err := pgx.CollectExactlyOneRow(rows, scanMoneyline)
	if err != nil {
		return nil, err
	}
	list := []Moneyline{m}
	if err := s.fillBalances(ctx, list); err != nil {
		return nil, err
	}
	return &list[0], nil
}

type moneylineBody struct {
	Name                optional[string]  `json:"name"`
	Kind                optional[string]  `json:"kind"`
	OwnerID             optional[string]  `json:"ownerId"`
	IsPrivate           optional[bool]    `json:"isPrivate"`
	InstitutionID       optional[string]  `json:"institutionId"`
	InterestRate        optional[float64] `json:"interestRate"`
	CreditLimitCents    optional[int64]   `json:"creditLimitCents"`
	PaymentCents        optional[int64]   `json:"paymentCents"`
	Color               optional[string]  `json:"color"`
	Notes               optional[string]  `json:"notes"`
	Callout             optional[string]  `json:"callout"`
	CalloutUntil        optional[string]  `json:"calloutUntil"`
	Archived            optional[bool]    `json:"archived"`
	SortOrder           optional[int]     `json:"sortOrder"`
	OpeningBalanceCents *int64            `json:"openingBalanceCents"`
	OpeningBalanceDate  string            `json:"openingBalanceDate"`
}

const maxCallout = 80

// checkCallout validates the visible note and its optional end date.
func checkCallout(b *moneylineBody) error {
	if b.Callout.Value != nil && len([]rune(strings.TrimSpace(*b.Callout.Value))) > maxCallout {
		return badRequest("visible note is limited to 80 characters")
	}
	if b.CalloutUntil.Value != nil && *b.CalloutUntil.Value != "" && !validDate(*b.CalloutUntil.Value) {
		return badRequest("invalid visible note date")
	}
	return nil
}

// calloutUntil maps "" to NULL.
func calloutUntil(v *string) *string {
	if v == nil || *v == "" {
		return nil
	}
	return v
}

// checkPrivacy: only the owner may make a moneyline private.
func checkPrivacy(u *User, owner *string, private bool) error {
	if private && (owner == nil || *owner != u.ID) {
		return badRequest("only your own moneylines can be private")
	}
	return nil
}

func (s *Server) routesMoneylines(auth func(string, handlerFunc)) {
	auth("GET /api/moneylines", func(w http.ResponseWriter, r *http.Request, u *User) error {
		v, err := s.parseView(r.Context(), r)
		if err != nil {
			return err
		}
		list, err := s.listMoneylines(r.Context(), u, v, r.URL.Query().Get("includeArchived") == "true")
		if err != nil {
			return err
		}
		return ok(w, list)
	})

	auth("POST /api/moneylines", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b moneylineBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if b.Name.Value == nil || trimmed(*b.Name.Value, 120) == "" {
			return badRequest("name is required")
		}
		if b.Kind.Value == nil || !finance.ValidKind(*b.Kind.Value) {
			return badRequest("unknown kind")
		}
		private := b.IsPrivate.Value != nil && *b.IsPrivate.Value
		if err := checkPrivacy(u, b.OwnerID.Value, private); err != nil {
			return err
		}
		if err := checkCallout(&b); err != nil {
			return err
		}
		callout := ""
		if b.Callout.Value != nil {
			callout = strings.TrimSpace(*b.Callout.Value)
		}
		var id string
		err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			err := tx.QueryRow(r.Context(), `INSERT INTO moneylines (name, kind, owner_id, is_private, institution_id, interest_rate,
				credit_limit_cents, payment_cents, color, notes, callout, callout_until, created_by)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, ''), $11, $12, $13) RETURNING id`,
				trimmed(*b.Name.Value, 120), *b.Kind.Value, b.OwnerID.Value, private, b.InstitutionID.Value, b.InterestRate.Value,
				b.CreditLimitCents.Value, b.PaymentCents.Value, b.Color.Value, b.Notes.Value, callout, calloutUntil(b.CalloutUntil.Value), u.ID).Scan(&id)
			if err != nil {
				return err
			}
			if b.OpeningBalanceCents != nil {
				date := b.OpeningBalanceDate
				if !validDate(date) {
					date = s.todayISO()
				}
				_, err = tx.Exec(r.Context(), `INSERT INTO balances (moneyline_id, as_of, balance_cents, source) VALUES ($1, $2, $3, 'manual')`,
					id, date, *b.OpeningBalanceCents)
			}
			return err
		})
		if err != nil {
			return err
		}
		m, err := s.getMoneyline(r.Context(), u, id)
		if err != nil {
			return err
		}
		return writeJSON(w, http.StatusCreated, m)
	})

	auth("GET /api/moneylines/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		m, err := s.getMoneyline(r.Context(), u, id)
		if err != nil {
			return err
		}
		out := map[string]any{"moneyline": m}
		if m.Class == "liability" && m.InterestRate != nil && m.PaymentCents != nil {
			out["payoff"] = finance.ProjectPayoff(-m.BalanceCents, *m.PaymentCents, *m.InterestRate, s.today())
		}
		return ok(w, out)
	})

	auth("PATCH /api/moneylines/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		cur, err := s.getMoneyline(r.Context(), u, id)
		if err != nil {
			return err
		}
		var b moneylineBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		owner, private := cur.OwnerID, cur.IsPrivate
		if b.OwnerID.Set {
			owner = b.OwnerID.Value
		}
		if b.IsPrivate.Set && b.IsPrivate.Value != nil {
			private = *b.IsPrivate.Value
		}
		if cur.IsPrivate && (cur.OwnerID == nil || *cur.OwnerID != u.ID) {
			return errNotFound
		}
		if err := checkPrivacy(u, owner, private); err != nil {
			return err
		}
		var p patch
		if b.Name.Set {
			if b.Name.Value == nil || trimmed(*b.Name.Value, 120) == "" {
				return badRequest("name is required")
			}
			p.set("name", trimmed(*b.Name.Value, 120))
		}
		if b.Kind.Set {
			if b.Kind.Value == nil || !finance.ValidKind(*b.Kind.Value) {
				return badRequest("unknown kind")
			}
			p.set("kind", *b.Kind.Value)
		}
		patchField(&p, "owner_id", b.OwnerID)
		if b.IsPrivate.Set {
			p.set("is_private", private)
		}
		patchField(&p, "institution_id", b.InstitutionID)
		patchField(&p, "interest_rate", b.InterestRate)
		patchField(&p, "credit_limit_cents", b.CreditLimitCents)
		patchField(&p, "payment_cents", b.PaymentCents)
		patchField(&p, "color", b.Color)
		if b.Notes.Set {
			n := ""
			if b.Notes.Value != nil {
				n = *b.Notes.Value
			}
			p.set("notes", n)
		}
		if err := checkCallout(&b); err != nil {
			return err
		}
		if b.Callout.Set {
			c := ""
			if b.Callout.Value != nil {
				c = strings.TrimSpace(*b.Callout.Value)
			}
			p.set("callout", c)
		}
		if b.CalloutUntil.Set {
			p.set("callout_until", calloutUntil(b.CalloutUntil.Value))
		}
		if b.Archived.Set && b.Archived.Value != nil {
			p.set("archived", *b.Archived.Value)
		}
		if b.SortOrder.Set && b.SortOrder.Value != nil {
			p.set("sort_order", *b.SortOrder.Value)
		}
		if err := p.exec(r.Context(), s.db, "moneylines", id); err != nil {
			return err
		}
		m, err := s.getMoneyline(r.Context(), u, id)
		if err != nil {
			return err
		}
		return ok(w, m)
	})

	auth("DELETE /api/moneylines/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if err := s.requireMoneyline(r.Context(), u, id); err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM moneylines WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("GET /api/moneylines/{id}/history", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if err := s.requireMoneyline(r.Context(), u, id); err != nil {
			return err
		}
		months := queryInt(r, "months", 12, 1, 120)
		series, err := s.loadSeries(r.Context(), []string{id})
		if err != nil {
			return err
		}
		pts := []finance.Point{}
		for _, d := range monthEnds(s.today(), months) {
			pts = append(pts, finance.Point{Date: d, Cents: series[id].At(d)})
		}
		return ok(w, pts)
	})

	auth("GET /api/moneylines/{id}/balances", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if err := s.requireMoneyline(r.Context(), u, id); err != nil {
			return err
		}
		type snap struct {
			ID             string `json:"id"`
			AsOf           string `json:"asOf"`
			BalanceCents   int64  `json:"balanceCents"`
			AvailableCents *int64 `json:"availableCents"`
			Source         string `json:"source"`
		}
		rows, _ := s.db.Query(r.Context(), `SELECT id, as_of::text, balance_cents, available_cents, source FROM balances
			WHERE moneyline_id = $1 ORDER BY as_of DESC LIMIT 200`, id)
		list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[snap])
		if err != nil {
			return err
		}
		return ok(w, list)
	})

	auth("POST /api/moneylines/{id}/balances", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if err := s.requireMoneyline(r.Context(), u, id); err != nil {
			return err
		}
		var b struct {
			AsOf           string `json:"asOf"`
			BalanceCents   int64  `json:"balanceCents"`
			AvailableCents *int64 `json:"availableCents"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if b.AsOf == "" {
			b.AsOf = s.todayISO()
		}
		if !validDate(b.AsOf) {
			return badRequest("asOf must be YYYY-MM-DD")
		}
		_, err = s.db.Exec(r.Context(), `INSERT INTO balances (moneyline_id, as_of, balance_cents, available_cents, source)
			VALUES ($1, $2, $3, $4, 'manual')
			ON CONFLICT (moneyline_id, as_of) DO UPDATE SET balance_cents = EXCLUDED.balance_cents,
			  available_cents = EXCLUDED.available_cents, source = 'manual'`, id, b.AsOf, b.BalanceCents, b.AvailableCents)
		if err != nil {
			return err
		}
		m, err := s.getMoneyline(r.Context(), u, id)
		if err != nil {
			return err
		}
		return ok(w, m)
	})

	auth("DELETE /api/balances/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var mid string
		if err := s.db.QueryRow(r.Context(), `SELECT moneyline_id FROM balances WHERE id = $1`, id).Scan(&mid); err != nil {
			return err
		}
		if err := s.requireMoneyline(r.Context(), u, mid); err != nil {
			return err
		}
		_, err = s.db.Exec(r.Context(), `DELETE FROM balances WHERE id = $1`, id)
		if err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})
}

// monthEnds lists the last day of each of the previous n-1 months plus today, oldest first.
func monthEnds(today time.Time, n int) []string {
	out := make([]string, 0, n)
	first := time.Date(today.Year(), today.Month(), 1, 0, 0, 0, 0, time.UTC)
	for i := n - 1; i >= 1; i-- {
		out = append(out, first.AddDate(0, -i+1, -1).Format("2006-01-02"))
	}
	return append(out, today.Format("2006-01-02"))
}
