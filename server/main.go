// Cash Flow server: JSON API + the built Angular app, in one binary.
package main

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // zone data inside the binary: works on minimal images

	"github.com/nickprivalov/cash-flow/server/internal/api"
	"github.com/nickprivalov/cash-flow/server/internal/secret"
	"github.com/nickprivalov/cash-flow/server/internal/simplefin"
	"github.com/nickprivalov/cash-flow/server/internal/store"
	"github.com/nickprivalov/cash-flow/server/web"
)

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func main() {
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stdout, nil)))
	if err := run(); err != nil {
		slog.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	box, err := secret.New(os.Getenv("APP_SECRET"))
	if err != nil {
		return err
	}
	syncEvery, err := time.ParseDuration(env("SYNC_INTERVAL", "24h"))
	if err != nil || syncEvery < time.Hour {
		return errors.New("SYNC_INTERVAL must be a duration of at least 1h (e.g. 24h)")
	}
	db, err := store.Open(ctx, env("DATABASE_URL", "postgres://cashflow:cashflow@localhost:5432/cashflow"))
	if err != nil {
		return err
	}
	defer db.Close()

	srv := api.New(db, box, simplefin.New(), api.Config{
		CookieSecure: env("COOKIE_SECURE", "false") == "true",
		SyncInterval: syncEvery,
	})

	mux := http.NewServeMux()
	mux.Handle("/api/", srv.Handler())
	mux.Handle("/", spa(webFS()))

	addr := env("LISTEN_ADDR", "127.0.0.1:8080")
	httpSrv := &http.Server{Addr: addr, Handler: securityHeaders(mux), ReadHeaderTimeout: 10 * time.Second}

	go scheduler(ctx, srv)
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutdown)
	}()
	slog.Info("listening", "addr", addr)
	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// scheduler runs hourly: SimpleFIN syncs that are due, and bucket auto-contributions.
func scheduler(ctx context.Context, srv *api.Server) {
	tick := func() {
		if n, err := srv.RunAutoContributions(ctx); err != nil {
			slog.Warn("auto contributions", "err", err)
		} else if n > 0 {
			slog.Info("auto contributions added", "count", n)
		}
		srv.SyncDue(ctx)
	}
	tick()
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			tick()
		}
	}
}

func webFS() fs.FS {
	if dir := os.Getenv("WEB_DIR"); dir != "" {
		return os.DirFS(dir)
	}
	return web.FS()
}

// spa serves static files and falls back to index.html for client-side routes.
func spa(files fs.FS) http.Handler {
	fileServer := http.FileServerFS(files)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		if p == "" {
			p = "index.html"
		}
		if _, err := fs.Stat(files, p); err != nil {
			if _, err := fs.Stat(files, "index.html"); err != nil {
				http.Error(w, "web app not built: run `npm run build` in web/ (or set WEB_DIR)", http.StatusNotFound)
				return
			}
			r.URL.Path = "/"
			p = "index.html"
		}
		if p == "index.html" {
			w.Header().Set("Cache-Control", "no-cache")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		fileServer.ServeHTTP(w, r)
	})
}

func securityHeaders(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'")
		h.ServeHTTP(w, r)
	})
}
