-- Initial schema. Money is stored as bigint cents. Dates are plain `date` (no time zones).
-- Balance sign convention: net-worth perspective (assets positive, liabilities negative).
-- Transaction sign convention: from the moneyline's perspective (money out / more owed = negative).

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  username      text NOT NULL UNIQUE,
  display_name  text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE simplefin_connections (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  label          text NOT NULL,
  access_url_enc bytea NOT NULL,
  created_by     uuid REFERENCES users ON DELETE SET NULL,
  last_synced_at timestamptz,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE institutions (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  name             text NOT NULL,
  domain           text,
  simplefin_org_id text UNIQUE,
  connection_id    uuid REFERENCES simplefin_connections ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE moneylines (
  id                 uuid PRIMARY KEY DEFAULT uuidv7(),
  name               text NOT NULL,
  kind               text NOT NULL CHECK (kind IN (
                       'checking', 'savings', 'cash', 'investment', 'retirement', 'crypto', 'property', 'other_asset',
                       'credit_card', 'mortgage', 'auto_loan', 'student_loan', 'personal_loan', 'other_liability')),
  owner_id           uuid REFERENCES users,          -- NULL = joint
  is_private         boolean NOT NULL DEFAULT false, -- hidden from others, excluded from household
  institution_id     uuid REFERENCES institutions ON DELETE SET NULL,
  currency           text NOT NULL DEFAULT 'USD',
  interest_rate      numeric(7, 4),                  -- APY for assets, APR for liabilities (percent)
  credit_limit_cents bigint,
  payment_cents      bigint,                         -- planned monthly payment (liabilities)
  color              text,
  notes              text NOT NULL DEFAULT '',
  archived           boolean NOT NULL DEFAULT false,
  sort_order         int NOT NULL DEFAULT 0,
  created_by         uuid REFERENCES users ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT is_private OR owner_id IS NOT NULL)
);

CREATE TABLE balances (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  moneyline_id    uuid NOT NULL REFERENCES moneylines ON DELETE CASCADE,
  as_of           date NOT NULL,
  balance_cents   bigint NOT NULL,
  available_cents bigint,
  source          text NOT NULL CHECK (source IN ('manual', 'simplefin', 'import')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (moneyline_id, as_of)
);

CREATE TABLE categories (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  name                 text NOT NULL,
  parent_id            uuid REFERENCES categories ON DELETE CASCADE,
  kind                 text NOT NULL CHECK (kind IN ('expense', 'income')),
  color                text,
  icon                 text,
  monthly_target_cents bigint,
  archived             boolean NOT NULL DEFAULT false,
  sort_order           int NOT NULL DEFAULT 0,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (parent_id, name)
);

CREATE TABLE import_batches (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  moneyline_id uuid NOT NULL REFERENCES moneylines ON DELETE CASCADE,
  filename     text NOT NULL,
  format       text NOT NULL,
  row_count    int NOT NULL DEFAULT 0,
  created_by   uuid REFERENCES users ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE import_profiles (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  name         text NOT NULL UNIQUE,
  moneyline_id uuid REFERENCES moneylines ON DELETE SET NULL,
  mapping      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE transactions (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  moneyline_id     uuid NOT NULL REFERENCES moneylines ON DELETE CASCADE,
  posted_on        date NOT NULL,
  amount_cents     bigint NOT NULL,
  payee            text NOT NULL DEFAULT '',
  description      text NOT NULL DEFAULT '',
  category_id      uuid REFERENCES categories ON DELETE SET NULL,
  notes            text NOT NULL DEFAULT '',
  pending          boolean NOT NULL DEFAULT false,
  is_transfer      boolean NOT NULL DEFAULT false,
  transfer_peer_id uuid REFERENCES transactions ON DELETE SET NULL,
  source           text NOT NULL CHECK (source IN ('manual', 'import', 'simplefin')),
  external_id      text,
  import_batch_id  uuid REFERENCES import_batches ON DELETE CASCADE,
  review_status    text NOT NULL DEFAULT 'ok' CHECK (review_status IN ('ok', 'possible_duplicate')),
  duplicate_of     uuid REFERENCES transactions ON DELETE SET NULL,
  created_by       uuid REFERENCES users ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (moneyline_id, external_id)
);
CREATE INDEX transactions_moneyline_posted ON transactions (moneyline_id, posted_on);
CREATE INDEX transactions_posted ON transactions (posted_on);
CREATE INDEX transactions_category ON transactions (category_id);
CREATE INDEX transactions_review ON transactions (review_status) WHERE review_status <> 'ok';

CREATE TABLE transaction_splits (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  transaction_id uuid NOT NULL REFERENCES transactions ON DELETE CASCADE,
  category_id    uuid REFERENCES categories ON DELETE SET NULL,
  amount_cents   bigint NOT NULL,
  note           text NOT NULL DEFAULT ''
);
CREATE INDEX transaction_splits_txn ON transaction_splits (transaction_id);

-- One row per category line: split rows when a transaction is split, else the transaction itself.
CREATE VIEW txn_lines AS
SELECT t.id AS transaction_id, t.moneyline_id, t.posted_on, t.is_transfer, t.review_status, t.pending,
       CASE WHEN s.id IS NULL THEN t.category_id ELSE s.category_id END AS category_id,
       COALESCE(s.amount_cents, t.amount_cents) AS amount_cents
FROM transactions t
LEFT JOIN transaction_splits s ON s.transaction_id = t.id;

-- Transfer suggestions the user rejected. a < b.
CREATE TABLE transfer_dismissals (
  a uuid NOT NULL REFERENCES transactions ON DELETE CASCADE,
  b uuid NOT NULL REFERENCES transactions ON DELETE CASCADE,
  PRIMARY KEY (a, b)
);

CREATE TABLE rules (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  field         text NOT NULL CHECK (field IN ('payee', 'description', 'any')),
  match_type    text NOT NULL CHECK (match_type IN ('contains', 'equals', 'regex')),
  pattern       text NOT NULL,
  category_id   uuid REFERENCES categories ON DELETE CASCADE,
  mark_transfer boolean NOT NULL DEFAULT false,
  priority      int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (category_id IS NOT NULL OR mark_transfer)
);

CREATE TABLE simplefin_accounts (
  id              text PRIMARY KEY,
  connection_id   uuid NOT NULL REFERENCES simplefin_connections ON DELETE CASCADE,
  institution_id  uuid REFERENCES institutions ON DELETE SET NULL,
  name            text NOT NULL,
  currency        text NOT NULL DEFAULT 'USD',
  balance_cents   bigint NOT NULL DEFAULT 0,
  available_cents bigint,
  balance_date    date,
  moneyline_id    uuid UNIQUE REFERENCES moneylines ON DELETE SET NULL,
  ignored         boolean NOT NULL DEFAULT false,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE buckets (
  id                         uuid PRIMARY KEY DEFAULT uuidv7(),
  moneyline_id               uuid NOT NULL REFERENCES moneylines ON DELETE CASCADE,
  name                       text NOT NULL,
  target_cents               bigint,
  target_date                date,
  monthly_contribution_cents bigint NOT NULL DEFAULT 0,
  auto_contribute            boolean NOT NULL DEFAULT false,
  contribution_day           smallint NOT NULL DEFAULT 1 CHECK (contribution_day BETWEEN 1 AND 28),
  last_auto_on               date,
  color                      text,
  icon                       text,
  notes                      text NOT NULL DEFAULT '',
  archived                   boolean NOT NULL DEFAULT false,
  sort_order                 int NOT NULL DEFAULT 0,
  created_by                 uuid REFERENCES users ON DELETE SET NULL,
  created_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bucket_entries (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  bucket_id   uuid NOT NULL REFERENCES buckets ON DELETE CASCADE,
  occurred_on date NOT NULL,
  amount_cents bigint NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('contribution', 'withdrawal', 'interest', 'auto', 'transfer')),
  note        text NOT NULL DEFAULT '',
  created_by  uuid REFERENCES users ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bucket_entries_bucket ON bucket_entries (bucket_id, occurred_on);

-- External ids the user discarded (duplicates, deletions) so imports / SimpleFin don't bring them back.
CREATE TABLE ignored_external_ids (
  moneyline_id uuid NOT NULL REFERENCES moneylines ON DELETE CASCADE,
  external_id  text NOT NULL,
  PRIMARY KEY (moneyline_id, external_id)
);
