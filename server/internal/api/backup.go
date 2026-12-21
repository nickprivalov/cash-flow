package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	backupFormat  = "cash-flow-backup"
	backupVersion = 1
	// restoreLimit caps the restore upload (normal requests: 20 MiB).
	restoreLimit = 256 << 20
)

// backupTables lists every data table in an order that satisfies foreign keys on insert.
// Sessions are left out on purpose: a restore signs everyone out.
// A test fails if a migration adds a table that is missing here.
var backupTables = []string{
	"users", "simplefin_connections", "institutions", "moneylines", "balances", "categories",
	"import_batches", "import_profiles", "transactions", "transaction_splits", "transfer_dismissals",
	"rules", "simplefin_accounts", "buckets", "bucket_entries", "ignored_external_ids",
}

// notBackedUp are tables that exist but are intentionally not part of a backup.
var notBackedUp = map[string]bool{"sessions": true, "schema_migrations": true}

type backupFile struct {
	Format    string                     `json:"format"`
	Version   int                        `json:"version"`
	Schema    string                     `json:"schema"` // last applied migration, e.g. "004_user_admin"
	CreatedAt time.Time                  `json:"createdAt"`
	Tables    map[string]json.RawMessage `json:"tables"`
}

// migrationNumber turns "004_user_admin" into 4.
func migrationNumber(v string) (int, error) {
	n, _, _ := strings.Cut(v, "_")
	return strconv.Atoi(n)
}

func (s *Server) schemaVersion(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (string, error) {
	var v string
	err := q.QueryRow(ctx, `SELECT max(version) FROM schema_migrations`).Scan(&v)
	return v, err
}

func (s *Server) routesBackup(auth func(string, handlerFunc)) {
	// Full backup as one JSON document. Contains every member's data, private lines included.
	auth("GET /api/admin/backup", func(w http.ResponseWriter, r *http.Request, u *User) error {
		if err := requireAdmin(u); err != nil {
			return err
		}
		ctx := r.Context()
		out := backupFile{Format: backupFormat, Version: backupVersion, CreatedAt: s.now().UTC(), Tables: map[string]json.RawMessage{}}
		// One repeatable-read snapshot so the tables agree with each other.
		err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
			var err error
			if out.Schema, err = s.schemaVersion(ctx, tx); err != nil {
				return err
			}
			for _, t := range backupTables {
				var rows []byte
				q := fmt.Sprintf(`SELECT coalesce(json_agg(t), '[]'::json) FROM %s t`, pgx.Identifier{t}.Sanitize())
				if err := tx.QueryRow(ctx, q).Scan(&rows); err != nil {
					return fmt.Errorf("backup %s: %w", t, err)
				}
				out.Tables[t] = rows
			}
			return nil
		})
		if err != nil {
			return err
		}
		name := "cash-flow-backup-" + s.todayISO() + ".json"
		w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
		w.Header().Set("Cache-Control", "no-store")
		return ok(w, out)
	})

	// Replace everything with a backup. All-or-nothing; signs everyone out.
	auth("POST /api/admin/restore", func(w http.ResponseWriter, r *http.Request, u *User) error {
		if err := requireAdmin(u); err != nil {
			return err
		}
		var b backupFile
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if b.Format != backupFormat {
			return badRequest("this is not a Cash Flow backup file")
		}
		if b.Version != backupVersion {
			return badRequest("unsupported backup version %d", b.Version)
		}
		known := map[string]bool{}
		for _, t := range backupTables {
			known[t] = true
		}
		for t := range b.Tables {
			if !known[t] {
				return badRequest("backup has an unknown table %q", t)
			}
		}
		ctx := r.Context()
		counts := map[string]int{}
		err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			cur, err := s.schemaVersion(ctx, tx)
			if err != nil {
				return err
			}
			bn, err1 := migrationNumber(b.Schema)
			cn, err2 := migrationNumber(cur)
			if err1 != nil || err2 != nil {
				return badRequest("backup has an unknown schema version %q", b.Schema)
			}
			if bn > cn {
				return badRequest("this backup is from a newer version of Cash Flow (%s); update the app first", b.Schema)
			}
			var users []json.RawMessage
			if err := json.Unmarshal(b.Tables["users"], &users); err != nil || len(users) == 0 {
				return badRequest("backup has no members")
			}

			all := append([]string{"sessions"}, backupTables...)
			for i, t := range all {
				all[i] = pgx.Identifier{t}.Sanitize()
			}
			if _, err := tx.Exec(ctx, `TRUNCATE `+strings.Join(all, ", ")+` CASCADE`); err != nil {
				return err
			}
			for _, t := range backupTables {
				n, err := restoreTable(ctx, tx, t, b.Tables[t])
				if err != nil {
					return err
				}
				counts[t] = n
			}
			// Backups from before the admin flag: promote the first member, like migration 004.
			_, err = tx.Exec(ctx, `UPDATE users SET is_admin = true
				WHERE NOT EXISTS (SELECT 1 FROM users WHERE is_admin)
				AND id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1)`)
			return err
		})
		if err != nil {
			return err
		}
		http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
			Secure: s.cfg.CookieSecure, SameSite: http.SameSiteStrictMode})
		return ok(w, map[string]any{"restored": counts, "schema": b.Schema})
	})
}

// restoreTable inserts a JSON array of rows. Only columns present in the backup are written,
// so columns added by later migrations take their defaults.
func restoreTable(ctx context.Context, tx pgx.Tx, table string, data json.RawMessage) (int, error) {
	if len(data) == 0 || string(data) == "null" {
		return 0, nil
	}
	var rows []map[string]json.RawMessage
	if err := json.Unmarshal(data, &rows); err != nil {
		return 0, badRequest("backup table %s is not a list of rows", table)
	}
	if len(rows) == 0 {
		return 0, nil
	}
	present := map[string]bool{}
	for _, row := range rows {
		for k := range row {
			present[k] = true
		}
	}
	colRows, _ := tx.Query(ctx, `SELECT column_name FROM information_schema.columns
		WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`, table)
	cols, err := pgx.CollectRows(colRows, pgx.RowTo[string])
	if err != nil {
		return 0, err
	}
	var use []string
	for _, c := range cols {
		if present[c] {
			use = append(use, pgx.Identifier{c}.Sanitize())
			delete(present, c)
		}
	}
	for c := range present {
		return 0, badRequest("backup table %s has an unknown column %q", table, c)
	}
	list := strings.Join(use, ", ")
	t := pgx.Identifier{table}.Sanitize()
	// Foreign keys (including self-references) are checked at the end of the statement.
	tag, err := tx.Exec(ctx, fmt.Sprintf(`INSERT INTO %s (%s) SELECT %s FROM json_populate_recordset(NULL::%s, $1::json)`,
		t, list, list, t), string(data))
	if err != nil {
		return 0, badRequest("could not restore %s: %v", table, err)
	}
	return int(tag.RowsAffected()), nil
}
