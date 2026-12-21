package api

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"testing"

	"github.com/jackc/pgx/v5"
)

// canonical decodes each backed-up table and sorts its rows, so two backups compare by content.
func canonical(t *testing.T, b backupFile) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	for name, raw := range b.Tables {
		var rows []json.RawMessage
		if err := json.Unmarshal(raw, &rows); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		var keys []string
		for _, r := range rows {
			var m map[string]any
			_ = json.Unmarshal(r, &m)
			k, _ := json.Marshal(m) // map keys marshal sorted
			keys = append(keys, string(k))
		}
		sort.Strings(keys)
		out[name] = keys
	}
	return out
}

func TestBackupRestore(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	admin, member := e.client(), e.client()

	var me, partner User
	admin.do("POST", "/api/auth/setup", map[string]string{"username": "alex", "displayName": "Alex", "password": "password1"}, 200, &me)
	if !me.IsAdmin {
		t.Fatal("first member should be admin")
	}
	admin.do("POST", "/api/users", map[string]string{"username": "jordan", "displayName": "Jordan", "password": "password2"}, 201, &partner)
	if partner.IsAdmin {
		t.Fatal("second member should not be admin")
	}
	member.do("POST", "/api/auth/login", map[string]string{"username": "jordan", "password": "password2"}, 200, nil)
	member.do("GET", "/api/admin/backup", nil, 403, nil)
	member.do("POST", "/api/admin/restore", map[string]any{"format": backupFormat}, 403, nil)

	// A household touching the awkward types: bytea, jsonb, numeric, dates, self-references.
	var checking, private Moneyline
	admin.do("POST", "/api/moneylines", map[string]any{"name": "Checking", "kind": "checking", "interestRate": 0.5,
		"callout": "Fee waived", "calloutUntil": "2026-09-30", "openingBalanceCents": 100000, "openingBalanceDate": "2026-06-01"}, 201, &checking)
	admin.do("POST", "/api/moneylines", map[string]any{"name": "Secret", "kind": "savings", "ownerId": me.ID, "isPrivate": true,
		"openingBalanceCents": 5000, "openingBalanceDate": "2026-06-01"}, 201, &private)
	var out, in idOnly
	admin.do("POST", "/api/transactions", map[string]any{"moneylineId": checking.ID, "postedOn": "2026-06-10", "amountCents": -2500, "payee": "To secret"}, 201, &out)
	admin.do("POST", "/api/transactions", map[string]any{"moneylineId": private.ID, "postedOn": "2026-06-10", "amountCents": 2500, "payee": "From checking"}, 201, &in)
	var bucket idOnly
	admin.do("POST", "/api/buckets", map[string]any{"moneylineId": private.ID, "name": "Gift", "targetCents": 30000}, 201, &bucket)
	admin.do("POST", "/api/buckets/"+bucket.ID+"/entries", map[string]any{"occurredOn": "2026-06-11", "amountCents": 2500, "kind": "contribution"}, 200, nil)
	db := e.api.db
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	mustExec(`UPDATE transactions SET transfer_peer_id = CASE id WHEN $1::uuid THEN $2::uuid ELSE $1::uuid END, is_transfer = true WHERE id IN ($1, $2)`, out.ID, in.ID)
	mustExec(`INSERT INTO simplefin_connections (label, access_url_enc, created_by) VALUES ('Bank', '\x00ff10'::bytea, $1)`, me.ID)
	mustExec(`INSERT INTO import_profiles (name, moneyline_id, mapping) VALUES ('Bank CSV', $1, '{"date":0,"amount":[2,3],"flip":true}')`, checking.ID)

	var first backupFile
	admin.do("GET", "/api/admin/backup", nil, 200, &first)
	if first.Format != backupFormat || first.Schema == "" || len(first.Tables) != len(backupTables) {
		t.Fatalf("backup header = %+v (%d tables)", first, len(first.Tables))
	}

	// Change things, then restore.
	admin.do("DELETE", "/api/moneylines/"+private.ID, nil, 200, nil)
	admin.do("POST", "/api/moneylines", map[string]any{"name": "Later", "kind": "cash"}, 201, nil)
	var res struct {
		Restored map[string]int `json:"restored"`
	}
	admin.do("POST", "/api/admin/restore", first, 200, &res)
	if res.Restored["moneylines"] != 2 || res.Restored["users"] != 2 {
		t.Fatalf("restored counts = %v", res.Restored)
	}

	// Everyone is signed out; logins still work (password hashes came back).
	admin.do("GET", "/api/moneylines", nil, 401, nil)
	member.do("GET", "/api/moneylines", nil, 401, nil)
	admin.do("POST", "/api/auth/login", map[string]string{"username": "alex", "password": "password1"}, 200, nil)

	var second backupFile
	admin.do("GET", "/api/admin/backup", nil, 200, &second)
	if !reflect.DeepEqual(canonical(t, first), canonical(t, second)) {
		t.Fatal("restored data differs from the backup")
	}
	member.do("POST", "/api/auth/login", map[string]string{"username": "jordan", "password": "password2"}, 200, nil)
	var list []Moneyline
	member.do("GET", "/api/moneylines?view=all", nil, 200, &list)
	if names(list) != "Checking" {
		t.Fatalf("privacy after restore: member sees %s", names(list))
	}

	// Bad files change nothing.
	admin.do("POST", "/api/admin/restore", map[string]any{"format": "something-else", "version": 1}, 400, nil)
	future := first
	future.Schema = "999_future"
	admin.do("POST", "/api/admin/restore", future, 400, nil)
	broken := first
	broken.Tables = map[string]json.RawMessage{}
	for k, v := range first.Tables {
		broken.Tables[k] = v
	}
	broken.Tables["moneylines"] = json.RawMessage(`[{"id":"not-a-uuid","name":"x","kind":"cash"}]`)
	admin.do("POST", "/api/admin/restore", broken, 400, nil)
	admin.do("GET", "/api/moneylines?view=all", nil, 200, &list) // still signed in: nothing happened
	if len(list) != 2 {
		t.Fatalf("failed restore changed data: %s", names(list))
	}

	// An older backup (before the admin flag) promotes the first member.
	old := first
	old.Schema = "003_moneyline_callout"
	old.Tables = map[string]json.RawMessage{}
	for k, v := range first.Tables {
		old.Tables[k] = v
	}
	var users []map[string]any
	_ = json.Unmarshal(first.Tables["users"], &users)
	for _, u := range users {
		delete(u, "is_admin")
	}
	old.Tables["users"], _ = json.Marshal(users)
	admin.do("POST", "/api/admin/restore", old, 200, nil)
	var admins []string
	rows, _ := db.Query(ctx, `SELECT username FROM users WHERE is_admin`)
	admins, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil || fmt.Sprint(admins) != "[alex]" {
		t.Fatalf("admins after old restore = %v %v", admins, err)
	}
}

// Every table a migration creates must be in the backup (or deliberately left out).
func TestBackupCoversAllTables(t *testing.T) {
	e := setup(t)
	rows, _ := e.api.db.Query(context.Background(), `SELECT table_name FROM information_schema.tables
		WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`)
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	listed := map[string]bool{}
	for _, t := range backupTables {
		listed[t] = true
	}
	for _, name := range tables {
		if !listed[name] && !notBackedUp[name] {
			t.Errorf("table %s is not in backupTables", name)
		}
	}
}
