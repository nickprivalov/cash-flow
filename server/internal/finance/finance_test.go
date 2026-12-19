package finance

import (
	"testing"
	"time"
)

func TestParseAmount(t *testing.T) {
	cases := map[string]int64{
		"12.34": 1234, "-12.34": -1234, "$1,234.56": 123456, "(12.34)": -1234, "12.34-": -1234,
		"+5": 500, " 7 ": 700, "0.5": 50, ".99": 99, "12.345": 1235, "-0.01": -1, "1,000": 100000,
	}
	for in, want := range cases {
		got, err := ParseAmount(in)
		if err != nil || got != want {
			t.Errorf("ParseAmount(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "abc", "1.2.3", "--5"} {
		if _, err := ParseAmount(bad); err == nil {
			t.Errorf("ParseAmount(%q) should fail", bad)
		}
	}
}

func TestBalanceSeries(t *testing.T) {
	days := []DailySum{{"2026-01-05", -100}, {"2026-01-10", 500}, {"2026-02-01", -50}}
	// No snapshots: running sum.
	b := NewBalanceSeries(nil, days)
	if got := b.At("2026-01-31"); got != 400 {
		t.Fatalf("no-snapshot At = %d, want 400", got)
	}
	// Snapshot on Jan 10 of 1000 (after that day's txns).
	b = NewBalanceSeries([]Snapshot{{"2026-01-10", 1000}}, days)
	checks := map[string]int64{
		"2026-01-01": 600,  // before: 1000 - (500 - 100)
		"2026-01-05": 500,  // 1000 - 500 (txns after Jan 5 up to Jan 10)
		"2026-01-10": 1000, // snapshot
		"2026-02-15": 950,  // 1000 - 50
	}
	for d, want := range checks {
		if got := b.At(d); got != want {
			t.Errorf("At(%s) = %d, want %d", d, got, want)
		}
	}
	// Two snapshots: carry forward from the previous one.
	b = NewBalanceSeries([]Snapshot{{"2026-01-01", 300000}, {"2026-07-01", 310000}}, nil)
	if got := b.At("2026-03-01"); got != 300000 {
		t.Errorf("between snapshots = %d, want 300000", got)
	}
}

func TestProject(t *testing.T) {
	start := time.Date(2026, 1, 15, 0, 0, 0, 0, time.UTC)
	p := Project(0, 10000, 2500, 0, start)
	if p.ReachedOn == nil || *p.ReachedOn != "2026-05-15" || p.Months != 4 {
		t.Fatalf("Project = %+v", p)
	}
	never := Project(100, 10000, 0, 0, start)
	if never.ReachedOn != nil {
		t.Fatal("no contribution and no interest should never reach target")
	}
	done := Project(20000, 10000, 0, 0, start)
	if done.ReachedOn == nil || *done.ReachedOn != "2026-01-15" {
		t.Fatal("already funded should be reached today")
	}
	withInterest := Project(0, 100000, 1000, 5, start)
	noInterest := Project(0, 100000, 1000, 0, start)
	if withInterest.Months >= noInterest.Months {
		t.Fatalf("interest should help: %d vs %d", withInterest.Months, noInterest.Months)
	}
}

func TestRequiredMonthly(t *testing.T) {
	if got := RequiredMonthly(0, 12000, 0, 12); got != 1000 {
		t.Fatalf("got %d", got)
	}
	if got := RequiredMonthly(15000, 12000, 0, 12); got != 0 {
		t.Fatalf("already funded: got %d", got)
	}
	withAPY := RequiredMonthly(0, 1200000, 4, 24)
	if withAPY >= 50000 || withAPY < 45000 {
		t.Fatalf("4%% APY over 24 months: got %d", withAPY)
	}
	// The required amount actually reaches the target.
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	p := Project(0, 1200000, withAPY, 4, start)
	if p.Months != 24 {
		t.Fatalf("required monthly should land in 24 months, got %d", p.Months)
	}
}

func TestPayoff(t *testing.T) {
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	p := ProjectPayoff(100000, 10000, 0, start)
	if p.PaidOffOn == nil || p.Months != 10 || p.TotalInterest != 0 {
		t.Fatalf("payoff = %+v", p)
	}
	stuck := ProjectPayoff(100000, 1000, 24, start) // interest 2000/mo > payment
	if stuck.PaidOffOn != nil {
		t.Fatal("payment below interest should never pay off")
	}
}

func TestDuplicates(t *testing.T) {
	a := DupCandidate{"2026-03-01", -4599, "AMZN Mktp US*2K4"}
	if !IsProbableDuplicate(a, DupCandidate{"2026-03-01", -4599, "something else"}) {
		t.Error("same day + amount is a duplicate")
	}
	if !IsProbableDuplicate(a, DupCandidate{"2026-03-03", -4599, "Amazon Marketplace AMZN Mktp"}) {
		t.Error("near date + similar payee is a duplicate")
	}
	if IsProbableDuplicate(a, DupCandidate{"2026-03-03", -4599, "Shell Oil"}) {
		t.Error("different payee on another day is not a duplicate")
	}
	if IsProbableDuplicate(a, DupCandidate{"2026-03-01", -4598, "AMZN"}) {
		t.Error("different amount is never a duplicate")
	}
}

func TestRules(t *testing.T) {
	cat := "groceries"
	rules := []Rule{
		{ID: "1", Field: "payee", MatchType: "regex", Pattern: `^kroger\b`, CategoryID: &cat},
		{ID: "2", Field: "any", MatchType: "contains", Pattern: "payment thank you", MarkTransfer: true},
	}
	if r := FirstMatch(rules, "KROGER #123", ""); r == nil || r.ID != "1" {
		t.Error("regex rule should match case-insensitively")
	}
	if r := FirstMatch(rules, "", "AUTOPAY PAYMENT THANK YOU"); r == nil || !r.MarkTransfer {
		t.Error("contains rule should match description")
	}
	if FirstMatch(rules, "Target", "") != nil {
		t.Error("nothing should match")
	}
	if ValidPattern("regex", "([") {
		t.Error("broken regex should be invalid")
	}
}
