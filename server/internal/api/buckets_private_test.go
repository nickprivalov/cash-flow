package api

import (
	"strings"
	"testing"
)

type savingsAccount struct {
	Moneyline      Moneyline `json:"moneyline"`
	AllocatedCents int64     `json:"allocatedCents"`
	Unallocated    int64     `json:"unallocatedCents"`
	Buckets        []Bucket  `json:"buckets"`
	PrivateCount   int       `json:"privateCount"`
	PrivateCents   int64     `json:"privateCents"`
}

func bucketNames(a savingsAccount) string {
	var n []string
	for _, b := range a.Buckets {
		n = append(n, b.Name)
	}
	return strings.Join(n, ",")
}

func TestPrivateBuckets(t *testing.T) {
	e := setup(t)
	alex, jordan := e.client(), e.client()
	alex.do("POST", "/api/auth/setup", map[string]string{"username": "alex", "password": "password1"}, 200, nil)
	var jordanUser User
	alex.do("POST", "/api/users", map[string]string{"username": "jordan", "displayName": "Jordan", "password": "password2"}, 201, &jordanUser)
	jordan.do("POST", "/api/auth/login", map[string]string{"username": "jordan", "password": "password2"}, 200, nil)

	var joint Moneyline
	alex.do("POST", "/api/moneylines", map[string]any{"name": "Joint Savings", "kind": "savings",
		"openingBalanceCents": 100000, "openingBalanceDate": "2026-06-01"}, 201, &joint)
	var trip, gift Bucket
	alex.do("POST", "/api/buckets", map[string]any{"moneylineId": joint.ID, "name": "Trip", "startingCents": 20000}, 201, &trip)
	jordan.do("POST", "/api/buckets", map[string]any{"moneylineId": joint.ID, "name": "Gift for Alex", "isPrivate": true, "startingCents": 30000}, 201, &gift)
	if !gift.IsPrivate || gift.CreatedBy == nil || *gift.CreatedBy != jordanUser.ID {
		t.Fatalf("gift = %+v", gift)
	}

	savings := func(c *client, view string) savingsAccount {
		t.Helper()
		var list []savingsAccount
		c.do("GET", "/api/savings?view="+view, nil, 200, &list)
		if len(list) != 1 {
			t.Fatalf("savings accounts = %d", len(list))
		}
		return list[0]
	}
	// Alex sees the money as allocated, but not the plan.
	a := savings(alex, "all")
	if bucketNames(a) != "Trip" || a.PrivateCount != 1 || a.PrivateCents != 30000 || a.AllocatedCents != 50000 || a.Unallocated != 50000 {
		t.Fatalf("alex sees %s private=%d/%d alloc=%d", bucketNames(a), a.PrivateCount, a.PrivateCents, a.AllocatedCents)
	}
	// Jordan sees it in their own views; the household view hides it like a private moneyline.
	if j := savings(jordan, "all"); bucketNames(j) != "Trip,Gift for Alex" || j.PrivateCount != 0 || j.AllocatedCents != 50000 {
		t.Fatalf("jordan all = %s private=%d", bucketNames(j), j.PrivateCount)
	}
	if j := savings(jordan, "household"); bucketNames(j) != "Trip" || j.PrivateCount != 1 || j.AllocatedCents != 50000 {
		t.Fatalf("jordan household = %s private=%d", bucketNames(j), j.PrivateCount)
	}

	// Every per-plan endpoint is a 404 for Alex.
	alex.do("GET", "/api/buckets/"+gift.ID, nil, 404, nil)
	alex.do("PATCH", "/api/buckets/"+gift.ID, map[string]any{"name": "peek"}, 404, nil)
	alex.do("POST", "/api/buckets/"+gift.ID+"/entries", map[string]any{"amountCents": 100, "kind": "withdrawal"}, 404, nil)
	alex.do("POST", "/api/buckets/transfer", map[string]any{"fromId": gift.ID, "toId": trip.ID, "amountCents": 100}, 404, nil)
	alex.do("DELETE", "/api/buckets/"+gift.ID, nil, 404, nil)

	// Only the maker can change a plan's privacy.
	jordan.do("PATCH", "/api/buckets/"+trip.ID, map[string]any{"isPrivate": true}, 403, nil)
	alex.do("PATCH", "/api/buckets/"+trip.ID, map[string]any{"isPrivate": true}, 200, &trip)
	if !trip.IsPrivate {
		t.Fatal("alex could not make own plan private")
	}
	alex.do("PATCH", "/api/buckets/"+trip.ID, map[string]any{"isPrivate": false}, 200, &trip)

	// Interest splits across all plans by balance, without revealing shares.
	var res map[string]any
	alex.do("POST", "/api/moneylines/"+joint.ID+"/distribute-interest", map[string]any{"amountCents": 1000}, 200, &res)
	if _, leaked := res["amounts"]; leaked || res["distributedCents"] != float64(1000) {
		t.Fatalf("interest response = %v", res)
	}
	var detail struct {
		Bucket Bucket `json:"bucket"`
	}
	jordan.do("GET", "/api/buckets/"+gift.ID, nil, 200, &detail)
	if detail.Bucket.BalanceCents != 30600 {
		t.Fatalf("gift after interest = %d, want 30600", detail.Bucket.BalanceCents)
	}
}
