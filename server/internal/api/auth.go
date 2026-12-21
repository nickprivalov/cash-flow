package api

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/bcrypt"
)

const (
	sessionCookie = "cf_session"
	sessionTTL    = 30 * 24 * time.Hour
)

func hashToken(tok string) []byte {
	h := sha256.Sum256([]byte(tok))
	return h[:]
}

func (s *Server) currentUser(r *http.Request) (*User, error) {
	c, err := r.Cookie(sessionCookie)
	if err != nil || c.Value == "" {
		return nil, errors.New("no session")
	}
	var u User
	err = s.db.QueryRow(r.Context(), `SELECT u.id, u.username, u.display_name, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
		WHERE s.token_hash = $1 AND s.expires_at > $2`, hashToken(c.Value), s.now()).Scan(&u.ID, &u.Username, &u.DisplayName, &u.IsAdmin)
	if err != nil {
		return nil, err
	}
	return &u, nil
}

func (s *Server) startSession(w http.ResponseWriter, r *http.Request, userID string) error {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return err
	}
	tok := base64.RawURLEncoding.EncodeToString(buf)
	exp := s.now().Add(sessionTTL)
	if _, err := s.db.Exec(r.Context(), `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`,
		hashToken(tok), userID, exp); err != nil {
		return err
	}
	_, _ = s.db.Exec(r.Context(), `DELETE FROM sessions WHERE expires_at < $1`, s.now())
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: tok, Path: "/", MaxAge: int(sessionTTL.Seconds()), HttpOnly: true,
		Secure: s.cfg.CookieSecure, SameSite: http.SameSiteStrictMode})
	return nil
}

// loginLimiter slows password guessing: 10 failures per IP per 15 minutes.
type loginLimiter struct {
	mu       sync.Mutex
	failures map[string][]time.Time
}

func newLoginLimiter() *loginLimiter { return &loginLimiter{failures: map[string][]time.Time{}} }

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func (l *loginLimiter) blocked(ip string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	recent := l.failures[ip][:0]
	for _, t := range l.failures[ip] {
		if now.Sub(t) < 15*time.Minute {
			recent = append(recent, t)
		}
	}
	l.failures[ip] = recent
	return len(recent) >= 10
}

func (l *loginLimiter) fail(ip string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.failures[ip] = append(l.failures[ip], now)
}

type credentials struct {
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Password    string `json:"password"`
}

func (c *credentials) validate(needName bool) error {
	c.Username = strings.ToLower(trimmed(c.Username, 64))
	c.DisplayName = trimmed(c.DisplayName, 64)
	if c.Username == "" || strings.ContainsAny(c.Username, " \t") {
		return badRequest("username is required and cannot contain spaces")
	}
	if needName && c.DisplayName == "" {
		c.DisplayName = c.Username
	}
	if len(c.Password) < 8 {
		return badRequest("password must be at least 8 characters")
	}
	return nil
}

func (s *Server) createUser(r *http.Request, c credentials) (*User, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(c.Password), bcrypt.DefaultCost)
	if err != nil {
		return nil, err
	}
	u := User{Username: c.Username, DisplayName: c.DisplayName}
	err = s.db.QueryRow(r.Context(), `INSERT INTO users (username, display_name, password_hash) VALUES ($1, $2, $3) RETURNING id`,
		c.Username, c.DisplayName, string(hash)).Scan(&u.ID)
	return &u, err
}

