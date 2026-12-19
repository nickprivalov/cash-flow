package api

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/nickprivalov/cash-flow/server/internal/finance"
	"github.com/nickprivalov/cash-flow/server/internal/simplefin"
)

// SyncResult summarizes one SimpleFin pull.
type SyncResult struct {
	ConnectionID string   `json:"connectionId"`
	Accounts     int      `json:"accounts"`
	Added        int      `json:"added"`
	Updated      int      `json:"updated"`
	Flagged      int      `json:"flagged"`
	Errors       []string `json:"errors"`
}

// SyncConnection pulls accounts + transactions for one connection and stores them.
func (s *Server) SyncConnection(ctx context.Context, connID string) (*SyncResult, error) {
	// One sync at a time keeps duplicate detection consistent.
	select {
	case s.syncLock <- struct{}{}:
		defer func() { <-s.syncLock }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	res := &SyncResult{ConnectionID: connID, Errors: []string{}}
	var enc []byte
	var lastSync *time.Time
	if err := s.db.QueryRow(ctx, `SELECT access_url_enc, last_synced_at FROM simplefin_connections WHERE id = $1`, connID).Scan(&enc, &lastSync); err != nil {
		return nil, err
	}
	fail := func(err error) (*SyncResult, error) {
		_, _ = s.db.Exec(ctx, `UPDATE simplefin_connections SET last_error = $2 WHERE id = $1`, connID, err.Error())
		return nil, err
	}
	accessURL, err := s.box.Open(enc)
	if err != nil {
		return fail(err)
	}
	// SimpleFIN limits the history window; ask for up to 90 days on first sync, then overlap a week.
	since := s.now().AddDate(0, 0, -90)
	if lastSync != nil && lastSync.AddDate(0, 0, -7).After(since) {
		since = lastSync.AddDate(0, 0, -7)
	}
	set, err := s.sf.Accounts(ctx, string(accessURL), since)
	if err != nil {
		return fail(err)
	}
	res.Errors = append(res.Errors, set.Messages()...)
	res.Accounts = len(set.Accounts)

	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		rules, err := s.loadRules(ctx, tx)
		if err != nil {
			return err
		}
		for _, acct := range set.Accounts {
			if err := s.storeAccount(ctx, tx, connID, set, acct, rules, res); err != nil {
				return fmt.Errorf("account %s: %w", acct.Name, err)
			}
		}
		lastErr := strings.Join(res.Errors, "; ")
		_, err = tx.Exec(ctx, `UPDATE simplefin_connections SET last_synced_at = now(), last_error = NULLIF($2, '') WHERE id = $1`, connID, lastErr)
		return err
	})
	if err != nil {
		return fail(err)
	}
	return res, nil
}

