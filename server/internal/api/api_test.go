package api

// Integration tests: real Postgres, real HTTP handlers.
// Needs TEST_DATABASE_URL (a throwaway database; its public schema is wiped each run).

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nickprivalov/cash-flow/server/internal/secret"
	"github.com/nickprivalov/cash-flow/server/internal/simplefin"
	"github.com/nickprivalov/cash-flow/server/internal/store"
)

type env struct {
	t   *testing.T
	srv *httptest.Server
	api *Server
}

type client struct {
	e    *env
	http *http.Client
}

func setup(t *testing.T) *env {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `DROP SCHEMA public CASCADE; CREATE SCHEMA public`); err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	box, _ := secret.New("test-secret-test-secret")
	s := New(pool, box, simplefin.New(), Config{SyncInterval: 24 * time.Hour})
	s.now = func() time.Time { return time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC) }
	srv := httptest.NewServer(s.Handler())
	t.Cleanup(func() { srv.Close(); pool.Close() })
	return &env{t: t, srv: srv, api: s}
}

func (e *env) client() *client {
	jar, _ := cookiejar.New(nil)
	return &client{e: e, http: &http.Client{Jar: jar}}
}

// do sends JSON and decodes JSON; fails the test unless the status matches.
func (c *client) do(method, path string, body any, wantStatus int, out any) {
	c.e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, c.e.srv.URL+path, rd)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		c.e.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != wantStatus {
		c.e.t.Fatalf("%s %s: status %d, want %d: %s", method, path, res.StatusCode, wantStatus, raw)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			c.e.t.Fatalf("%s %s: decode: %v: %s", method, path, err, raw)
		}
	}
}

type idOnly struct {
	ID string `json:"id"`
}

func names(list []Moneyline) string {
	var n []string
	for _, m := range list {
		n = append(n, m.Name)
	}
	return strings.Join(n, ",")
}

