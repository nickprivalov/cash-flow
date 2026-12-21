package api

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nickprivalov/cash-flow/server/internal/finance"
)

// Bucket is a savings goal carved out of a savings moneyline.
type Bucket struct {
	ID                       string    `json:"id"`
	MoneylineID              string    `json:"moneylineId"`
	Name                     string    `json:"name"`
	TargetCents              *int64    `json:"targetCents"`
	TargetDate               *string   `json:"targetDate"`
	MonthlyContributionCents int64     `json:"monthlyContributionCents"`
	AutoContribute           bool      `json:"autoContribute"`
	ContributionDay          int       `json:"contributionDay"`
	Color                    *string   `json:"color"`
	Icon                     *string   `json:"icon"`
	Notes                    string    `json:"notes"`
	Archived                 bool      `json:"archived"`
	SortOrder                int       `json:"sortOrder"`
	IsPrivate                bool      `json:"isPrivate"`
	CreatedBy                *string   `json:"createdBy"` // user id; only they can change privacy
	CreatedAt                time.Time `json:"createdAt"`
	BalanceCents             int64     `json:"balanceCents"`
	HistoricalMonthlyCents   int64     `json:"historicalMonthlyCents"`
	Forecast                 *Forecast `json:"forecast"`
}

// Forecast summarizes when a bucket reaches its target.
type Forecast struct {
	APY                  float64            `json:"apy"`
	Planned              finance.Projection `json:"planned"`
	Historical           finance.Projection `json:"historical"`
	RequiredMonthlyCents *int64             `json:"requiredMonthlyCents"` // to hit targetDate
	OnTrack              *bool              `json:"onTrack"`
}

const bucketSelect = `SELECT b.id, b.moneyline_id, b.name, b.target_cents, b.target_date::text, b.monthly_contribution_cents,
	b.auto_contribute, b.contribution_day::int, b.color, b.icon, b.notes, b.archived, b.sort_order, b.is_private, b.created_by::text, b.created_at,
	COALESCE((SELECT sum(e.amount_cents) FROM bucket_entries e WHERE e.bucket_id = b.id), 0)::bigint,
	COALESCE((SELECT sum(e.amount_cents) FROM bucket_entries e WHERE e.bucket_id = b.id AND e.kind <> 'interest'
	          AND e.occurred_on > current_date - interval '6 months'), 0)::bigint,
	COALESCE(m.interest_rate, 0)::float8
	FROM buckets b JOIN moneylines m ON m.id = b.moneyline_id`

func (s *Server) scanBucket(row pgx.CollectableRow) (Bucket, error) {
	var b Bucket
	var recent int64
	var apy float64
	err := row.Scan(&b.ID, &b.MoneylineID, &b.Name, &b.TargetCents, &b.TargetDate, &b.MonthlyContributionCents,
		&b.AutoContribute, &b.ContributionDay, &b.Color, &b.Icon, &b.Notes, &b.Archived, &b.SortOrder, &b.IsPrivate, &b.CreatedBy, &b.CreatedAt,
		&b.BalanceCents, &recent, &apy)
	if err != nil {
		return b, err
	}
	// Average over the months the bucket has existed, capped at 6.
	months := math.Min(6, math.Max(1, s.today().Sub(b.CreatedAt).Hours()/24/30.44))
	b.HistoricalMonthlyCents = int64(math.Round(float64(recent) / months))
	b.Forecast = s.forecast(b, apy)
	return b, nil
}

func (s *Server) forecast(b Bucket, apy float64) *Forecast {
	target := int64(0)
	if b.TargetCents != nil {
		target = *b.TargetCents
	}
	today := s.today()
	f := &Forecast{
		APY:        apy,
		Planned:    finance.Project(b.BalanceCents, target, b.MonthlyContributionCents, apy, today),
		Historical: finance.Project(b.BalanceCents, target, b.HistoricalMonthlyCents, apy, today),
	}
	if b.TargetDate != nil && target > 0 {
		if td, err := time.Parse("2006-01-02", *b.TargetDate); err == nil {
			req := finance.RequiredMonthly(b.BalanceCents, target, apy, finance.MonthsUntil(today, td))
			onTrack := f.Planned.ReachedOn != nil && *f.Planned.ReachedOn <= *b.TargetDate
			f.RequiredMonthlyCents, f.OnTrack = &req, &onTrack
		}
	}
	return f
}