func (s *Server) storeAccount(ctx context.Context, tx pgx.Tx, connID string, set *simplefin.AccountSet, acct simplefin.Account, rules []finance.Rule, res *SyncResult) error {
	org := set.OrgFor(acct)
	var instID string
	if err := tx.QueryRow(ctx, `INSERT INTO institutions (name, domain, simplefin_org_id, connection_id) VALUES ($1, NULLIF($2, ''), $3, $4)
		ON CONFLICT (simplefin_org_id) DO UPDATE SET domain = COALESCE(EXCLUDED.domain, institutions.domain), connection_id = EXCLUDED.connection_id
		RETURNING id`, orDefault(org.Name, org.Domain, "Institution"), org.Domain, org.Key(), connID).Scan(&instID); err != nil {
		return err
	}
	bal, err := finance.ParseAmount(acct.Balance)
	if err != nil {
		res.Errors = append(res.Errors, fmt.Sprintf("%s: unreadable balance", acct.Name))
		return nil
	}
	var avail *int64
	if v, err := finance.ParseAmount(acct.AvailableBalance); err == nil {
		avail = &v
	}
	balDate := simplefin.Date(acct.BalanceDate)
	var moneylineID *string
	var ignored bool
	if err := tx.QueryRow(ctx, `INSERT INTO simplefin_accounts (id, connection_id, institution_id, name, currency, balance_cents, available_cents, balance_date)
		VALUES ($1, $2, $3, $4, COALESCE(NULLIF($5, ''), 'USD'), $6, $7, $8)
		ON CONFLICT (id) DO UPDATE SET connection_id = EXCLUDED.connection_id, institution_id = EXCLUDED.institution_id, name = EXCLUDED.name,
		  currency = EXCLUDED.currency, balance_cents = EXCLUDED.balance_cents, available_cents = EXCLUDED.available_cents,
		  balance_date = EXCLUDED.balance_date, updated_at = now()
		RETURNING moneyline_id, ignored`, acct.ID, connID, instID, acct.Name, acct.Currency, bal, avail, balDate).Scan(&moneylineID, &ignored); err != nil {
		return err
	}
	if moneylineID == nil || ignored {
		return nil // not linked to a moneyline yet
	}
	mid := *moneylineID
	if _, err := tx.Exec(ctx, `UPDATE moneylines SET institution_id = COALESCE(institution_id, $2) WHERE id = $1`, mid, instID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO balances (moneyline_id, as_of, balance_cents, available_cents, source) VALUES ($1, $2, $3, $4, 'simplefin')
		ON CONFLICT (moneyline_id, as_of) DO UPDATE SET balance_cents = EXCLUDED.balance_cents, available_cents = EXCLUDED.available_cents,
		  source = 'simplefin'`, mid, balDate, bal, avail); err != nil {
		return err
	}
	// Pending rows are replaced every sync: they change id/amount when they post.
	if _, err := tx.Exec(ctx, `DELETE FROM transactions WHERE moneyline_id = $1 AND source = 'simplefin' AND pending`, mid); err != nil {
		return err
	}
	for _, t := range acct.Transactions {
		amt, err := finance.ParseAmount(t.Amount)
		if err != nil {
			res.Errors = append(res.Errors, fmt.Sprintf("%s: unreadable amount on %s", acct.Name, t.ID))
			continue
		}
		posted := t.Posted
		if posted <= 0 {
			posted = t.TransactedAt
		}
		date := simplefin.Date(posted)
		ext := "sfin:" + t.ID
		payee := orDefault(t.Payee, t.Description, "")
		desc := t.Description
		if t.Memo != "" {
			desc = strings.TrimSpace(desc + " " + t.Memo)
		}
		var existing string
		err = tx.QueryRow(ctx, `SELECT id FROM transactions WHERE moneyline_id = $1 AND external_id = $2`, mid, ext).Scan(&existing)
		switch {
		case err == nil:
			// Keep the user's edits (category, notes, payee); refresh what the bank may correct.
			if _, err := tx.Exec(ctx, `UPDATE transactions SET posted_on = $2, amount_cents = $3, pending = $4 WHERE id = $1`,
				existing, date, amt, t.Pending); err != nil {
				return err
			}
			res.Updated++
			continue
		case !errors.Is(err, pgx.ErrNoRows):
			return err
		}
		var ignoredID bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM ignored_external_ids WHERE moneyline_id = $1 AND external_id = $2)`, mid, ext).Scan(&ignoredID); err != nil {
			return err
		}
		if ignoredID {
			continue
		}
		var dupOf *string
		if !t.Pending {
			dupOf, err = findDuplicate(ctx, tx, mid, finance.DupCandidate{Date: date, Amount: amt, Payee: payee}, []string{"manual", "import"})
			if err != nil {
				return err
			}
		}
		if _, err := insertTxn(ctx, tx, rules, newTxn{MoneylineID: mid, PostedOn: date, AmountCents: amt, Payee: payee, Description: desc,
			Pending: t.Pending, Source: "simplefin", ExternalID: &ext, DuplicateOf: dupOf}); err != nil {
			return err
		}
		res.Added++
		if dupOf != nil {
			res.Flagged++
		}
	}
	return nil
}

func orDefault(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// SyncDue syncs every connection not synced within the configured interval. Used by the scheduler.
func (s *Server) SyncDue(ctx context.Context) {
	rows, _ := s.db.Query(ctx, `SELECT id FROM simplefin_connections WHERE last_synced_at IS NULL OR last_synced_at < now() - $1::interval`,
		fmt.Sprintf("%d seconds", int(s.cfg.SyncInterval.Seconds())))
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		slog.Error("list due connections", "err", err)
		return
	}
	for _, id := range ids {
		if res, err := s.SyncConnection(ctx, id); err != nil {
			slog.Warn("simplefin sync failed", "connection", id, "err", err)
		} else {
			slog.Info("simplefin sync", "connection", id, "added", res.Added, "flagged", res.Flagged)
		}
	}
}