func TestHouseholdFlow(t *testing.T) {
	e := setup(t)
	nick, wife := e.client(), e.client()

	// --- auth ---
	var state struct {
		NeedsSetup bool `json:"needsSetup"`
	}
	nick.do("GET", "/api/auth/state", nil, 200, &state)
	if !state.NeedsSetup {
		t.Fatal("fresh DB should need setup")
	}
	var me User
	nick.do("POST", "/api/auth/setup", map[string]string{"username": "Nick", "displayName": "Nick", "password": "password1"}, 200, &me)
	nick.do("POST", "/api/auth/setup", map[string]string{"username": "x", "password": "password1"}, 409, nil)
	var partner User
	nick.do("POST", "/api/users", map[string]string{"username": "wife", "displayName": "Partner", "password": "password2"}, 201, &partner)
	wife.do("GET", "/api/moneylines", nil, 401, nil)
	wife.do("POST", "/api/auth/login", map[string]string{"username": "wife", "password": "nope"}, 401, nil)
	wife.do("POST", "/api/auth/login", map[string]string{"username": "WIFE", "password": "password2"}, 200, nil)

	// --- moneylines & privacy ---
	var checking, savings, card Moneyline
	nick.do("POST", "/api/moneylines", map[string]any{"name": "Joint Checking", "kind": "checking", "ownerId": nil,
		"openingBalanceCents": 300000, "openingBalanceDate": "2026-06-01"}, 201, &checking)
	nick.do("POST", "/api/moneylines", map[string]any{"name": "Nick Savings", "kind": "savings", "ownerId": me.ID, "isPrivate": true,
		"interestRate": 4.0, "openingBalanceCents": 500000, "openingBalanceDate": "2026-06-01"}, 201, &savings)
	wife.do("POST", "/api/moneylines", map[string]any{"name": "Her Card", "kind": "credit_card", "ownerId": partner.ID,
		"creditLimitCents": 500000, "interestRate": 24.0, "paymentCents": 10000, "openingBalanceCents": -20000, "openingBalanceDate": "2026-06-01"}, 201, &card)
	// Nobody can make someone else's moneyline private.
	wife.do("POST", "/api/moneylines", map[string]any{"name": "Sneaky", "kind": "cash", "ownerId": me.ID, "isPrivate": true}, 400, nil)

	// Visible note: set on create, validated, cleared by PATCH.
	if card.Callout != "" || card.CalloutUntil != nil {
		t.Fatalf("new card should have no callout: %+v", card)
	}
	wife.do("PATCH", "/api/moneylines/"+card.ID, map[string]any{"callout": " 0% APR until 03/2027 ", "calloutUntil": "2027-03-31"}, 200, &card)
	if card.Callout != "0% APR until 03/2027" || card.CalloutUntil == nil || *card.CalloutUntil != "2027-03-31" {
		t.Fatalf("callout not saved: %q %v", card.Callout, card.CalloutUntil)
	}
	wife.do("PATCH", "/api/moneylines/"+card.ID, map[string]any{"calloutUntil": "03/2027"}, 400, nil)
	wife.do("PATCH", "/api/moneylines/"+card.ID, map[string]any{"callout": strings.Repeat("x", 81)}, 400, nil)
	var promo Moneyline
	wife.do("POST", "/api/moneylines", map[string]any{"name": "Promo Card", "kind": "credit_card", "ownerId": partner.ID,
		"callout": "Annual fee waived", "calloutUntil": ""}, 201, &promo)
	if promo.Callout != "Annual fee waived" || promo.CalloutUntil != nil {
		t.Fatalf("promo callout = %q %v", promo.Callout, promo.CalloutUntil)
	}
	wife.do("PATCH", "/api/moneylines/"+promo.ID, map[string]any{"callout": "", "calloutUntil": nil}, 200, &promo)
	if promo.Callout != "" {
		t.Fatalf("callout not cleared: %q", promo.Callout)
	}
	wife.do("DELETE", "/api/moneylines/"+promo.ID, nil, 200, nil)

	var list []Moneyline
	wife.do("GET", "/api/moneylines?view=household", nil, 200, &list)
	if names(list) != "Her Card,Joint Checking" {
		t.Fatalf("wife household = %s", names(list))
	}
	wife.do("GET", "/api/moneylines?view="+me.ID, nil, 200, &list)
	if names(list) != "Joint Checking" {
		t.Fatalf("wife viewing nick = %s", names(list))
	}
	wife.do("GET", "/api/moneylines/"+savings.ID, nil, 404, nil)
	nick.do("GET", "/api/moneylines?view=household", nil, 200, &list)
	if names(list) != "Her Card,Joint Checking" {
		t.Fatalf("nick household should exclude his private savings: %s", names(list))
	}
	nick.do("GET", "/api/moneylines?view="+me.ID, nil, 200, &list)
	if names(list) != "Joint Checking,Nick Savings" {
		t.Fatalf("nick own view = %s", names(list))
	}
	var detail struct {
		Moneyline Moneyline       `json:"moneyline"`
		Payoff    *map[string]any `json:"payoff"`
	}
	wife.do("GET", "/api/moneylines/"+card.ID, nil, 200, &detail)
	if detail.Payoff == nil || detail.Moneyline.BalanceCents != -20000 {
		t.Fatalf("card detail = %+v", detail)
	}

	// --- categories, manual transactions, balances ---
	var cats []Category
	nick.do("GET", "/api/categories", nil, 200, &cats)
	catID := func(name string) string {
		for _, c := range cats {
			if c.Name == name {
				return c.ID
			}
		}
		t.Fatalf("no category %s", name)
		return ""
	}
	var groceryTxn, cardTxn, payOut, payIn Transaction
	nick.do("POST", "/api/transactions", map[string]any{"moneylineId": checking.ID, "postedOn": "2026-06-05", "amountCents": -5000,
		"payee": "Kroger", "categoryId": catID("Groceries"), "notes": "weekly shop"}, 201, &groceryTxn)
	wife.do("POST", "/api/transactions", map[string]any{"moneylineId": card.ID, "postedOn": "2026-06-06", "amountCents": -12000,
		"payee": "Shell", "categoryId": catID("Fuel")}, 201, &cardTxn)
	nick.do("POST", "/api/transactions", map[string]any{"moneylineId": checking.ID, "postedOn": "2026-06-10", "amountCents": -20000,
		"payee": "CARD PAYMENT"}, 201, &payOut)
	wife.do("POST", "/api/transactions", map[string]any{"moneylineId": card.ID, "postedOn": "2026-06-11", "amountCents": 20000,
		"payee": "PAYMENT THANK YOU"}, 201, &payIn)
	wife.do("POST", "/api/transactions", map[string]any{"moneylineId": savings.ID, "postedOn": "2026-06-11", "amountCents": 100}, 404, nil)

	nick.do("GET", "/api/moneylines/"+checking.ID, nil, 200, &detail)
	if detail.Moneyline.BalanceCents != 300000-5000-20000 {
		t.Fatalf("checking balance = %d", detail.Moneyline.BalanceCents)
	}

	// --- transfer suggestion & linking ---
	var review struct {
		Duplicates []any `json:"duplicates"`
		Transfers  []struct {
			Out Transaction `json:"out"`
			In  Transaction `json:"in"`
		} `json:"transfers"`
	}
	nick.do("GET", "/api/review", nil, 200, &review)
	if len(review.Transfers) != 1 || review.Transfers[0].Out.ID != payOut.ID || review.Transfers[0].In.ID != payIn.ID {
		t.Fatalf("transfer suggestions = %+v", review.Transfers)
	}
	// Before linking, the payment looks like spending.
	var spend []CategoryAmount
	nick.do("GET", "/api/reports/spending?view=household&from=2026-06-01&to=2026-06-30", nil, 200, &spend)
	if total(spend) != 5000+12000+20000 {
		t.Fatalf("pre-link spending = %d", total(spend))
	}
	nick.do("POST", "/api/review/transfers", map[string]string{"outId": payOut.ID, "inId": payIn.ID, "action": "link"}, 200, nil)
	nick.do("GET", "/api/reports/spending?view=household&from=2026-06-01&to=2026-06-30", nil, 200, &spend)
	if total(spend) != 5000+12000 {
		t.Fatalf("post-link spending = %d (%+v)", total(spend), spend)
	}
	wife.do("GET", "/api/reports/spending?view="+partner.ID+"&from=2026-06-01&to=2026-06-30", nil, 200, &spend)
	if total(spend) != 5000+12000 {
		t.Fatalf("wife view spending = %d", total(spend))
	}

	// --- transfer from a private moneyline shows as hidden in the household ---
	var privOut, jointIn Transaction
	nick.do("POST", "/api/transactions", map[string]any{"moneylineId": savings.ID, "postedOn": "2026-06-12", "amountCents": -30000, "payee": "to checking"}, 201, &privOut)
	nick.do("POST", "/api/transactions", map[string]any{"moneylineId": checking.ID, "postedOn": "2026-06-12", "amountCents": 30000, "payee": "from savings"}, 201, &jointIn)
	nick.do("POST", "/api/transactions/"+jointIn.ID+"/transfer", map[string]any{"isTransfer": true, "peerId": privOut.ID}, 200, nil)
	var page struct {
		Items []Transaction `json:"items"`
		Total int           `json:"total"`
	}
	wife.do("GET", "/api/transactions?view=household&moneylineId="+checking.ID, nil, 200, &page)
	var found bool
	for _, tx := range page.Items {
		if tx.ID == jointIn.ID {
			found = true
			if tx.TransferPeer == nil || !tx.TransferPeer.Hidden || tx.TransferPeer.MoneylineName != nil {
				t.Fatalf("private peer should be hidden: %+v", tx.TransferPeer)
			}
		}
	}
	if !found {
		t.Fatal("joint transfer missing from household list")
	}
	nick.do("GET", "/api/transactions?view="+me.ID+"&moneylineId="+checking.ID, nil, 200, &page)
	for _, tx := range page.Items {
		if tx.ID == jointIn.ID && (tx.TransferPeer == nil || tx.TransferPeer.Hidden) {
			t.Fatalf("owner's own view should show the private peer: %+v", tx.TransferPeer)
		}
	}
	// Categorizing one side turns it back into income and drops the link on both sides.
	var recat Transaction
	nick.do("PATCH", "/api/transactions/"+jointIn.ID, map[string]any{"categoryId": catID("Other income")}, 200, &recat)
	if recat.IsTransfer || recat.TransferPeer != nil {
		t.Fatalf("categorized transfer should be unlinked: %+v", recat)
	}
	var peer Transaction
	nick.do("POST", "/api/transactions/"+privOut.ID+"/transfer", map[string]any{"isTransfer": true}, 200, &peer)
	if peer.TransferPeer != nil {
		t.Fatalf("peer should have lost its link: %+v", peer.TransferPeer)
	}

	// --- splits ---
	nick.do("PATCH", "/api/transactions/"+groceryTxn.ID, map[string]any{"splits": []map[string]any{
		{"categoryId": catID("Groceries"), "amountCents": -3000}, {"categoryId": catID("Household"), "amountCents": -1000}}}, 400, nil)
	var split Transaction
	nick.do("PATCH", "/api/transactions/"+groceryTxn.ID, map[string]any{"splits": []map[string]any{
		{"categoryId": catID("Groceries"), "amountCents": -3000}, {"categoryId": catID("Household"), "amountCents": -2000}}}, 200, &split)
	if len(split.Splits) != 2 || split.CategoryID != nil || split.Notes != "weekly shop" {
		t.Fatalf("split = %+v", split)
	}
	nick.do("GET", "/api/reports/spending?view=household&by=category&from=2026-06-01&to=2026-06-30", nil, 200, &spend)
	if amountFor(spend, "Household") != 2000 || amountFor(spend, "Groceries") != 3000 {
		t.Fatalf("split spending = %+v", spend)
	}

	// --- CSV import: possible duplicate, exact re-import, undo ---
	csv := "Date,Description,Amount\n2026-06-05,KROGER #44,-50.00\n2026-06-13,Netflix,-15.49\n"
	var preview struct {
		Rows []struct {
			Row    int    `json:"row"`
			Status string `json:"status"`
		} `json:"rows"`
	}
	nick.do("POST", "/api/imports/preview", map[string]any{"moneylineId": checking.ID, "filename": "june.csv", "content": csv}, 200, &preview)
	if len(preview.Rows) != 2 || preview.Rows[0].Status != "possible" || preview.Rows[1].Status != "new" {
		t.Fatalf("preview = %+v", preview)
	}
	var commit struct {
		BatchID  string `json:"batchId"`
		Inserted int    `json:"inserted"`
		Flagged  int    `json:"flagged"`
	}
	nick.do("POST", "/api/imports/commit", map[string]any{"moneylineId": checking.ID, "filename": "june.csv", "content": csv, "saveProfile": "Bank CSV"}, 200, &commit)
	if commit.Inserted != 2 || commit.Flagged != 1 {
		t.Fatalf("commit = %+v", commit)
	}
	nick.do("POST", "/api/imports/preview", map[string]any{"moneylineId": checking.ID, "content": csv}, 200, &preview)
	if preview.Rows[0].Status != "exact" || preview.Rows[1].Status != "exact" {
		t.Fatalf("re-import should be exact duplicates: %+v", preview)
	}
	var counts map[string]int
	nick.do("GET", "/api/review/count", nil, 200, &counts)
	if counts["duplicates"] != 1 {
		t.Fatalf("review count = %v", counts)
	}
	var reviewDup struct {
		Duplicates []struct {
			Incoming Transaction  `json:"incoming"`
			Existing *Transaction `json:"existing"`
		} `json:"duplicates"`
	}
	nick.do("GET", "/api/review", nil, 200, &reviewDup)
	if len(reviewDup.Duplicates) != 1 || reviewDup.Duplicates[0].Existing == nil || reviewDup.Duplicates[0].Existing.ID != groceryTxn.ID {
		t.Fatalf("dup review = %+v", reviewDup)
	}
	nick.do("POST", "/api/review/duplicates/"+reviewDup.Duplicates[0].Incoming.ID, map[string]string{"action": "discard"}, 200, nil)
	nick.do("GET", "/api/review/count", nil, 200, &counts)
	if counts["duplicates"] != 0 {
		t.Fatalf("after discard = %v", counts)
	}
	var profiles []map[string]any
	nick.do("GET", "/api/import-profiles", nil, 200, &profiles)
	if len(profiles) != 1 {
		t.Fatalf("profiles = %v", profiles)
	}
	nick.do("DELETE", "/api/imports/"+commit.BatchID, nil, 200, nil)
	nick.do("GET", "/api/transactions?q=netflix", nil, 200, &page)
	if page.Total != 0 {
		t.Fatalf("undo import should remove rows, got %d", page.Total)
	}

	// --- rules ---
	nick.do("POST", "/api/rules", map[string]any{"field": "payee", "matchType": "contains", "pattern": "starbucks", "categoryId": catID("Coffee")}, 201, nil)
	nick.do("POST", "/api/rules", map[string]any{"matchType": "regex", "pattern": "([", "categoryId": catID("Coffee")}, 400, nil)
	var coffee Transaction
	nick.do("POST", "/api/transactions", map[string]any{"moneylineId": checking.ID, "postedOn": "2026-06-14", "amountCents": -650, "payee": "STARBUCKS 123"}, 201, &coffee)
	if coffee.CategoryName == nil || *coffee.CategoryName != "Coffee" {
		t.Fatalf("rule should categorize: %+v", coffee.CategoryName)
	}

	// --- buckets & forecasts ---
	var b Bucket
	nick.do("POST", "/api/buckets", map[string]any{"moneylineId": savings.ID, "name": "Toy", "targetCents": 10000, "targetDate": "2026-12-15",
		"monthlyContributionCents": 2000, "startingCents": 2000}, 201, &b)
	if b.BalanceCents != 2000 || b.Forecast == nil || b.Forecast.Planned.ReachedOn == nil || b.Forecast.RequiredMonthlyCents == nil {
		t.Fatalf("bucket = %+v", b)
	}
	var b2 Bucket
	nick.do("POST", "/api/buckets", map[string]any{"moneylineId": savings.ID, "name": "Trip", "targetCents": 1000000, "startingCents": 6000}, 201, &b2)
	wife.do("POST", "/api/buckets/"+b.ID+"/entries", map[string]any{"amountCents": 100, "kind": "contribution"}, 404, nil)
	nick.do("POST", "/api/buckets/"+b.ID+"/entries", map[string]any{"amountCents": 500, "kind": "withdrawal"}, 200, &b)
	if b.BalanceCents != 1500 {
		t.Fatalf("after withdrawal = %d", b.BalanceCents)
	}
	nick.do("POST", "/api/buckets/transfer", map[string]any{"fromId": b2.ID, "toId": b.ID, "amountCents": 500}, 200, nil)
	bucketBal := func(id string) int64 {
		var d struct {
			Bucket Bucket `json:"bucket"`
		}
		nick.do("GET", "/api/buckets/"+id, nil, 200, &d)
		return d.Bucket.BalanceCents
	}
	before := bucketBal(b.ID) + bucketBal(b2.ID)
	nick.do("POST", "/api/moneylines/"+savings.ID+"/distribute-interest", map[string]any{"amountCents": 101}, 200, nil)
	if got := bucketBal(b.ID) + bucketBal(b2.ID) - before; got != 101 {
		t.Fatalf("interest split added %d, want 101", got)
	}
	var savingsView []struct {
		Moneyline        Moneyline `json:"moneyline"`
		AllocatedCents   int64     `json:"allocatedCents"`
		UnallocatedCents int64     `json:"unallocatedCents"`
		OverAllocated    bool      `json:"overAllocated"`
		Buckets          []Bucket  `json:"buckets"`
	}
	nick.do("GET", "/api/savings?view="+me.ID, nil, 200, &savingsView)
	if len(savingsView) != 1 || len(savingsView[0].Buckets) != 2 || savingsView[0].AllocatedCents != 2000+5500+101 {
		t.Fatalf("savings = %+v", savingsView)
	}
	wife.do("GET", "/api/savings?view=household", nil, 200, &savingsView)
	if len(savingsView) != 0 {
		t.Fatal("private savings must not show in household")
	}
	// Over-allocation is allowed and flagged.
	nick.do("POST", "/api/buckets/"+b2.ID+"/entries", map[string]any{"amountCents": 10000000, "kind": "contribution"}, 200, nil)
	nick.do("GET", "/api/savings?view="+me.ID, nil, 200, &savingsView)
	if !savingsView[0].OverAllocated {
		t.Fatal("expected over-allocation flag")
	}

	// --- auto contributions ---
	nick.do("PATCH", "/api/buckets/"+b.ID, map[string]any{"autoContribute": true, "contributionDay": 1}, 200, nil)
	e.api.now = func() time.Time { return time.Date(2026, 8, 2, 0, 0, 0, 0, time.UTC) }
	n, err := e.api.RunAutoContributions(context.Background())
	if err != nil || n != 2 { // Jul 1 + Aug 1
		t.Fatalf("auto contributions = %d, %v", n, err)
	}
	if n, _ := e.api.RunAutoContributions(context.Background()); n != 0 {
		t.Fatalf("second run should add nothing, got %d", n)
	}
	e.api.now = func() time.Time { return time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC) }

	// --- reports & dashboard ---
	var nw []NetWorthPoint
	nick.do("GET", "/api/reports/net-worth?view=household&months=3", nil, 200, &nw)
	if len(nw) != 3 {
		t.Fatalf("net worth points = %d", len(nw))
	}
	last := nw[len(nw)-1]
	nick.do("GET", "/api/moneylines?view=household", nil, 200, &list)
	var want int64
	for _, m := range list {
		want += m.BalanceCents
	}
	if last.NetCents != want {
		t.Fatalf("net worth %d != sum of balances %d", last.NetCents, want)
	}
	var cf []CashFlowMonth
	nick.do("GET", "/api/reports/cash-flow?view=household&months=2", nil, 200, &cf)
	if len(cf) != 2 || cf[1].Month != "2026-06" || cf[1].ExpenseCents != 5000+12000+650 {
		t.Fatalf("cash flow = %+v", cf)
	}
	var dash map[string]any
	wife.do("GET", "/api/dashboard?view=household", nil, 200, &dash)
	if dash["monthSpendingCents"].(float64) != 5000+12000+650 {
		t.Fatalf("dashboard = %v", dash["monthSpendingCents"])
	}
	var trend map[string]any
	nick.do("GET", "/api/reports/category-trend?view=household&months=3", nil, 200, &trend)
	var budget map[string]any
	nick.do("GET", "/api/budget?view=household&month=2026-06", nil, 200, &budget)

	// --- CSRF guard ---
	req, _ := http.NewRequest("POST", e.srv.URL+"/api/transactions", strings.NewReader("moneylineId=x"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	res, _ := nick.http.Do(req)
	if res.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("form post should be refused, got %d", res.StatusCode)
	}
}

