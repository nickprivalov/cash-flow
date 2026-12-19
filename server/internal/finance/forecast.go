package finance

import (
	"math"
	"time"
)

// Point is one value on a dated series.
type Point struct {
	Date  string `json:"date"`
	Cents int64  `json:"cents"`
}

// Projection is a month-by-month savings forecast.
type Projection struct {
	ReachedOn *string `json:"reachedOn"` // nil = not reached within the horizon
	Months    int     `json:"months"`
	Points    []Point `json:"points"`
}

const maxMonths = 600 // 50 years

// Project grows balance monthly by APY (percent, compounded monthly) plus a monthly contribution,
// until target is reached or the horizon ends. Points start at `start`.
func Project(balance, target, monthly int64, apy float64, start time.Time) Projection {
	r := apy / 100 / 12
	p := Projection{Points: []Point{{Date: iso(start), Cents: balance}}}
	if target > 0 && balance >= target {
		d := iso(start)
		p.ReachedOn = &d
		return p
	}
	if monthly <= 0 && (r <= 0 || balance <= 0) {
		return p // never grows
	}
	bal := float64(balance)
	for m := 1; m <= maxMonths; m++ {
		bal += bal*r + float64(monthly)
		d := iso(start.AddDate(0, m, 0))
		p.Points = append(p.Points, Point{Date: d, Cents: int64(math.Round(bal))})
		if target > 0 && int64(math.Round(bal)) >= target {
			p.ReachedOn, p.Months = &d, m
			return p
		}
		if target <= 0 && m >= 24 {
			return p // no target: show two years
		}
	}
	return p
}

// RequiredMonthly is the monthly contribution needed to reach target within `months`.
func RequiredMonthly(balance, target int64, apy float64, months int) int64 {
	gap := target - balance
	if gap <= 0 {
		return 0
	}
	if months <= 0 {
		return gap
	}
	r := apy / 100 / 12
	n := float64(months)
	if r <= 0 {
		return int64(math.Ceil(float64(gap) / n))
	}
	g := math.Pow(1+r, n)
	p := (float64(target) - float64(balance)*g) * r / (g - 1)
	if p < 0 {
		return 0
	}
	return int64(math.Ceil(p))
}

// MonthsUntil counts whole months from `from` to `to` (0 if `to` is not after `from`).
func MonthsUntil(from, to time.Time) int {
	m := (to.Year()-from.Year())*12 + int(to.Month()) - int(from.Month())
	if to.Day() < from.Day() {
		m--
	}
	if m < 0 {
		return 0
	}
	return m
}

// Payoff is a loan / card payoff estimate.
type Payoff struct {
	PaidOffOn     *string `json:"paidOffOn"` // nil = payment never covers interest
	Months        int     `json:"months"`
	TotalInterest int64   `json:"totalInterestCents"`
	Points        []Point `json:"points"` // remaining owed (positive)
}

// ProjectPayoff amortizes `owed` (positive cents) at APR percent with a fixed monthly payment.
func ProjectPayoff(owed, payment int64, apr float64, start time.Time) Payoff {
	r := apr / 100 / 12
	p := Payoff{Points: []Point{{Date: iso(start), Cents: owed}}}
	if owed <= 0 {
		d := iso(start)
		p.PaidOffOn = &d
		return p
	}
	if payment <= 0 || float64(payment) <= float64(owed)*r {
		return p
	}
	bal := float64(owed)
	var interest float64
	for m := 1; m <= maxMonths; m++ {
		i := bal * r
		interest += i
		bal = bal + i - float64(payment)
		d := iso(start.AddDate(0, m, 0))
		if bal <= 0 {
			p.Points = append(p.Points, Point{Date: d, Cents: 0})
			p.PaidOffOn, p.Months = &d, m
			break
		}
		p.Points = append(p.Points, Point{Date: d, Cents: int64(math.Round(bal))})
	}
	p.TotalInterest = int64(math.Round(interest))
	return p
}

func iso(t time.Time) string { return t.Format("2006-01-02") }
