# Claude session dump: Cash Flow

Everything important from the build session (2026-12-19 → 2026-12-21), for future sessions and humans.
`CLAUDE.md` holds the standing rules; this file holds the history, decisions and loose ends.

---

## 1. What the app is

Self-hosted household budgeting for a **two-member household** (one admin + one partner).

- **Moneylines:** every account kind (checking, savings, cards, loans, mortgage, investments, retirement, crypto, property, cash).
- **Spending:** 2-level customizable categories, monthly targets (tracking + targets, not envelope budgeting).
- **Savings plans ("buckets"):** many goals per savings account, with forecasts.
- **Charts:** every chart can be drawn by **ECharts or Chart.js** (user picks per chart), each with a table view.
- **Import:** CSV/OFX, manual entry, **SimpleFIN** sync on the Institutions page.
- **Views:** each person + household.
- **Demo:** a GitHub Pages build that needs no backend.

## 2. Requirements & constraints (from the user)

- ⚠️ **Sensitive data:** never designed for public web exposure. Binds to `127.0.0.1`. Remote access planned via Tailscale (not built).
- **Repo is public:** demo data is fictional; no real names, accounts, tokens or bank exports.
- **Stack:** Go backend (real logic, not a thin server), Angular + Material 3 dark cyan/orange, Postgres 18.
- **Not fat-client:** the server holds the logic. Only the demo runs in the browser, using simplified ports of the Go logic.
- **Demo pattern:** copied from the user's audible-librarium repo (interceptor + fake backend + seed data in localStorage).
- **Hosting:** any machine for now (maybe a 64-bit Raspberry Pi), later a home server.
- **Desktop-first,** mobile-capable.
- **SimpleFIN cost** (about $15/yr) is fine.
- **CLAUDE.md** conventions were copied from audible-librarium and adapted.

## 3. Confirmed design decisions