// bucketVisibleSQL hides other members' private plans (bucket alias `b`).
func bucketVisibleSQL(b string, u *User, a *args) string {
	return fmt.Sprintf("(NOT %[1]s.is_private OR %[1]s.created_by = %[2]s)", b, a.add(u.ID))
}

func (s *Server) getBucket(ctx context.Context, u *User, id string) (*Bucket, error) {
	a := args{id}
	rows, _ := s.db.Query(ctx, bucketSelect+" WHERE b.id = $1 AND "+visibleSQL("m", u, &a)+" AND "+bucketVisibleSQL("b", u, &a), a...)
	b, err := pgx.CollectExactlyOneRow(rows, s.scanBucket)
	if err != nil {
		return nil, err
	}
	return &b, nil
}

type bucketBody struct {
	MoneylineID              optional[string] `json:"moneylineId"`
	Name                     optional[string] `json:"name"`
	TargetCents              optional[int64]  `json:"targetCents"`
	TargetDate               optional[string] `json:"targetDate"`
	MonthlyContributionCents optional[int64]  `json:"monthlyContributionCents"`
	AutoContribute           optional[bool]   `json:"autoContribute"`
	ContributionDay          optional[int]    `json:"contributionDay"`
	Color                    optional[string] `json:"color"`
	Icon                     optional[string] `json:"icon"`
	Notes                    optional[string] `json:"notes"`
	Archived                 optional[bool]   `json:"archived"`
	SortOrder                optional[int]    `json:"sortOrder"`
	IsPrivate                optional[bool]   `json:"isPrivate"`
	StartingCents            int64            `json:"startingCents"`
}

func (b *bucketBody) validate() error {
	if b.TargetDate.Value != nil && !validDate(*b.TargetDate.Value) {
		return badRequest("targetDate must be YYYY-MM-DD")
	}
	if b.ContributionDay.Value != nil && (*b.ContributionDay.Value < 1 || *b.ContributionDay.Value > 28) {
		return badRequest("contribution day must be 1-28")
	}
	if b.MonthlyContributionCents.Value != nil && *b.MonthlyContributionCents.Value < 0 {
		return badRequest("monthly contribution cannot be negative")
	}
	return nil
}

