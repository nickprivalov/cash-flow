package api

import (
	"context"
	"net/http"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
)

// Spending rules for every report:
//   - transfers, pending rows and unresolved duplicates are ignored
//   - expense categories: spent = -sum(amount) (refunds reduce spending)
//   - income categories: received = sum(amount)
//   - uncategorized: money out counts as spending, money in as income
const lineFilter = ` AND NOT l.is_transfer AND l.review_status = 'ok' AND NOT l.pending`

const isIncome = `(c.kind = 'income' OR (c.id IS NULL AND l.amount_cents > 0))`
const isExpense = `(c.kind = 'expense' OR (c.id IS NULL AND l.amount_cents < 0))`

// CategoryAmount is a total for one category (or the uncategorized bucket when CategoryID is nil).
type CategoryAmount struct {
	CategoryID  *string `json:"categoryId"`
	Name        string  `json:"name"`
	ParentID    *string `json:"parentId"`
	ParentName  *string `json:"parentName"`
	Color       *string `json:"color"`
	Kind        string  `json:"kind"`
	AmountCents int64   `json:"amountCents"`
}

func (s *Server) categoryTotals(ctx context.Context, u *User, v view, from, to string) ([]CategoryAmount, error) {
	a := args{}
	sql := `SELECT c.id, COALESCE(c.name, CASE WHEN l.amount_cents > 0 THEN 'Uncategorized income' ELSE 'Uncategorized' END),
		c.parent_id, p.name, COALESCE(c.color, p.color),
		CASE WHEN ` + isIncome + ` THEN 'income' ELSE 'expense' END,
		sum(CASE WHEN ` + isIncome + ` THEN l.amount_cents ELSE -l.amount_cents END)::bigint
		FROM txn_lines l JOIN moneylines m ON m.id = l.moneyline_id
		LEFT JOIN categories c ON c.id = l.category_id
		LEFT JOIN categories p ON p.id = c.parent_id
		WHERE ` + scopeSQL("m", u, v, &a) + lineFilter + `
		  AND l.posted_on BETWEEN ` + a.add(from) + `::date AND ` + a.add(to) + `::date
		GROUP BY 1, 2, 3, 4, 5, 6`
	rows, _ := s.db.Query(ctx, sql, a...)
	return pgx.CollectRows(rows, pgx.RowToStructByPos[CategoryAmount])
}

// rollUp merges child categories into their parents.
func rollUp(list []CategoryAmount) []CategoryAmount {
	idx := map[string]int{}
	var out []CategoryAmount
	for _, c := range list {
		key, row := "", c
		switch {
		case c.CategoryID == nil:
			key = "none:" + c.Kind
		case c.ParentID != nil:
			key = *c.ParentID
			row = CategoryAmount{CategoryID: c.ParentID, Name: *c.ParentName, Color: c.Color, Kind: c.Kind}
		default:
			key = *c.CategoryID
		}
		if i, found := idx[key]; found {
			out[i].AmountCents += c.AmountCents
			continue
		}
		row.AmountCents = c.AmountCents
		idx[key] = len(out)
		out = append(out, row)
	}
	return out
}

func monthRange(today time.Time, n int) []string {
	out := make([]string, n)
	first := time.Date(today.Year(), today.Month(), 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < n; i++ {
		out[i] = first.AddDate(0, i-n+1, 0).Format("2006-01")
	}
	return out
}

func (s *Server) dateRange(r *http.Request, defaultDays int) (string, string) {
	from, to := r.URL.Query().Get("from"), r.URL.Query().Get("to")
	if !validDate(to) {
		to = s.todayISO()
	}
	if !validDate(from) {
		from = s.today().AddDate(0, 0, -defaultDays).Format("2006-01-02")
	}
	return from, to
}

// NetWorthPoint is one month-end snapshot of the view's net worth.
type NetWorthPoint struct {
	Date             string `json:"date"`
	AssetsCents      int64  `json:"assetsCents"`
	LiabilitiesCents int64  `json:"liabilitiesCents"` // positive = owed
	NetCents         int64  `json:"netCents"`
}

func (s *Server) netWorth(ctx context.Context, u *User, v view, months int) ([]NetWorthPoint, error) {
	lines, err := s.listMoneylines(ctx, u, v, true)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(lines))
	for i, m := range lines {
		ids[i] = m.ID
	}
	series, err := s.loadSeries(ctx, ids)
	if err != nil {
		return nil, err
	}
	var out []NetWorthPoint
	for _, d := range monthEnds(s.today(), months) {
		p := NetWorthPoint{Date: d}
		for _, m := range lines {
			bal := series[m.ID].At(d)
			if m.Class == "liability" {
				p.LiabilitiesCents -= bal
			} else {
				p.AssetsCents += bal
			}
		}
		p.NetCents = p.AssetsCents - p.LiabilitiesCents
		out = append(out, p)
	}
	return out, nil
}