func total(list []CategoryAmount) int64 {
	var t int64
	for _, c := range list {
		t += c.AmountCents
	}
	return t
}

func amountFor(list []CategoryAmount, name string) int64 {
	for _, c := range list {
		if c.Name == name {
			return c.AmountCents
		}
	}
	return 0
}

// TestSimpleFinSync drives claim + sync against a fake SimpleFIN server.
func TestSimpleFinSync(t *testing.T) {
	e := setup(t)
	nick := e.client()
	nick.do("POST", "/api/auth/setup", map[string]string{"username": "nick", "password": "password1"}, 200, nil)

	pending := true
	var fake *httptest.Server
	fake = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == "POST" && r.URL.Path == "/claim/abc":
			fmt.Fprintf(w, "https://user:pass@%s/simplefin", strings.TrimPrefix(fake.URL, "https://"))
		case r.URL.Path == "/simplefin/accounts":
			if u, p, ok := r.BasicAuth(); !ok || u != "user" || p != "pass" {
				w.WriteHeader(403)
				return
			}
			txns := `{"id":"t1","posted":1781000000,"amount":"-42.10","description":"GROCERY MART","payee":"Grocery Mart"}`
			if pending {
				txns += `,{"id":"p1","posted":0,"transacted_at":1781200000,"amount":"-9.99","description":"PENDING THING","pending":true}`
			} else {
				txns += `,{"id":"p2","posted":1781300000,"amount":"-9.99","description":"POSTED THING"}`
			}
			fmt.Fprintf(w, `{"errors":[],"accounts":[{"org":{"domain":"bank.example","name":"Example Bank","sfin-url":"x","id":"org1"},
				"id":"acct1","name":"Everyday Checking","currency":"USD","balance":"1500.00","available-balance":"1400.00",
				"balance-date":1781300000,"transactions":[%s]}]}`, txns)
		default:
			w.WriteHeader(404)
		}
	}))
	defer fake.Close()
	e.api.sf = &simplefin.Client{HTTP: fake.Client()}

	token := base64Std(fake.URL + "/claim/abc")
	var created struct {
		ID   string      `json:"id"`
		Sync *SyncResult `json:"sync"`
	}
	nick.do("POST", "/api/simplefin/connections", map[string]string{"setupToken": token, "label": "Bridge"}, 201, &created)
	if created.Sync == nil || created.Sync.Accounts != 1 || created.Sync.Added != 0 {
		t.Fatalf("first sync (unlinked) = %+v", created.Sync)
	}
	var conns []struct {
		Accounts []struct {
			ID          string  `json:"id"`
			MoneylineID *string `json:"moneylineId"`
		} `json:"accounts"`
	}
	nick.do("GET", "/api/simplefin/connections", nil, 200, &conns)
	if len(conns) != 1 || len(conns[0].Accounts) != 1 {
		t.Fatalf("connections = %+v", conns)
	}
	var link struct {
		MoneylineID *string     `json:"moneylineId"`
		Sync        *SyncResult `json:"sync"`
	}
	nick.do("PATCH", "/api/simplefin/accounts/acct1", map[string]any{"create": map[string]any{"kind": "checking", "ownerId": nil}}, 200, &link)
	if link.MoneylineID == nil || link.Sync == nil || link.Sync.Added != 2 {
		t.Fatalf("link = %+v", link)
	}
	var m struct {
		Moneyline Moneyline `json:"moneyline"`
	}
	nick.do("GET", "/api/moneylines/"+*link.MoneylineID, nil, 200, &m)
	if m.Moneyline.BalanceCents != 150000 || m.Moneyline.InstitutionName == nil || *m.Moneyline.InstitutionName != "Example Bank" || !m.Moneyline.Linked {
		t.Fatalf("linked moneyline = %+v", m.Moneyline)
	}
	// Pending row is replaced when it posts under a new id.
	pending = false
	var res SyncResult
	nick.do("POST", "/api/simplefin/connections/"+created.ID+"/sync", nil, 200, &res)
	var page struct {
		Items []Transaction `json:"items"`
	}
	nick.do("GET", "/api/transactions?moneylineId="+*link.MoneylineID, nil, 200, &page)
	if len(page.Items) != 2 {
		t.Fatalf("after posting: %d rows", len(page.Items))
	}
	for _, tx := range page.Items {
		if tx.Pending {
			t.Fatalf("stale pending row left: %+v", tx)
		}
	}
	// Deleting a synced row keeps it from coming back.
	nick.do("DELETE", "/api/transactions/"+page.Items[0].ID, nil, 200, nil)
	nick.do("POST", "/api/simplefin/connections/"+created.ID+"/sync", nil, 200, &res)
	nick.do("GET", "/api/transactions?moneylineId="+*link.MoneylineID, nil, 200, &page)
	if len(page.Items) != 1 {
		t.Fatalf("deleted row came back: %d rows", len(page.Items))
	}
	nick.do("POST", "/api/simplefin/connections", map[string]string{"setupToken": "not base64!"}, 400, nil)
}

func base64Std(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