func (s *Server) routesBuckets(auth func(string, handlerFunc)) {
	// Savings overview: every savings-type moneyline (or any with buckets) in the view.
	auth("GET /api/savings", func(w http.ResponseWriter, r *http.Request, u *User) error {
		v, err := s.parseView(r.Context(), r)
		if err != nil {
			return err
		}
		lines, err := s.listMoneylines(r.Context(), u, v, false)
		if err != nil {
			return err
		}
		// Shown plans: your own private ones only outside the household view (like private moneylines).
		a := args{}
		shown := "NOT b.is_private"
		if !v.household {
			shown = bucketVisibleSQL("b", u, &a)
		}
		rows, _ := s.db.Query(r.Context(), bucketSelect+" WHERE NOT b.archived AND "+scopeSQL("m", u, v, &a)+" AND "+shown+
			" ORDER BY b.sort_order, b.created_at", a...)
		buckets, err := pgx.CollectRows(rows, s.scanBucket)
		if err != nil {
			return err
		}
		byLine := map[string][]Bucket{}
		for _, b := range buckets {
			byLine[b.MoneylineID] = append(byLine[b.MoneylineID], b)
		}
		// Hidden private plans still hold money: count it as allocated, without names.
		type hidden struct {
			count int
			cents int64
		}
		hiddenBy := map[string]hidden{}
		ha := args{}
		hiddenCond := "b.is_private"
		scope := scopeSQL("m", u, v, &ha)
		if !v.household {
			hiddenCond = fmt.Sprintf("(b.is_private AND b.created_by IS DISTINCT FROM %s)", ha.add(u.ID))
		}
		hrows, _ := s.db.Query(r.Context(), `SELECT b.moneyline_id, count(*)::int,
			COALESCE(sum((SELECT COALESCE(sum(e.amount_cents), 0) FROM bucket_entries e WHERE e.bucket_id = b.id)), 0)::bigint
			FROM buckets b JOIN moneylines m ON m.id = b.moneyline_id
			WHERE NOT b.archived AND `+scope+` AND `+hiddenCond+` GROUP BY b.moneyline_id`, ha...)
		var hid string
		var hn int
		var hc int64
		_, err = pgx.ForEachRow(hrows, []any{&hid, &hn, &hc}, func() error {
			hiddenBy[hid] = hidden{count: hn, cents: hc}
			return nil
		})
		if err != nil {
			return err
		}

		type account struct {
			Moneyline        Moneyline `json:"moneyline"`
			AllocatedCents   int64     `json:"allocatedCents"`
			UnallocatedCents int64     `json:"unallocatedCents"`
			OverAllocated    bool      `json:"overAllocated"`
			Buckets          []Bucket  `json:"buckets"`
			// Other members' private plans (or all private ones in the household view): totals only.
			PrivateCount int   `json:"privateCount"`
			PrivateCents int64 `json:"privateCents"`
		}
		out := []account{}
		for _, m := range lines {
			bs := byLine[m.ID]
			h := hiddenBy[m.ID]
			if m.Kind != "savings" && len(bs) == 0 && h.count == 0 {
				continue
			}
			if bs == nil {
				bs = []Bucket{}
			}
			alloc := h.cents
			for _, b := range bs {
				alloc += b.BalanceCents
			}
			out = append(out, account{Moneyline: m, AllocatedCents: alloc, UnallocatedCents: m.BalanceCents - alloc,
				OverAllocated: alloc > m.BalanceCents, Buckets: bs, PrivateCount: h.count, PrivateCents: h.cents})
		}
		return ok(w, out)
	})

	auth("POST /api/buckets", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b bucketBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if b.MoneylineID.Value == nil || !isUUID(*b.MoneylineID.Value) {
			return badRequest("choose a savings moneyline")
		}
		if err := s.requireMoneyline(r.Context(), u, *b.MoneylineID.Value); err != nil {
			return err
		}
		if b.Name.Value == nil || trimmed(*b.Name.Value, 120) == "" {
			return badRequest("name is required")
		}
		if err := b.validate(); err != nil {
			return err
		}
		day := 1
		if b.ContributionDay.Value != nil {
			day = *b.ContributionDay.Value
		}
		var monthly int64
		if b.MonthlyContributionCents.Value != nil {
			monthly = *b.MonthlyContributionCents.Value
		}
		var id string
		err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			err := tx.QueryRow(r.Context(), `INSERT INTO buckets (moneyline_id, name, target_cents, target_date, monthly_contribution_cents,
				auto_contribute, contribution_day, last_auto_on, color, icon, notes, created_by, is_private)
				VALUES ($1, $2, $3, $4, $5, COALESCE($6, false), $7, $12, $8, $9, COALESCE($10, ''), $11, COALESCE($13, false)) RETURNING id`,
				*b.MoneylineID.Value, trimmed(*b.Name.Value, 120), b.TargetCents.Value, b.TargetDate.Value, monthly,
				b.AutoContribute.Value, day, b.Color.Value, b.Icon.Value, b.Notes.Value, u.ID, s.todayISO(), b.IsPrivate.Value).Scan(&id)
			if err != nil {
				return err
			}
			if b.StartingCents != 0 {
				_, err = tx.Exec(r.Context(), `INSERT INTO bucket_entries (bucket_id, occurred_on, amount_cents, kind, note, created_by)
					VALUES ($1, $4, $2, 'contribution', 'Starting amount', $3)`, id, b.StartingCents, u.ID, s.todayISO())
			}
			return err
		})
		if err != nil {
			return err
		}
		bk, err := s.getBucket(r.Context(), u, id)
		if err != nil {
			return err
		}
		return writeJSON(w, http.StatusCreated, bk)
	})

	auth("GET /api/buckets/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		b, err := s.getBucket(r.Context(), u, id)
		if err != nil {
			return err
		}
		type entry struct {
			ID          string    `json:"id"`
			OccurredOn  string    `json:"occurredOn"`
			AmountCents int64     `json:"amountCents"`
			Kind        string    `json:"kind"`
			Note        string    `json:"note"`
			CreatedBy   *string   `json:"createdBy"`
			CreatedAt   time.Time `json:"createdAt"`
		}
		rows, _ := s.db.Query(r.Context(), `SELECT e.id, e.occurred_on::text, e.amount_cents, e.kind, e.note, u.display_name, e.created_at
			FROM bucket_entries e LEFT JOIN users u ON u.id = e.created_by WHERE e.bucket_id = $1
			ORDER BY e.occurred_on DESC, e.created_at DESC LIMIT 500`, id)
		entries, err := pgx.CollectRows(rows, pgx.RowToStructByPos[entry])
		if err != nil {
			return err
		}
		// Balance history: running total by entry date.
		hrows, _ := s.db.Query(r.Context(), `SELECT occurred_on::text, sum(sum(amount_cents)) OVER (ORDER BY occurred_on)::bigint
			FROM bucket_entries WHERE bucket_id = $1 GROUP BY occurred_on ORDER BY occurred_on`, id)
		history, err := pgx.CollectRows(hrows, pgx.RowToStructByPos[finance.Point])
		if err != nil {
			return err
		}
		return ok(w, map[string]any{"bucket": b, "entries": entries, "history": history})
	})

	auth("PATCH /api/buckets/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		cur, err := s.getBucket(r.Context(), u, id)
		if err != nil {
			return err
		}
		var b bucketBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if err := b.validate(); err != nil {
			return err
		}
		var p patch
		if b.IsPrivate.Set && b.IsPrivate.Value != nil && *b.IsPrivate.Value != cur.IsPrivate {
			if cur.CreatedBy == nil || *cur.CreatedBy != u.ID {
				return errStatus(http.StatusForbidden, "only the person who made a plan can change its privacy")
			}
			p.set("is_private", *b.IsPrivate.Value)
		}
		if b.MoneylineID.Set {
			if b.MoneylineID.Value == nil || !isUUID(*b.MoneylineID.Value) {
				return badRequest("bad moneylineId")
			}
			if err := s.requireMoneyline(r.Context(), u, *b.MoneylineID.Value); err != nil {
				return err
			}
			p.set("moneyline_id", *b.MoneylineID.Value)
		}
		if b.Name.Set {
			if b.Name.Value == nil || trimmed(*b.Name.Value, 120) == "" {
				return badRequest("name is required")
			}
			p.set("name", trimmed(*b.Name.Value, 120))
		}
		patchField(&p, "target_cents", b.TargetCents)
		patchField(&p, "target_date", b.TargetDate)
		if b.MonthlyContributionCents.Set {
			v := int64(0)
			if b.MonthlyContributionCents.Value != nil {
				v = *b.MonthlyContributionCents.Value
			}
			p.set("monthly_contribution_cents", v)
		}
		if b.AutoContribute.Set && b.AutoContribute.Value != nil {
			p.set("auto_contribute", *b.AutoContribute.Value)
			if *b.AutoContribute.Value {
				p.set("last_auto_on", s.todayISO()) // start counting from today, no back-fill
			}
		}
		if b.ContributionDay.Set && b.ContributionDay.Value != nil {
			p.set("contribution_day", *b.ContributionDay.Value)
		}
		patchField(&p, "color", b.Color)
		patchField(&p, "icon", b.Icon)
		if b.Notes.Set {
			n := ""
			if b.Notes.Value != nil {
				n = *b.Notes.Value
			}
			p.set("notes", n)
		}
		if b.Archived.Set && b.Archived.Value != nil {
			p.set("archived", *b.Archived.Value)
		}
		if b.SortOrder.Set && b.SortOrder.Value != nil {
			p.set("sort_order", *b.SortOrder.Value)
		}
		if err := p.exec(r.Context(), s.db, "buckets", id); err != nil {
			return err
		}
		bk, err := s.getBucket(r.Context(), u, id)
		if err != nil {
			return err
		}
		return ok(w, bk)
	})

	auth("DELETE /api/buckets/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.requireBucket(r.Context(), u, id); err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM buckets WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("POST /api/buckets/{id}/entries", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.requireBucket(r.Context(), u, id); err != nil {
			return err
		}
		var b struct {
			OccurredOn  string `json:"occurredOn"`
			AmountCents int64  `json:"amountCents"` // positive; kind decides the sign
			Kind        string `json:"kind"`        // contribution | withdrawal | interest
			Note        string `json:"note"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if b.OccurredOn == "" {
			b.OccurredOn = s.todayISO()
		}
		if !validDate(b.OccurredOn) {
			return badRequest("occurredOn must be YYYY-MM-DD")
		}
		amt := b.AmountCents
		if amt < 0 {
			amt = -amt
		}
		if amt == 0 {
			return badRequest("amount cannot be zero")
		}
		switch b.Kind {
		case "contribution", "interest":
		case "withdrawal":
			amt = -amt
		default:
			return badRequest("kind must be contribution, withdrawal or interest")
		}
		if _, err := s.db.Exec(r.Context(), `INSERT INTO bucket_entries (bucket_id, occurred_on, amount_cents, kind, note, created_by)
			VALUES ($1, $2, $3, $4, $5, $6)`, id, b.OccurredOn, amt, b.Kind, trimmed(b.Note, 300), u.ID); err != nil {
			return err
		}
		bk, err := s.getBucket(r.Context(), u, id)
		if err != nil {
			return err
		}
		return ok(w, bk)
	})

	auth("DELETE /api/bucket-entries/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var bid string
		if err := s.db.QueryRow(r.Context(), `SELECT bucket_id FROM bucket_entries WHERE id = $1`, id).Scan(&bid); err != nil {
			return err
		}
		if _, err := s.requireBucket(r.Context(), u, bid); err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM bucket_entries WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("POST /api/buckets/transfer", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b struct {
			FromID      string `json:"fromId"`
			ToID        string `json:"toId"`
			AmountCents int64  `json:"amountCents"`
			OccurredOn  string `json:"occurredOn"`
			Note        string `json:"note"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if !isUUID(b.FromID) || !isUUID(b.ToID) || b.FromID == b.ToID {
			return badRequest("choose two different buckets")
		}
		if b.AmountCents <= 0 {
			return badRequest("amount must be positive")
		}
		if b.OccurredOn == "" {
			b.OccurredOn = s.todayISO()
		}
		if !validDate(b.OccurredOn) {
			return badRequest("occurredOn must be YYYY-MM-DD")
		}
		for _, id := range []string{b.FromID, b.ToID} {
			if _, err := s.requireBucket(r.Context(), u, id); err != nil {
				return err
			}
		}
		err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			for _, e := range []struct {
				id  string
				amt int64
			}{{b.FromID, -b.AmountCents}, {b.ToID, b.AmountCents}} {
				if _, err := tx.Exec(r.Context(), `INSERT INTO bucket_entries (bucket_id, occurred_on, amount_cents, kind, note, created_by)
					VALUES ($1, $2, $3, 'transfer', $4, $5)`, e.id, b.OccurredOn, e.amt, trimmed(b.Note, 300), u.ID); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	// Split interest across a moneyline's buckets in proportion to their balances.
	auth("POST /api/moneylines/{id}/distribute-interest", func(w http.ResponseWriter, r *http.Request, u *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if err := s.requireMoneyline(r.Context(), u, id); err != nil {
			return err
		}
		var b struct {
			AmountCents int64  `json:"amountCents"`
			OccurredOn  string `json:"occurredOn"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if b.AmountCents <= 0 {
			return badRequest("amount must be positive")
		}
		if b.OccurredOn == "" {
			b.OccurredOn = s.todayISO()
		}
		if !validDate(b.OccurredOn) {
			return badRequest("occurredOn must be YYYY-MM-DD")
		}
		type share struct {
			ID      string
			Balance int64
		}
		rows, _ := s.db.Query(r.Context(), `SELECT b.id, COALESCE(sum(e.amount_cents), 0)::bigint FROM buckets b
			LEFT JOIN bucket_entries e ON e.bucket_id = b.id WHERE b.moneyline_id = $1 AND NOT b.archived GROUP BY b.id ORDER BY b.created_at`, id)
		shares, err := pgx.CollectRows(rows, pgx.RowToStructByPos[share])
		if err != nil {
			return err
		}
		amounts := splitProportional(b.AmountCents, shares, func(s share) int64 { return s.Balance })
		if amounts == nil {
			return badRequest("no buckets with a positive balance")
		}
		err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			for i, sh := range shares {
				if amounts[i] == 0 {
					continue
				}
				if _, err := tx.Exec(r.Context(), `INSERT INTO bucket_entries (bucket_id, occurred_on, amount_cents, kind, note, created_by)
					VALUES ($1, $2, $3, 'interest', 'Interest share', $4)`, sh.ID, b.OccurredOn, amounts[i], u.ID); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		// Totals only: per-plan shares would reveal other members' private plans.
		return ok(w, map[string]any{"distributedCents": b.AmountCents})
	})
}

// splitProportional divides total by positive weights; rounding leftovers go to the largest shares.
func splitProportional[T any](total int64, items []T, weight func(T) int64) []int64 {
	var sum int64
	for _, it := range items {
		if w := weight(it); w > 0 {
			sum += w
		}
	}
	if sum == 0 {
		return nil
	}
	out := make([]int64, len(items))
	var given int64
	for i, it := range items {
		if w := weight(it); w > 0 {
			out[i] = total * w / sum
			given += out[i]
		}
	}
	for left := total - given; left > 0; left-- {
		best := -1
		for i, it := range items {
			if weight(it) > 0 && (best < 0 || weight(it) > weight(items[best])) {
				best = i
			}
		}
		out[best]++
	}
	return out
}

// RunAutoContributions adds due monthly "auto" entries for buckets with auto-contribute on.
func (s *Server) RunAutoContributions(ctx context.Context) (int, error) {
	type due struct {
		ID      string
		Monthly int64
		Day     int
		Last    time.Time
	}
	rows, _ := s.db.Query(ctx, `SELECT id, monthly_contribution_cents, contribution_day::int, COALESCE(last_auto_on, created_at::date)
		FROM buckets WHERE auto_contribute AND NOT archived AND monthly_contribution_cents > 0`)
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[due])
	if err != nil {
		return 0, err
	}
	today := s.today()
	added := 0
	for _, b := range list {
		err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			cur := time.Date(b.Last.Year(), b.Last.Month(), 1, 0, 0, 0, 0, time.UTC)
			for !cur.After(today) {
				d := time.Date(cur.Year(), cur.Month(), b.Day, 0, 0, 0, 0, time.UTC)
				if d.After(b.Last) && !d.After(today) {
					if _, err := tx.Exec(ctx, `INSERT INTO bucket_entries (bucket_id, occurred_on, amount_cents, kind, note)
						VALUES ($1, $2, $3, 'auto', 'Monthly contribution')`, b.ID, d.Format("2006-01-02"), b.Monthly); err != nil {
						return err
					}
					added++
				}
				cur = cur.AddDate(0, 1, 0)
			}
			_, err := tx.Exec(ctx, `UPDATE buckets SET last_auto_on = $2 WHERE id = $1`, b.ID, today.Format("2006-01-02"))
			return err
		})
		if err != nil {
			return added, err
		}
	}
	return added, nil
}