// CashFlowMonth is income vs spending for one month.
type CashFlowMonth struct {
	Month        string `json:"month"`
	IncomeCents  int64  `json:"incomeCents"`
	ExpenseCents int64  `json:"expenseCents"`
	NetCents     int64  `json:"netCents"`
}

func (s *Server) cashFlow(ctx context.Context, u *User, v view, months int) ([]CashFlowMonth, error) {
	keys := monthRange(s.today(), months)
	a := args{}
	rows, _ := s.db.Query(ctx, `SELECT to_char(l.posted_on, 'YYYY-MM'),
		COALESCE(sum(CASE WHEN `+isIncome+` THEN l.amount_cents END), 0)::bigint,
		COALESCE(sum(CASE WHEN `+isExpense+` THEN -l.amount_cents END), 0)::bigint
		FROM txn_lines l JOIN moneylines m ON m.id = l.moneyline_id LEFT JOIN categories c ON c.id = l.category_id
		WHERE `+scopeSQL("m", u, v, &a)+lineFilter+` AND l.posted_on >= `+a.add(keys[0]+"-01")+`::date
		GROUP BY 1`, a...)
	byMonth := map[string]CashFlowMonth{}
	var m CashFlowMonth
	if _, err := pgx.ForEachRow(rows, []any{&m.Month, &m.IncomeCents, &m.ExpenseCents}, func() error {
		byMonth[m.Month] = m
		return nil
	}); err != nil {
		return nil, err
	}
	out := make([]CashFlowMonth, len(keys))
	for i, k := range keys {
		row := byMonth[k]
		row.Month, row.NetCents = k, row.IncomeCents-row.ExpenseCents
		out[i] = row
	}
	return out, nil
}