func (s *Server) routesInstitutions(auth func(string, handlerFunc)) {
	auth("GET /api/institutions", func(w http.ResponseWriter, r *http.Request, u *User) error {
		a := args{}
		type inst struct {
			ID             string  `json:"id"`
			Name           string  `json:"name"`
			Domain         *string `json:"domain"`
			ConnectionID   *string `json:"connectionId"`
			MoneylineCount int     `json:"moneylineCount"`
		}
		rows, _ := s.db.Query(r.Context(), `SELECT i.id, i.name, i.domain, i.connection_id,
			(SELECT count(*) FROM moneylines m WHERE m.institution_id = i.id AND `+visibleSQL("m", u, &a)+`)::int
			FROM institutions i ORDER BY i.name`, a...)
		list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[inst])
		if err != nil {
			return err
		}
		return ok(w, list)
	})

	auth("POST /api/institutions", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		var b struct {
			Name   string  `json:"name"`
			Domain *string `json:"domain"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if trimmed(b.Name, 120) == "" {
			return badRequest("name is required")
		}
		var id string
		if err := s.db.QueryRow(r.Context(), `INSERT INTO institutions (name, domain) VALUES ($1, $2) RETURNING id`, trimmed(b.Name, 120), b.Domain).Scan(&id); err != nil {
			return err
		}
		return writeJSON(w, http.StatusCreated, map[string]string{"id": id})
	})

	auth("PATCH /api/institutions/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var b struct {
			Name   optional[string] `json:"name"`
			Domain optional[string] `json:"domain"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		var p patch
		if b.Name.Set {
			if b.Name.Value == nil || trimmed(*b.Name.Value, 120) == "" {
				return badRequest("name is required")
			}
			p.set("name", trimmed(*b.Name.Value, 120))
		}
		patchField(&p, "domain", b.Domain)
		if err := p.exec(r.Context(), s.db, "institutions", id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("DELETE /api/institutions/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM institutions WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	// ---------- SimpleFIN ----------

	auth("GET /api/simplefin/connections", func(w http.ResponseWriter, r *http.Request, u *User) error {
		type account struct {
			ID              string  `json:"id"`
			Name            string  `json:"name"`
			InstitutionName *string `json:"institutionName"`
			Currency        string  `json:"currency"`
			BalanceCents    int64   `json:"balanceCents"`
			BalanceDate     *string `json:"balanceDate"`
			MoneylineID     *string `json:"moneylineId"`
			MoneylineName   *string `json:"moneylineName"`
			Ignored         bool    `json:"ignored"`
		}
		type conn struct {
			ID           string     `json:"id"`
			Label        string     `json:"label"`
			LastSyncedAt *time.Time `json:"lastSyncedAt"`
			LastError    *string    `json:"lastError"`
			CreatedBy    *string    `json:"createdBy"`
			CreatedAt    time.Time  `json:"createdAt"`
			Accounts     []account  `json:"accounts"`
		}
		rows, _ := s.db.Query(r.Context(), `SELECT c.id, c.label, c.last_synced_at, c.last_error, u.display_name, c.created_at
			FROM simplefin_connections c LEFT JOIN users u ON u.id = c.created_by ORDER BY c.created_at`)
		conns, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (conn, error) {
			var c conn
			err := row.Scan(&c.ID, &c.Label, &c.LastSyncedAt, &c.LastError, &c.CreatedBy, &c.CreatedAt)
			c.Accounts = []account{}
			return c, err
		})
		if err != nil {
			return err
		}
		idx := map[string]int{}
		for i, c := range conns {
			idx[c.ID] = i
		}
		// A linked account whose moneyline is someone else's private one shows as linked, without its name.
		a := args{}
		arows, _ := s.db.Query(r.Context(), `SELECT sa.connection_id, sa.id, sa.name, i.name, sa.currency, sa.balance_cents, sa.balance_date::text,
			sa.moneyline_id, CASE WHEN m.id IS NOT NULL AND `+visibleSQL("m", u, &a)+` THEN m.name END, sa.ignored
			FROM simplefin_accounts sa LEFT JOIN institutions i ON i.id = sa.institution_id LEFT JOIN moneylines m ON m.id = sa.moneyline_id
			ORDER BY i.name, sa.name`, a...)
		var cid string
		var ac account
		if _, err := pgx.ForEachRow(arows, []any{&cid, &ac.ID, &ac.Name, &ac.InstitutionName, &ac.Currency, &ac.BalanceCents, &ac.BalanceDate,
			&ac.MoneylineID, &ac.MoneylineName, &ac.Ignored}, func() error {
			if i, found := idx[cid]; found {
				conns[i].Accounts = append(conns[i].Accounts, ac)
			}
			return nil
		}); err != nil {
			return err
		}
		return ok(w, conns)
	})

	auth("POST /api/simplefin/connections", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var b struct {
			SetupToken string `json:"setupToken"`
			Label      string `json:"label"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if strings.TrimSpace(b.SetupToken) == "" {
			return badRequest("paste the setup token from SimpleFIN Bridge")
		}
		ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
		defer cancel()
		access, err := s.sf.Claim(ctx, b.SetupToken)
		if err != nil {
			return badRequest("%v", err)
		}
		enc, err := s.box.Seal([]byte(access))
		if err != nil {
			return err
		}
		label := trimmed(b.Label, 80)
		if label == "" {
			label = "SimpleFIN"
		}
		var id string
		if err := s.db.QueryRow(r.Context(), `INSERT INTO simplefin_connections (label, access_url_enc, created_by) VALUES ($1, $2, $3) RETURNING id`,
			label, enc, u.ID).Scan(&id); err != nil {
			return err
		}
		res, syncErr := s.SyncConnection(ctx, id)
		out := map[string]any{"id": id, "sync": res}
		if syncErr != nil {
			out["syncError"] = syncErr.Error()
		}
		return writeJSON(w, http.StatusCreated, out)
	})

	auth("PATCH /api/simplefin/connections/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var b struct {
			Label string `json:"label"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if trimmed(b.Label, 80) == "" {
			return badRequest("label is required")
		}
		tag, err := s.db.Exec(r.Context(), `UPDATE simplefin_connections SET label = $2 WHERE id = $1`, id, trimmed(b.Label, 80))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errNotFound
		}
		return ok(w, map[string]bool{"ok": true})
	})

	// Removing a connection keeps moneylines and history; they just stop syncing.
	auth("DELETE /api/simplefin/connections/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM simplefin_connections WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("POST /api/simplefin/connections/{id}/sync", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		res, err := s.SyncConnection(r.Context(), id)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return errNotFound
			}
			return errStatus(http.StatusBadGateway, "%v", err)
		}
		return ok(w, res)
	})

	auth("POST /api/simplefin/sync", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		rows, _ := s.db.Query(r.Context(), `SELECT id FROM simplefin_connections ORDER BY created_at`)
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		results := []any{}
		for _, id := range ids {
			if res, err := s.SyncConnection(r.Context(), id); err != nil {
				results = append(results, map[string]string{"connectionId": id, "error": err.Error()})
			} else {
				results = append(results, res)
			}
		}
		return ok(w, results)
	})

	// Link a SimpleFIN account to an existing moneyline, create a new one, unlink, or ignore it.
	auth("PATCH /api/simplefin/accounts/{id}", func(w http.ResponseWriter, r *http.Request, u *User) error {
		sid := r.PathValue("id")
		var b struct {
			MoneylineID optional[string] `json:"moneylineId"`
			Ignored     optional[bool]   `json:"ignored"`
			Create      *struct {
				Name      string  `json:"name"`
				Kind      string  `json:"kind"`
				OwnerID   *string `json:"ownerId"`
				IsPrivate bool    `json:"isPrivate"`
			} `json:"create"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		var connID, instID, name string
		var currentML *string
		var instPtr *string
		if err := s.db.QueryRow(r.Context(), `SELECT connection_id, institution_id, name, moneyline_id FROM simplefin_accounts WHERE id = $1`, sid).
			Scan(&connID, &instPtr, &name, &currentML); err != nil {
			return err
		}
		if instPtr != nil {
			instID = *instPtr
		}
		if currentML != nil {
			// Changing someone's private link requires being able to see it.
			if err := s.requireMoneyline(r.Context(), u, *currentML); err != nil {
				return errStatus(http.StatusForbidden, "this account is linked to a private moneyline")
			}
		}
		target := currentML
		switch {
		case b.Create != nil:
			if !finance.ValidKind(b.Create.Kind) {
				return badRequest("unknown kind")
			}
			if err := checkPrivacy(u, b.Create.OwnerID, b.Create.IsPrivate); err != nil {
				return err
			}
			mlName := orDefault(b.Create.Name, name)
			var id string
			if err := s.db.QueryRow(r.Context(), `INSERT INTO moneylines (name, kind, owner_id, is_private, institution_id, created_by)
				VALUES ($1, $2, $3, $4, NULLIF($5, '')::uuid, $6) RETURNING id`, mlName, b.Create.Kind, b.Create.OwnerID, b.Create.IsPrivate, instID, u.ID).Scan(&id); err != nil {
				return err
			}
			target = &id
		case b.MoneylineID.Set:
			target = b.MoneylineID.Value
			if target != nil {
				if !isUUID(*target) {
					return badRequest("bad moneylineId")
				}
				if err := s.requireMoneyline(r.Context(), u, *target); err != nil {
					return err
				}
			}
		}
		ignored := false
		if b.Ignored.Set && b.Ignored.Value != nil {
			ignored = *b.Ignored.Value
		}
		if ignored {
			target = nil
		}
		if _, err := s.db.Exec(r.Context(), `UPDATE simplefin_accounts SET moneyline_id = $2, ignored = $3 WHERE id = $1`, sid, target, ignored); err != nil {
			return err
		}
		out := map[string]any{"moneylineId": target}
		if target != nil && (currentML == nil || *currentML != *target) {
			// Pull history for the newly linked account right away.
			if res, err := s.SyncConnection(r.Context(), connID); err != nil {
				out["syncError"] = err.Error()
			} else {
				out["sync"] = res
			}
		}
		return ok(w, out)
	})
}
