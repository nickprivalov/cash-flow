// Package finance holds pure money logic: parsing, balances, forecasts, duplicate and rule matching.
package finance

import (
	"errors"
	"strconv"
	"strings"
)

// ParseAmount turns a statement amount into cents without floating point.
// Accepts "$1,234.56", "-12.3", "(12.34)", "12.34-", "+5", " 7 ".
func ParseAmount(s string) (int64, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, errors.New("empty amount")
	}
	neg := false
	if strings.HasPrefix(s, "(") && strings.HasSuffix(s, ")") {
		neg, s = true, s[1:len(s)-1]
	}
	if strings.HasSuffix(s, "-") {
		neg, s = !neg, s[:len(s)-1]
	}
	s = strings.NewReplacer("$", "", ",", "", " ", "", "USD", "").Replace(s)
	if strings.HasPrefix(s, "-") {
		neg, s = !neg, s[1:]
	} else if strings.HasPrefix(s, "+") {
		s = s[1:]
	}
	whole, frac, _ := strings.Cut(s, ".")
	if whole == "" {
		whole = "0"
	}
	if len(frac) > 2 {
		// Round half away from zero on the third decimal; ignore the rest.
		round := frac[2] >= '5'
		frac = frac[:2]
		if round {
			c, err := parseCents(whole, frac)
			if err != nil {
				return 0, err
			}
			c++
			if neg {
				c = -c
			}
			return c, nil
		}
	}
	c, err := parseCents(whole, frac)
	if err != nil {
		return 0, err
	}
	if neg {
		c = -c
	}
	return c, nil
}

func parseCents(whole, frac string) (int64, error) {
	for len(frac) < 2 {
		frac += "0"
	}
	w, err := strconv.ParseInt(whole, 10, 64)
	if err != nil || w < 0 {
		return 0, errors.New("invalid amount")
	}
	f, err := strconv.ParseInt(frac, 10, 64)
	if err != nil || f < 0 {
		return 0, errors.New("invalid amount")
	}
	return w*100 + f, nil
}

// IsLiability reports whether a moneyline kind is owed money (negative balance by convention).
func IsLiability(kind string) bool {
	switch kind {
	case "credit_card", "mortgage", "auto_loan", "student_loan", "personal_loan", "other_liability":
		return true
	}
	return false
}

// ValidKind reports whether kind is a known moneyline kind.
func ValidKind(kind string) bool {
	switch kind {
	case "checking", "savings", "cash", "investment", "retirement", "crypto", "property", "other_asset":
		return true
	}
	return IsLiability(kind)
}
