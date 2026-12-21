// Package api is the JSON HTTP API. Handlers talk to Postgres directly with plain SQL.
package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/nickprivalov/cash-flow/server/internal/secret"
	"github.com/nickprivalov/cash-flow/server/internal/simplefin"
)

// Config holds runtime settings the API needs.
type Config struct {
	CookieSecure bool
	SyncInterval time.Duration
}

// Server wires handlers to the database.
type Server struct {
	db       *pgxpool.Pool
	cfg      Config
	box      *secret.Box
	sf       *simplefin.Client
	limiter  *loginLimiter
	now      func() time.Time
	syncLock chan struct{}
}

// New builds the API server.
func New(db *pgxpool.Pool, box *secret.Box, sf *simplefin.Client, cfg Config) *Server {
	return &Server{db: db, cfg: cfg, box: box, sf: sf, limiter: newLoginLimiter(), now: time.Now, syncLock: make(chan struct{}, 1)}
}

// User is the signed-in household member.
type User struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	IsAdmin     bool   `json:"isAdmin"`
}

// requireAdmin guards household-wide operations (backups) to the admin.
func requireAdmin(u *User) error {
	if u == nil || !u.IsAdmin {
		return errStatus(http.StatusForbidden, "only the household admin can do this")
	}
	return nil
}

type handlerFunc func(w http.ResponseWriter, r *http.Request, u *User) error

// httpError carries a status code to the client.
type httpError struct {
	status int
	msg    string
}

func (e *httpError) Error() string { return e.msg }

func errStatus(status int, format string, a ...any) error {
	return &httpError{status: status, msg: fmt.Sprintf(format, a...)}
}
func badRequest(format string, a ...any) error { return errStatus(http.StatusBadRequest, format, a...) }

var errNotFound = &httpError{status: http.StatusNotFound, msg: "not found"}

// Handler returns the routed API (mounted at /api/).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	pub := func(pattern string, h handlerFunc) { mux.Handle(pattern, s.wrap(h, false)) }
	auth := func(pattern string, h handlerFunc) { mux.Handle(pattern, s.wrap(h, true)) }

	pub("GET /api/health", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		return writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	s.routesAuth(pub, auth)
	s.routesMoneylines(auth)
	s.routesTransactions(auth)
	s.routesCategories(auth)
	s.routesImports(auth)
	s.routesReview(auth)
	s.routesBuckets(auth)
	s.routesReports(auth)
	s.routesInstitutions(auth)
	s.routesBackup(auth)
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		_ = writeJSON(w, http.StatusNotFound, map[string]string{"error": "no such endpoint"})
	})
	return mux
}

func (s *Server) wrap(h handlerFunc, requireAuth bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// CSRF guard: state-changing requests must be JSON (cross-site forms cannot send it without CORS).
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.ContentLength != 0 {
			ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if ct != "application/json" {
				_ = writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "expected application/json"})
				return
			}
		}
		var u *User
		if requireAuth {
			var err error
			u, err = s.currentUser(r)
			if err != nil {
				_ = writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "not signed in"})
				return
			}
		}
		limit := int64(20 << 20)
		if r.URL.Path == "/api/admin/restore" {
			limit = restoreLimit
		}
		r.Body = http.MaxBytesReader(w, r.Body, limit)
		if err := h(w, r, u); err != nil {
			s.writeErr(w, r, err)
		}
	})
}

func (s *Server) writeErr(w http.ResponseWriter, r *http.Request, err error) {
	var he *httpError
	var pe *pgconn.PgError
	switch {
	case errors.As(err, &he):
		_ = writeJSON(w, he.status, map[string]string{"error": he.msg})
	case errors.Is(err, pgx.ErrNoRows):
		_ = writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
	case errors.As(err, &pe) && pe.Code == "23505":
		_ = writeJSON(w, http.StatusConflict, map[string]string{"error": "already exists"})
	case errors.As(err, &pe) && (pe.Code == "23503" || pe.Code == "23514" || pe.Code == "22P02"):
		_ = writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid reference or value"})
	default:
		slog.Error("request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		_ = writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) error {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	return json.NewEncoder(w).Encode(v)
}

func ok(w http.ResponseWriter, v any) error { return writeJSON(w, http.StatusOK, v) }

func readJSON(r *http.Request, v any) error {
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(v); err != nil {
		return badRequest("invalid JSON body: %v", err)
	}
	return nil
}

// ---------- small parsing helpers ----------

func isUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, c := range s {
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !strings.ContainsRune("0123456789abcdefABCDEF", c) {
				return false
			}
		}
	}
	return true
}

func pathID(r *http.Request, name string) (string, error) {
	id := r.PathValue(name)
	if !isUUID(id) {
		return "", errNotFound
	}
	return id, nil
}

