package api

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/nickprivalov/cash-flow/server/internal/finance"
)

// Category groups spending or income. Two levels: parent and child.
type Category struct {
	ID                 string  `json:"id"`
	Name               string  `json:"name"`
	ParentID           *string `json:"parentId"`
	Kind               string  `json:"kind"`
	Color              *string `json:"color"`
	Icon               *string `json:"icon"`
	MonthlyTargetCents *int64  `json:"monthlyTargetCents"`
	Archived           bool    `json:"archived"`
	SortOrder          int     `json:"sortOrder"`
}

func (s *Server) listCategories(ctx context.Context) ([]Category, error) {
	rows, _ := s.db.Query(ctx, `SELECT c.id, c.name, c.parent_id, c.kind, COALESCE(c.color, p.color), COALESCE(c.icon, p.icon),
		c.monthly_target_cents, c.archived, c.sort_order
		FROM categories c LEFT JOIN categories p ON p.id = c.parent_id
		ORDER BY COALESCE(p.sort_order, c.sort_order), COALESCE(p.name, c.name), c.parent_id NULLS FIRST, c.sort_order, c.name`)
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Category])
}

func (s *Server) routesCategories(auth func(string, handlerFunc)) {
	auth("GET /api/categories", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		list, err := s.listCategories(r.Context())
		if err != nil {
			return err
		}
		return ok(w, list)
	})

	auth("POST /api/categories", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		var b struct {
			Name               string  `json:"name"`
			ParentID           *string `json:"parentId"`
			Kind               string  `json:"kind"`
			Color              *string `json:"color"`
			Icon               *string `json:"icon"`
			MonthlyTargetCents *int64  `json:"monthlyTargetCents"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		b.Name = trimmed(b.Name, 80)
		if b.Name == "" {
			return badRequest("name is required")
		}
		if b.ParentID != nil {
			var parentOfParent *string
			if err := s.db.QueryRow(r.Context(), `SELECT parent_id, kind FROM categories WHERE id = $1`, *b.ParentID).Scan(&parentOfParent, &b.Kind); err != nil {
				return badRequest("unknown parent")
			}
			if parentOfParent != nil {
				return badRequest("categories can only be two levels deep")
			}
		}
		if b.Kind != "expense" && b.Kind != "income" {
			return badRequest("kind must be expense or income")
		}
		var id string
		if err := s.db.QueryRow(r.Context(), `INSERT INTO categories (name, parent_id, kind, color, icon, monthly_target_cents,
			sort_order) VALUES ($1, $2, $3, $4, $5, $6, (SELECT COALESCE(max(sort_order) + 1, 0) FROM categories WHERE parent_id IS NOT DISTINCT FROM $2))
			RETURNING id`, b.Name, b.ParentID, b.Kind, b.Color, b.Icon, b.MonthlyTargetCents).Scan(&id); err != nil {
			return err
		}
		return writeJSON(w, http.StatusCreated, map[string]string{"id": id})
	})

	auth("PATCH /api/categories/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var b struct {
			Name               optional[string] `json:"name"`
			Color              optional[string] `json:"color"`
			Icon               optional[string] `json:"icon"`
			MonthlyTargetCents optional[int64]  `json:"monthlyTargetCents"`
			Archived           optional[bool]   `json:"archived"`
			SortOrder          optional[int]    `json:"sortOrder"`
			ParentID           optional[string] `json:"parentId"`
		}
		if err := readJSON(r, &b); err != nil {
			return err
		}
		var p patch
		if b.Name.Set {
			if b.Name.Value == nil || trimmed(*b.Name.Value, 80) == "" {
				return badRequest("name is required")
			}
			p.set("name", trimmed(*b.Name.Value, 80))
		}
		patchField(&p, "color", b.Color)
		patchField(&p, "icon", b.Icon)
		patchField(&p, "monthly_target_cents", b.MonthlyTargetCents)
		if b.Archived.Set && b.Archived.Value != nil {
			p.set("archived", *b.Archived.Value)
		}
		if b.SortOrder.Set && b.SortOrder.Value != nil {
			p.set("sort_order", *b.SortOrder.Value)
		}
		if b.ParentID.Set {
			if b.ParentID.Value != nil {
				var hasChildren bool
				var parentOfParent *string
				if err := s.db.QueryRow(r.Context(), `SELECT parent_id FROM categories WHERE id = $1`, *b.ParentID.Value).Scan(&parentOfParent); err != nil {
					return badRequest("unknown parent")
				}
				_ = s.db.QueryRow(r.Context(), `SELECT EXISTS (SELECT 1 FROM categories WHERE parent_id = $1)`, id).Scan(&hasChildren)
				if parentOfParent != nil || hasChildren || *b.ParentID.Value == id {
					return badRequest("categories can only be two levels deep")
				}
			}
			patchField(&p, "parent_id", b.ParentID)
		}
		if err := p.exec(r.Context(), s.db, "categories", id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("DELETE /api/categories/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		tag, err := s.db.Exec(r.Context(), `DELETE FROM categories WHERE id = $1`, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errNotFound
		}
		return ok(w, map[string]bool{"ok": true})
	})

	// ---------- rules ----------

	auth("GET /api/rules", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		list, err := s.loadRules(r.Context(), s.db)
		if err != nil {
			return err
		}
		return ok(w, list)
	})

	type ruleBody struct {
		Field        string  `json:"field"`
		MatchType    string  `json:"matchType"`
		Pattern      string  `json:"pattern"`
		CategoryID   *string `json:"categoryId"`
		MarkTransfer bool    `json:"markTransfer"`
		Priority     int     `json:"priority"`
	}
	validate := func(b *ruleBody) error {
		if b.Field == "" {
			b.Field = "any"
		}
		if b.MatchType == "" {
			b.MatchType = "contains"
		}
		if b.Field != "payee" && b.Field != "description" && b.Field != "any" {
			return badRequest("field must be payee, description or any")
		}
		if b.MatchType != "contains" && b.MatchType != "equals" && b.MatchType != "regex" {
			return badRequest("matchType must be contains, equals or regex")
		}
		if !finance.ValidPattern(b.MatchType, b.Pattern) {
			return badRequest("pattern is empty or not a valid regular expression")
		}
		if b.MarkTransfer {
			b.CategoryID = nil
		} else if b.CategoryID == nil {
			return badRequest("choose a category or mark as transfer")
		}
		return nil
	}

	auth("POST /api/rules", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		var b ruleBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if err := validate(&b); err != nil {
			return err
		}
		var id string
		if err := s.db.QueryRow(r.Context(), `INSERT INTO rules (field, match_type, pattern, category_id, mark_transfer, priority)
			VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, b.Field, b.MatchType, b.Pattern, b.CategoryID, b.MarkTransfer, b.Priority).Scan(&id); err != nil {
			return err
		}
		return writeJSON(w, http.StatusCreated, map[string]string{"id": id})
	})

	auth("PUT /api/rules/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		var b ruleBody
		if err := readJSON(r, &b); err != nil {
			return err
		}
		if err := validate(&b); err != nil {
			return err
		}
		tag, err := s.db.Exec(r.Context(), `UPDATE rules SET field = $2, match_type = $3, pattern = $4, category_id = $5,
			mark_transfer = $6, priority = $7 WHERE id = $1`, id, b.Field, b.MatchType, b.Pattern, b.CategoryID, b.MarkTransfer, b.Priority)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return errNotFound
		}
		return ok(w, map[string]bool{"ok": true})
	})

	auth("DELETE /api/rules/{id}", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		id, err := pathID(r, "id")
		if err != nil {
			return err
		}
		if _, err := s.db.Exec(r.Context(), `DELETE FROM rules WHERE id = $1`, id); err != nil {
			return err
		}
		return ok(w, map[string]bool{"ok": true})
	})

	// Apply rules to uncategorized, non-transfer transactions the user can see.
	auth("POST /api/rules/apply", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var updated int
		err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			rules, err := s.loadRules(r.Context(), tx)
			if err != nil {
				return err
			}
			a := args{}
			rows, _ := tx.Query(r.Context(), `SELECT t.id, t.payee, t.description FROM transactions t JOIN moneylines m ON m.id = t.moneyline_id
				WHERE t.category_id IS NULL AND NOT t.is_transfer AND `+visibleSQL("m", u, &a)+`
				AND NOT EXISTS (SELECT 1 FROM transaction_splits s WHERE s.transaction_id = t.id)`, a...)
			type row struct{ ID, Payee, Description string }
			list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
			if err != nil {
				return err
			}
			for _, t := range list {
				rule := finance.FirstMatch(rules, t.Payee, t.Description)
				if rule == nil {
					continue
				}
				if _, err := tx.Exec(r.Context(), `UPDATE transactions SET category_id = $2, is_transfer = $3 WHERE id = $1`,
					t.ID, rule.CategoryID, rule.MarkTransfer); err != nil {
					return err
				}
				updated++
			}
			return nil
		})
		if err != nil {
			return err
		}
		return ok(w, map[string]int{"updated": updated})
	})
}