- **Three views:** `household` (shared lines), `<userId>` (that person's own + joint), `all` (everything the caller may see). Anyone can switch.
- **Ownership:** each moneyline is owned by one person or is joint.
- **Private moneylines:** only the owner can mark their own line private. Private lines never show in household or to the other member. A transfer to/from one shows as "a private moneyline" with no details, and counts as neither spending nor income.
- **Card payments** from checking are transfers, excluded from spending; the app suggests matching pairs.
- **Duplicate detection** with a review queue.
- **Notes** on line items.
- **Buckets** may add up to more than the balance: flagged, not blocked.
- **Money** is integer cents everywhere. USD only.
- **Signs:** balances use net-worth sign (liabilities negative). Transactions use the moneyline's view (money out negative).
- **Transfers / pending / possible duplicates** never count as spending or income.
- **Backup/restore** (user's choice): admin-only, plain JSON, no passphrase encryption.
- **Admin** = first member created at setup.

## 4. Architecture

- `server/`: Go 1.26, `net/http` ServeMux, pgx/v5. One binary; embeds `server/web/dist` (`WEB_DIR` env overrides). Embedded SQL migrations; `time/tzdata` embedded.
  - `internal/api`: handlers + SQL. Helpers: `optional[T]` JSON fields, `patch` builder, `visibleSQL`/`scopeSQL` for moneyline visibility, `bucketVisibleSQL` for private plans, `requireAdmin`.
  - `internal/finance`: pure math (balances, forecasts, dedup, rules). `internal/importer`: CSV/OFX. `internal/simplefin`: client. `internal/secret`: AES-GCM box keyed by `APP_SECRET`.
  - **CSRF guard:** mutating requests must be `application/json`. Body limit 20 MiB (restore: 256 MiB).
- `web/`: Angular 22, standalone, signals, zoneless, Material 3. Form fields: outline, `subscriptSizing: 'dynamic'`.
  - `core/` API client, models, session, `format.ts` (money, `PALETTE`, `calloutState`, `balanceDisplay`).
  - `shared/` dialogs (`ConfirmDialog`, `PromptDialog`), chart card, moneyline/bucket dialogs, `callout-chip`.
  - `demo/` `demo-backend.ts` mirrors server JSON shapes and rules; `DEMO_VERSION` bump reseeds visitors' localStorage.
- **Charts:** dark palette `#338ced #e76624 #00a888 #d28e05 #e24d8b #0aac23 #9887ef #eb6263` in fixed order; `OTHER_COLOR #8a9496`, `UNCATEGORIZED_COLOR #c9cfd1`; fold past 7 into "Other"; one y-axis.
- **Deploy:** multi-stage, multi-arch Dockerfile (cross-compiled Go, alpine runtime, no `apk`). Compose: `db`, `app` (profile `prod`), nightly `backup` (pg_dump, keeps 14).
- **Migrations:** `001_init`, `002_default_categories`, `003_moneyline_callout`, `004_user_admin`, `005_bucket_private`. Append only; never edit applied ones.

## 5. Features built, in order

| Commit | What |
|---|---|
| `a76172a` `c52cff3` | Go backend + gofmt |
| `42bb3ba` | Angular web app + in-browser demo backend |
| `2de1e68` | Deployment, CI, docs, web tests, UI polish |
| `5d2d3db` | **Visible notes** on moneylines ("0% APR until 03/2027"), optional end date. Chip: cyan outline = active, orange = ≤60 days left, grey struck-through = ended. Shown on dashboard, list, detail. |
| `ed53836` | **Signed balances:** overdrawn assets show negative; overpaid cards read "credit". Shared `balanceDisplay` rule. Demo wallet gets monthly ATM top-ups. |
| `ee29d0e` | **CI fix:** repo uses SHA-256 object IDs, which `actions/checkout` can't fetch. Replaced it with a manual `git init --object-format=sha256` + shallow fetch. CI went green for the first time. |
| `e734325` | **Admin flag:** `users.is_admin`; first member is admin. |
| `545ba13` | **Backup & restore** (admin, Settings card). See §6. |
| `86c3f27` | **Private savings plans.** See §7. |

**On `main`:** everything up to `ee29d0e`.
**Only on branch `ccr-5d2caf45-kzdr3v`:** `e734325`, `545ba13`, `86c3f27` (CI green). Merging them into main is **awaiting the user's OK**.

## 6. Backup & restore details

- `GET /api/admin/backup`: `{format:"cash-flow-backup", version:1, schema:"<last migration>", createdAt, tables:{...}}`. Every table except `sessions`, read in one repeatable-read snapshot (`json_agg`).
- `POST /api/admin/restore`:
  - Validates format/version/schema.
  - Older backups load: only columns present are inserted, so later columns take defaults. Newer backups are refused.
  - TRUNCATE + reinsert via `json_populate_recordset` in **one transaction** (a bad file changes nothing).
  - Signs everyone out. Promotes the first user to admin if the backup predates the admin flag.
- `backupTables` is in FK-safe order. `TestBackupCoversAllTables` fails if a new table is missing from it.
- **UI:** download button; restore picks a file, shows counts, needs "RESTORE" typed.
- ⚠️ SimpleFIN access URLs stay encrypted with `APP_SECRET`: restore needs the same secret, or re-link.
- The demo mirrors both endpoints (demo backups only; deep-copied).
- Verified with a Go round-trip test and a real-browser run against the real server.

## 7. Private savings plans details

- `buckets.is_private`; the owner is `created_by`.
- Hidden from other members on every bucket route (404). Hidden in household view even from the maker (same as private moneylines).
- Others get `privateCount` / `privateCents` per account. That money **still counts as allocated**, so nobody spends the gift fund. UI: a dashed "Private plans" card plus a striped allocation segment.
- Only the maker can change privacy (403 otherwise).
- Interest splitting includes private plans but now returns only `distributedCents`. Per-plan shares would leak.
- **Known small leaks** (accepted defaults): a moneyline's `bucketCount` includes hidden plans; the admin's backup file contains private plans.
- Demo seed: Jordan's secret "Anniversary gift for Alex" in Joint Savings.

## 8. Bugs found & fixed

- **Field label overlap:** Material dialog content `display:block` beat the flex gap. Fixed with a doubled selector + `flex-shrink:0`.
- **CSP block:** critical-CSS inlining (Beasties) injected an inline script. Fixed with `inlineCritical: false`.
- **Dangling transfer link:** categorizing one side of a transfer left its peer linked. Now both are unlinked (`unlinkPeers`).
- **Hidden overdrafts:** the list/detail used `abs` for all balances.
- **Negative zero:** "-$0.00" (caught by a unit test).
- **Demo backup aliasing:** the backup shared arrays with live state.
- **Unused SQL parameter** in household view (Postgres rejects it).
- **Seed spoiler:** the private plan's entries said "Alex".
- Smaller UI fixes: donut legend overlap, bar label collisions, uncategorized colors, settings layout, password minimum 8.

## 9. Environment gotchas (cloud dev container)

- **Dev DB:** Docker container `cfpg` on 127.0.0.1:5432 (cashflow/cashflow); test DB `cashflow_test`. dockerd/Postgres die on a worker restart: restart `dockerd`, then `docker start cfpg`.
- **Tests:** `TEST_DATABASE_URL=postgres://cashflow:cashflow@localhost:5432/cashflow_test go test ./...` (the schema is wiped).
- **Docker builds:** in the sandbox, Alpine `apk` mirrors are unreachable and Go/npm see TLS interception. Validated with a scratch Dockerfile adding the sandbox CA (not committed).
- **GitHub API:** the Pages settings endpoint is blocked by the proxy.
- **Demo screenshots:** serve `dist` under `/cash-flow/`. Python's http.server has no SPA fallback, so navigate in-app.

## 10. Checks before every commit

`gofmt -l .` · `go vet ./...` · `go test ./...` (with DB) · `npm test` · `ng build` (development, production, production+demo).
Last run: all green. Web tests 21/21.

## 11. Open items

- ⚠️ **GitHub Pages:** not enabled. Repo **Settings → Pages → Source: "GitHub Actions"**, then re-run "Deploy demo to GitHub Pages".
- **Merge to main:** `e734325` `545ba13` `86c3f27` await approval.
- **Not built (by design):** remote access (Tailscale), backup encryption.

## 12. Working style the user asked for

- Light Adeptus Mechanicus flavour (assistant = machine spirit, user = Archmagos). MST3K-style, obviously sarcastic humour. No flattery.
- ADHD-friendly: direct answer first, short sentences, **bold** key terms, short list fragments, functional emojis only.
- Acronyms spelled out on first use (first three times).
- Chunked work: ≤3 files per pass, then pause with a summary, a "**Commit:**" line and "Should I proceed with the next chunk?". "No chunking" / "full send" overrides this for that request.
- Tangents go in a "Parking Lot" section.
- Merges to `main` only when explicitly asked.