func (s *Server) routesReports(auth func(string, handlerFunc)) {
	withView := func(h func(w http.ResponseWriter, r *http.Request, u *User, v view) error) handlerFunc {
		return func(w http.ResponseWriter, r *http.Request, u *User) error {
			v, err := s.parseView(r.Context(), r)
			if err != nil {
				return err
			}
			return h(w, r, u, v)
		}
	}

	auth("GET /api/reports/net-worth", withView(func(w http.ResponseWriter, r *http.Request, u *User, v view) error {
		pts, err := s.netWorth(r.Context(), u, v, queryInt(r, "months", 12, 2, 120))
		if err != nil {
			return err
		}
		return ok(w, pts)
	}))

	auth("GET /api/reports/cash-flow", withView(func(w http.ResponseWriter, r *http.Request, u *User, v view) error {
		list, err := s.cashFlow(r.Context(), u, v, queryInt(r, "months", 12, 1, 120))
		if err != nil {
			return err
		}
		return ok(w, list)
	}))

	auth("GET /api/reports/spending", withView(func(w http.ResponseWriter, r *http.Request, u *User, v view) error {
		from, to := s.dateRange(r, 30)
		switch r.URL.Query().Get("by") {
		case "moneyline":
			a := args{}
			type row struct {
				MoneylineID string `json:"moneylineId"`
				Name        string `json:"name"`
				Color       *string `json:"color"`
				AmountCents int64  `json:"amountCents"`
			}
			rows, _ := s.db.Query(r.Context(), `SELECT m.id, m.name, m.color, sum(-l.amount_cents)::bigint
				FROM txn_lines l JOIN moneylines m ON m.id = l.moneyline_id LEFT JOIN categories c ON c.id = l.category_id
				WHERE `+scopeSQL("m", u, v, &a)+lineFilter+` AND `+isExpense+`
				  AND l.posted_on BETWEEN `+a.add(from)+`::date AND `+a.add(to)+`::date
				GROUP BY 1, 2, 3 ORDER BY 4 DESC`, a...)
			list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
			if err != nil {
				return err
			}
			return ok(w, list)
		default:
			list, err := s.categoryTotals(r.Context(), u, v, from, to)
			if err != nil {
				return err
			}
			if r.URL.Query().Get("by") != "category" {
				list = rollUp(list)
			}
			kind := r.URL.Query().Get("kind")
			if kind == "" {
				kind = "expense"
			}
			out := []CategoryAmount{}
			for _, c := range list {
				if (kind == "all" || c.Kind == kind) && c.AmountCents != 0 {
					out = append(out, c)
				}
			}
			sort.Slice(out, func(i, j int) bool { return out[i].AmountCents > out[j].AmountCents })
			return ok(w, out)
		}
	}))

	// Monthly spending per top-level category, for stacked charts.
	auth("GET /api/reports/category-trend", withView(func(w http.ResponseWriter, r *http.Request, u *User, v view) error {
		keys := monthRange(s.today(), queryInt(r, "months", 6, 1, 36))
		a := args{}
		rows, _ := s.db.Query(r.Context(), `SELECT to_char(l.posted_on, 'YYYY-MM'), COALESCE(p.id, c.id), COALESCE(p.name, c.name, 'Uncategorized'),
			COALESCE(p.color, c.color), sum(-l.amount_cents)::bigint
			FROM txn_lines l JOIN moneylines m ON m.id = l.moneyline_id
			LEFT JOIN categories c ON c.id = l.category_id LEFT JOIN categories p ON p.id = c.parent_id
			WHERE `+scopeSQL("m", u, v, &a)+lineFilter+` AND `+isExpense+` AND l.posted_on >= `+a.add(keys[0]+"-01")+`::date
			GROUP BY 1, 2, 3, 4`, a...)
		type series struct {
			CategoryID *string `json:"categoryId"`
			Name       string  `json:"name"`
			Color      *string `json:"color"`
			Values     []int64 `json:"values"`
			total      int64
		}
		col := map[string]int{}
		for i, k := range keys {
			col[k] = i
		}
		byCat := map[string]*series{}
		var month, name string
		var id, color *string
		var amt int64
		if _, err := pgx.ForEachRow(rows, []any{&month, &id, &name, &color, &amt}, func() error {
			key := name
			if id != nil {
				key = *id
			}
			s, found := byCat[key]
			if !found {
				s = &series{CategoryID: id, Name: name, Color: color, Values: make([]int64, len(keys))}
				byCat[key] = s
			}
			s.Values[col[month]] += amt
			s.total += amt
			return nil
		}); err != nil {
			return err
		}
		list := make([]*series, 0, len(byCat))
		for _, s := range byCat {
			list = append(list, s)
		}
		sort.Slice(list, func(i, j int) bool { return list[i].total > list[j].total })
		if len(list) > 8 {
			other := &series{Name: "Other", Values: make([]int64, len(keys))}
			for _, s := range list[7:] {
				for i, v := range s.Values {
					other.Values[i] += v
				}
			}
			list = append(list[:7], other)
		}
		return ok(w, map[string]any{"months": keys, "series": list})
	}))

	// Budget: each category's target vs this month's actual and the prior 3-month average.
	auth("GET /api/budget", withView(func(w http.ResponseWriter, r *http.Request, u *User, v view) error {
		month := r.URL.Query().Get("month")
		start, err := time.Parse("2006-01", month)
		if err != nil {
			start = time.Date(s.today().Year(), s.today().Month(), 1, 0, 0, 0, 0, time.UTC)
		}
		end := start.AddDate(0, 1, -1)
		actual, err := s.categoryTotals(r.Context(), u, v, start.Format("2006-01-02"), end.Format("2006-01-02"))
		if err != nil {
			return err
		}
		prior, err := s.categoryTotals(r.Context(), u, v, start.AddDate(0, -3, 0).Format("2006-01-02"), start.AddDate(0, 0, -1).Format("2006-01-02"))
		if err != nil {
			return err
		}
		cats, err := s.listCategories(r.Context())
		if err != nil {
			return err
		}
		key := func(c CategoryAmount) string {
			if c.CategoryID == nil {
				return "none:" + c.Kind
			}
			return *c.CategoryID
		}
		act, avg := map[string]int64{}, map[string]int64{}
		for _, c := range actual {
			act[key(c)] += c.AmountCents
		}
		for _, c := range prior {
			avg[key(c)] += c.AmountCents
		}
		type line struct {
			Category
			ActualCents     int64 `json:"actualCents"`
			AverageCents    int64 `json:"averageCents"`
		}
		out := []line{}
		for _, c := range cats {
			if c.Archived {
				continue
			}
			out = append(out, line{Category: c, ActualCents: act[c.ID], AverageCents: avg[c.ID] / 3})
		}
		uncat := map[string]any{
			"expenseCents": act["none:expense"], "incomeCents": act["none:income"],
		}
		return ok(w, map[string]any{"month": start.Format("2006-01"), "lines": out, "uncategorized": uncat})
	}))

	auth("GET /api/dashboard", withView(func(w http.ResponseWriter, r *http.Request, u *User, v view) error {
		ctx := r.Context()
		lines, err := s.listMoneylines(ctx, u, v, false)
		if err != nil {
			return err
		}
		var assets, liabilities int64
		for _, m := range lines {
			if m.Class == "liability" {
				liabilities -= m.BalanceCents
			} else {
				assets += m.BalanceCents
			}
		}
		today := s.today()
		monthStart := time.Date(today.Year(), today.Month(), 1, 0, 0, 0, 0, time.UTC)
		cats, err := s.categoryTotals(ctx, u, v, monthStart.Format("2006-01-02"), today.Format("2006-01-02"))
		if err != nil {
			return err
		}
		var spent, income int64
		for _, c := range cats {
			if c.Kind == "income" {
				income += c.AmountCents
			} else {
				spent += c.AmountCents
			}
		}
		top := []CategoryAmount{}
		for _, c := range rollUp(cats) {
			if c.Kind == "expense" && c.AmountCents > 0 {
				top = append(top, c)
			}
		}
		sort.Slice(top, func(i, j int) bool { return top[i].AmountCents > top[j].AmountCents })
		if len(top) > 6 {
			top = top[:6]
		}
		var target int64
		_ = s.db.QueryRow(ctx, `SELECT COALESCE(sum(monthly_target_cents), 0)::bigint FROM categories
			WHERE kind = 'expense' AND NOT archived`).Scan(&target)
		a := args{}
		var dups int
		_ = s.db.QueryRow(ctx, `SELECT count(*) FROM transactions t JOIN moneylines m ON m.id = t.moneyline_id
			WHERE t.review_status = 'possible_duplicate' AND `+visibleSQL("m", u, &a), a...).Scan(&dups)
		pairs, err := s.transferPairs(ctx, u, 100)
		if err != nil {
			return err
		}
		a = args{}
		var uncategorized int
		_ = s.db.QueryRow(ctx, `SELECT count(*) FROM transactions t JOIN moneylines m ON m.id = t.moneyline_id
			WHERE t.category_id IS NULL AND NOT t.is_transfer AND t.review_status = 'ok'
			  AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)
			  AND `+scopeSQL("m", u, v, &a), a...).Scan(&uncategorized)
		return ok(w, map[string]any{
			"netWorthCents": assets - liabilities, "assetsCents": assets, "liabilitiesCents": liabilities,
			"monthSpendingCents": spent, "monthIncomeCents": income, "monthTargetCents": target,
			"topCategories": top, "moneylines": lines,
			"reviewCount": dups + len(pairs), "uncategorizedCount": uncategorized,
		})
	}))
}
