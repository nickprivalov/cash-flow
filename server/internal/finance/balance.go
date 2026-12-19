package finance

import "sort"

// Snapshot is a known balance on a day (ISO date "YYYY-MM-DD").
type Snapshot struct {
	Date  string
	Cents int64
}

// DailySum is the net of a moneyline's settled transactions on one day.
type DailySum struct {
	Date  string
	Cents int64
}

// BalanceSeries computes a moneyline's balance on any day from snapshots and transactions.
//
//   - After a snapshot: that snapshot plus transactions posted after it.
//   - Before the first snapshot: the first snapshot minus transactions between the day and it.
//   - No snapshots: running sum of transactions (opening balance of zero).
type BalanceSeries struct {
	snaps []Snapshot
	days  []DailySum
	cum   []int64 // cum[i] = sum(days[0..i])
}

// NewBalanceSeries sorts its inputs; callers may pass them in any order.
func NewBalanceSeries(snaps []Snapshot, days []DailySum) *BalanceSeries {
	s := append([]Snapshot(nil), snaps...)
	d := append([]DailySum(nil), days...)
	sort.Slice(s, func(i, j int) bool { return s[i].Date < s[j].Date })
	sort.Slice(d, func(i, j int) bool { return d[i].Date < d[j].Date })
	cum := make([]int64, len(d))
	var run int64
	for i, x := range d {
		run += x.Cents
		cum[i] = run
	}
	return &BalanceSeries{snaps: s, days: d, cum: cum}
}

// through returns the sum of transactions dated on or before date.
func (b *BalanceSeries) through(date string) int64 {
	i := sort.Search(len(b.days), func(i int) bool { return b.days[i].Date > date })
	if i == 0 {
		return 0
	}
	return b.cum[i-1]
}

// At returns the balance at the end of date.
func (b *BalanceSeries) At(date string) int64 {
	if len(b.snaps) == 0 {
		return b.through(date)
	}
	i := sort.Search(len(b.snaps), func(i int) bool { return b.snaps[i].Date > date })
	if i > 0 {
		p := b.snaps[i-1]
		return p.Cents + b.through(date) - b.through(p.Date)
	}
	f := b.snaps[0]
	return f.Cents - (b.through(f.Date) - b.through(date))
}

// HasData reports whether anything is known about the moneyline.
func (b *BalanceSeries) HasData() bool { return len(b.snaps) > 0 || len(b.days) > 0 }

// LatestSnapshotDate is the most recent snapshot day, or "".
func (b *BalanceSeries) LatestSnapshotDate() string {
	if len(b.snaps) == 0 {
		return ""
	}
	return b.snaps[len(b.snaps)-1].Date
}