func validDate(s string) bool {
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

func queryInt(r *http.Request, name string, def, lo, hi int) int {
	v, err := strconv.Atoi(r.URL.Query().Get(name))
	if err != nil {
		return def
	}
	return max(lo, min(hi, v))
}

func (s *Server) today() time.Time {
	t := s.now()
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

func (s *Server) todayISO() string { return s.today().Format("2006-01-02") }

// ---------- views & visibility ----------

// view is who the numbers are for: the household, or one member.
type view struct {
	household bool
	userID    string
	all       bool // everything the signed-in user can see (used for single-item fetches)
}

func (s *Server) parseView(ctx context.Context, r *http.Request) (view, error) {
	v := r.URL.Query().Get("view")
	if v == "" || v == "household" {
		return view{household: true}, nil
	}
	if v == "all" {
		return view{all: true}, nil // everything the user can see (pickers, not totals)
	}
	if !isUUID(v) {
		return view{}, badRequest("view must be 'household' or a user id")
	}
	var exists bool
	if err := s.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM users WHERE id = $1)`, v).Scan(&exists); err != nil {
		return view{}, err
	}
	if !exists {
		return view{}, badRequest("unknown user for view")
	}
	return view{userID: v}, nil
}

// args collects positional SQL arguments.
type args []any

func (a *args) add(v any) string {
	*a = append(*a, v)
	return "$" + strconv.Itoa(len(*a))
}

// visibleSQL limits moneyline alias `m` to rows user u may see at all.
func visibleSQL(m string, u *User, a *args) string {
	return fmt.Sprintf("(%[1]s.owner_id IS NULL OR %[1]s.owner_id = %[2]s OR NOT %[1]s.is_private)", m, a.add(u.ID))
}

// scopeSQL limits moneyline alias `m` to the given view, as seen by u.
//   - household: everything visible except private moneylines (even your own)
//   - member X: X's moneylines + joint ones (private ones only when X is you)
func scopeSQL(m string, u *User, v view, a *args) string {
	vis := visibleSQL(m, u, a)
	if v.all {
		return vis
	}
	if v.household {
		return fmt.Sprintf("(%s AND NOT %s.is_private)", vis, m)
	}
	return fmt.Sprintf("(%s AND (%[2]s.owner_id = %[3]s OR %[2]s.owner_id IS NULL))", vis, m, a.add(v.userID))
}

// requireMoneyline returns an error unless u can see the moneyline.
func (s *Server) requireMoneyline(ctx context.Context, u *User, id string) error {
	a := args{id}
	var exists bool
	err := s.db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM moneylines m WHERE m.id = $1 AND `+visibleSQL("m", u, &a)+`)`, a...).Scan(&exists)
	if err != nil {
		return err
	}
	if !exists {
		return errNotFound
	}
	return nil
}

// requireTransaction returns the transaction's moneyline id if u can see it.
func (s *Server) requireTransaction(ctx context.Context, u *User, id string) (string, error) {
	a := args{id}
	var mid string
	err := s.db.QueryRow(ctx, `SELECT t.moneyline_id FROM transactions t JOIN moneylines m ON m.id = t.moneyline_id
		WHERE t.id = $1 AND `+visibleSQL("m", u, &a), a...).Scan(&mid)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNotFound
	}
	return mid, err
}

// requireBucket returns the bucket's moneyline id if u can see it.
func (s *Server) requireBucket(ctx context.Context, u *User, id string) (string, error) {
	a := args{id}
	var mid string
	err := s.db.QueryRow(ctx, `SELECT b.moneyline_id FROM buckets b JOIN moneylines m ON m.id = b.moneyline_id
		WHERE b.id = $1 AND `+visibleSQL("m", u, &a)+` AND `+bucketVisibleSQL("b", u, &a), a...).Scan(&mid)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errNotFound
	}
	return mid, err
}

// optional wraps a JSON field so PATCH can tell "absent" from "null".
type optional[T any] struct {
	Set   bool
	Value *T
}

func (o *optional[T]) UnmarshalJSON(b []byte) error {
	o.Set = true
	if string(b) == "null" {
		o.Value = nil
		return nil
	}
	var v T
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	o.Value = &v
	return nil
}

// patch builds an UPDATE ... SET list from optional fields.
type patch struct {
	sets []string
	a    args
}

func (p *patch) set(col string, v any) { p.sets = append(p.sets, col+" = "+p.a.add(v)) }

func patchField[T any](p *patch, col string, o optional[T]) {
	if o.Set {
		if o.Value == nil {
			p.set(col, nil)
		} else {
			p.set(col, *o.Value)
		}
	}
}

func (p *patch) exec(ctx context.Context, db *pgxpool.Pool, table, id string) error {
	if len(p.sets) == 0 {
		return nil
	}
	sql := fmt.Sprintf("UPDATE %s SET %s WHERE id = %s", table, strings.Join(p.sets, ", "), p.a.add(id))
	tag, err := db.Exec(ctx, sql, p.a...)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return errNotFound
	}
	return nil
}

func trimmed(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	if len(s) > maxLen {
		s = s[:maxLen]
	}
	return s
}