func (s *Server) routesAuth(pub, auth func(string, handlerFunc)) {
	// State tells the login page whether to show first-run setup.
	pub("GET /api/auth/state", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		var n int
		if err := s.db.QueryRow(r.Context(), `SELECT count(*) FROM users`).Scan(&n); err != nil {
			return err
		}
		u, _ := s.currentUser(r)
		return ok(w, map[string]any{"needsSetup": n == 0, "user": u})
	})

	// First-run: create the first household member. Refused once anyone exists.
	pub("POST /api/auth/setup", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		var c credentials
		if err := readJSON(r, &c); err != nil {
			return err
		}
		if err := c.validate(true); err != nil {
			return err
		}
		var u *User
		err := pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
			if _, err := tx.Exec(r.Context(), `LOCK TABLE users IN EXCLUSIVE MODE`); err != nil {
				return err
			}
			var n int
			if err := tx.QueryRow(r.Context(), `SELECT count(*) FROM users`).Scan(&n); err != nil {
				return err
			}
			if n > 0 {
				return errStatus(http.StatusConflict, "setup is already done")
			}
			hash, err := bcrypt.GenerateFromPassword([]byte(c.Password), bcrypt.DefaultCost)
			if err != nil {
				return err
			}
			u = &User{Username: c.Username, DisplayName: c.DisplayName, IsAdmin: true}
			return tx.QueryRow(r.Context(), `INSERT INTO users (username, display_name, password_hash, is_admin) VALUES ($1, $2, $3, true) RETURNING id`,
				c.Username, c.DisplayName, string(hash)).Scan(&u.ID)
		})
		if err != nil {
			return err
		}
		if err := s.startSession(w, r, u.ID); err != nil {
			return err
		}
		return ok(w, u)
	})

	pub("POST /api/auth/login", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		ip := clientIP(r)
		if s.limiter.blocked(ip, s.now()) {
			return errStatus(http.StatusTooManyRequests, "too many failed attempts, try again later")
		}
		var c credentials
		if err := readJSON(r, &c); err != nil {
			return err
		}
		var u User
		var hash string
		err := s.db.QueryRow(r.Context(), `SELECT id, username, display_name, is_admin, password_hash FROM users WHERE username = $1`,
			strings.ToLower(strings.TrimSpace(c.Username))).Scan(&u.ID, &u.Username, &u.DisplayName, &u.IsAdmin, &hash)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err != nil || bcrypt.CompareHashAndPassword([]byte(hash), []byte(c.Password)) != nil {
			s.limiter.fail(ip, s.now())
			return errStatus(http.StatusUnauthorized, "wrong username or password")
		}
		if err := s.startSession(w, r, u.ID); err != nil {
			return err
		}
		return ok(w, u)
	})

	pub("POST /api/auth/logout", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		if c, err := r.Cookie(sessionCookie); err == nil {
			_, _ = s.db.Exec(r.Context(), `DELETE FROM sessions WHERE token_hash = $1`, hashToken(c.Value))
		}
		http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true,
			Secure: s.cfg.CookieSecure, SameSite: http.SameSiteStrictMode})
		return ok(w, map[string]bool{"ok": true})
	})

	auth("GET /api/users", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		rows, _ := s.db.Query(r.Context(), `SELECT id, username, display_name, is_admin FROM users ORDER BY created_at`)
		users, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (User, error) {
			var u User
			err := row.Scan(&u.ID, &u.Username, &u.DisplayName, &u.IsAdmin)
			return u, err
		})
		if err != nil {
			return err
		}
		return ok(w, users)
	})

	// Any member can add another (it's a household app, not a SaaS).
	auth("POST /api/users", func(w http.ResponseWriter, r *http.Request, _ *User) error {
		var c credentials
		if err := readJSON(r, &c); err != nil {
			return err
		}
		if err := c.validate(true); err != nil {
			return err
		}
		u, err := s.createUser(r, c)
		if err != nil {
			return err
		}
		return writeJSON(w, http.StatusCreated, u)
	})

	auth("PATCH /api/users/me", func(w http.ResponseWriter, r *http.Request, u *User) error {
		var body struct {
			DisplayName     *string `json:"displayName"`
			CurrentPassword string  `json:"currentPassword"`
			NewPassword     string  `json:"newPassword"`
		}
		if err := readJSON(r, &body); err != nil {
			return err
		}
		if body.DisplayName != nil {
			name := trimmed(*body.DisplayName, 64)
			if name == "" {
				return badRequest("display name cannot be empty")
			}
			if _, err := s.db.Exec(r.Context(), `UPDATE users SET display_name = $1 WHERE id = $2`, name, u.ID); err != nil {
				return err
			}
			u.DisplayName = name
		}
		if body.NewPassword != "" {
			if len(body.NewPassword) < 8 {
				return badRequest("password must be at least 8 characters")
			}
			var hash string
			if err := s.db.QueryRow(r.Context(), `SELECT password_hash FROM users WHERE id = $1`, u.ID).Scan(&hash); err != nil {
				return err
			}
			if bcrypt.CompareHashAndPassword([]byte(hash), []byte(body.CurrentPassword)) != nil {
				return badRequest("current password is wrong")
			}
			nh, err := bcrypt.GenerateFromPassword([]byte(body.NewPassword), bcrypt.DefaultCost)
			if err != nil {
				return err
			}
			if _, err := s.db.Exec(r.Context(), `UPDATE users SET password_hash = $1 WHERE id = $2`, string(nh), u.ID); err != nil {
				return err
			}
		}
		return ok(w, u)
	})
}
