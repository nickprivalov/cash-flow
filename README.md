# Cash Flow

Self-hosted budgeting for a household of two. Track every balance, see where money goes, set monthly targets, and save toward goals.

**Try the demo:** the GitHub Pages build runs entirely in your browser with fictional sample data (nothing is sent anywhere).

## What it does

- **Moneylines**: every account in one place: checking, savings, cards, loans, mortgage, investments, property, cash. Liabilities show as amounts owed, with payoff estimates for loans and cards.
- **Visible notes**: pin a short note to a moneyline ("0% APR until 03/2027") with an optional end date. It shows on cards and lists, turns orange 60 days before it ends, and greys out after.
- **Three views**: each person's own view (their moneylines plus joint ones) and a household view. Anyone can switch views.
- **Private moneylines**: mark one of your own as private and only you see it. It's left out of the household; transfers to or from it show as "a private moneyline", nothing more.
- **Spending**: two-level categories you can edit, splits, notes, auto-categorize rules, monthly targets with a 3-month average.
- **Transfers**: card payments and moves between moneylines are excluded from spending. The app suggests matching pairs.
- **Duplicates**: near-matches from imports and syncs wait in a review queue instead of counting twice.
- **Savings plans**: split one savings account into goals ("$100 for a toy"), with planned and recent-pace forecasts, needed monthly amount for a target date, optional automatic monthly contributions, and interest splitting. Plans may add up to more than the balance; that's flagged, not blocked.
- **Private plans**: keep a plan to yourself (a gift for the other member). Others see only "Private plans: $X" on that account, so the money still counts as set aside.
- **Reports**: net worth, money in vs out, spending by category (click to drill in) and by moneyline, category trends. Each chart can be drawn with ECharts or Chart.js and shown as a table.
- **Import**: CSV (column mapping saved per bank) and OFX/QFX. Re-importing the same file is recognized. Imports can be undone.
- **SimpleFIN**: link banks through [SimpleFIN Bridge](https://beta-bridge.simplefin.org) (read-only). Syncs daily, or on demand.

## ⚠️ Security model

This holds sensitive financial data. **It is not meant to be exposed to the internet.**

- Every port binds to `127.0.0.1`. Reach it from the machine itself, or over a private network.
- Passwords are bcrypt-hashed; sessions are HttpOnly, SameSite=Strict cookies; login attempts are rate limited.
- The SimpleFIN access key is encrypted at rest (AES-256-GCM) with `APP_SECRET`.
- **Remote access (planned, not built):** put it on your [Tailscale](https://tailscale.com) tailnet with `tailscale serve`, then set `COOKIE_SECURE=true`. Don't port-forward it.

## Run it (Docker)

Works on any 64-bit Linux, macOS or Windows machine with Docker, including a Raspberry Pi (arm64).

```sh
cp .env.example .env          # set APP_SECRET and POSTGRES_PASSWORD
docker compose --profile prod up -d --build
```

Open <http://127.0.0.1:8080>. The first visit asks you to create your login; add the second person under **Settings → Household**.

Compose runs three services: Postgres 18, the app, and a **nightly backup** that writes compressed dumps to `./backups` (keeps 14).

**In-app backups:** the first member (the household **admin**) gets **Settings → Backup & restore**.
- **Download backup** saves one JSON file with everything, including both members' private moneylines and password hashes. It isn't encrypted: store it like a password vault.
- **Restore from file** replaces all data in one transaction (a bad file changes nothing) and signs everyone out.
- Backups from older app versions restore fine; newer ones are refused until you update.
- SimpleFIN links stay encrypted with `APP_SECRET`: restore on a server with the same secret, or re-link them.

Restore a nightly database dump:

```sh
docker compose stop app
docker compose exec db dropdb -U cashflow cashflow
docker compose exec db createdb -U cashflow cashflow
gunzip -c backups/cashflow-YYYYMMDD-HHMM.sql.gz | docker compose exec -T db psql -q -U cashflow cashflow
docker compose start app
```

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `APP_SECRET` | (required) | Encrypts the SimpleFIN key. 16+ chars; changing it means reconnecting SimpleFIN. |
| `POSTGRES_PASSWORD` | `cashflow` | Database password (compose). |
| `DATABASE_URL` | `postgres://cashflow:cashflow@localhost:5432/cashflow` | When running the binary directly. |
| `LISTEN_ADDR` | `127.0.0.1:8080` | Address the server listens on. |
| `PORT` | `8080` | Host port compose publishes (on 127.0.0.1). |
| `COOKIE_SECURE` | `false` | Set `true` once served over HTTPS. |
| `SYNC_INTERVAL` | `24h` | SimpleFIN sync frequency (minimum `1h`). |

## Connect banks with SimpleFIN

1. Sign up at SimpleFIN Bridge (about $15/year) and connect your banks there.
2. Create a **setup token**.
3. In the app: **Institutions → Connect with SimpleFIN**, paste the token.
4. For each bank account, choose **New moneyline**, link it to an existing one, or ignore it.

Rows you delete are remembered and not re-added by later syncs.

## Develop

Needs Go 1.26+, Node 22.22+ (or 24.15+), Docker.

```sh
docker compose up -d db
cd server && APP_SECRET=dev-secret-dev-secret go run .     # API on 127.0.0.1:8080
cd web && npm ci && npm start                               # UI on :4200, proxies /api
```

- `npm run start:demo` (in `web/`) runs the UI with the in-browser fake API, no server needed.
- `make test` runs Go and web tests. The API integration tests run when `TEST_DATABASE_URL` points at a throwaway database (its schema is wiped each run): `createdb cashflow_test`.
- `make build` produces a single `./cashflow` binary with the web app embedded.

### Layout

```
server/   Go API, SQL migrations, SimpleFIN client, CSV/OFX importer (embeds the built web app)
web/      Angular + Material app; web/src/app/demo is the fake API for the Pages demo
```

## License

See [LICENSE](LICENSE).
