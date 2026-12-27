-- Control-plane tables: the source of truth for configuration.
CREATE TABLE IF NOT EXISTS teams (
  id text PRIMARY KEY, name text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}',        -- budgets, guardrails, cache and default policy
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS api_keys (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'default', hash text NOT NULL UNIQUE, prefix text NOT NULL,   -- only the hash is stored
  rpm int NOT NULL DEFAULT 600, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS routes (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE, name text NOT NULL,
  config jsonb NOT NULL,                        -- policy, models, ab test, shadow model
  PRIMARY KEY (team_id, name));
CREATE TABLE IF NOT EXISTS prompts (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name text NOT NULL, live_version int, UNIQUE (team_id, name));
CREATE TABLE IF NOT EXISTS prompt_versions (
  prompt_id text NOT NULL REFERENCES prompts(id) ON DELETE CASCADE, version int NOT NULL,
  template text NOT NULL, variables text[] NOT NULL DEFAULT '{}', created_by text, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (prompt_id, version));            -- versions are immutable; promoting only moves live_version
CREATE TABLE IF NOT EXISTS datasets (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE, name text NOT NULL,
  items jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (team_id, name));
CREATE TABLE IF NOT EXISTS eval_runs (
  id text PRIMARY KEY, team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE, prompt_id text NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
  dataset_id text NOT NULL REFERENCES datasets(id) ON DELETE CASCADE, versions int[] NOT NULL, models text[] NOT NULL,
  status text NOT NULL DEFAULT 'queued', error text, created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz);
CREATE TABLE IF NOT EXISTS eval_results (
  run_id text NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE, version int NOT NULL, model text NOT NULL, item int NOT NULL,
  passed boolean, output text, error text, latency_ms int, cost_micro_inr bigint,
  PRIMARY KEY (run_id, version, model, item));  -- lets a restarted run resume without repeating work
CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY, actor text NOT NULL, action text NOT NULL, detail jsonb, created_at timestamptz NOT NULL DEFAULT now());

-- Data written by the async worker.
CREATE TABLE IF NOT EXISTS traces (
  id text PRIMARY KEY, created_at timestamptz NOT NULL, team_id text NOT NULL, key_id text, session_id text, kind text NOT NULL DEFAULT 'user',
  route text, policy text, requested_model text, provider text, model text, stream boolean, http_status int, error_code text,
  prompt_tokens int NOT NULL DEFAULT 0, completion_tokens int NOT NULL DEFAULT 0, usage_estimated boolean DEFAULT false,
  cost_micro_inr bigint NOT NULL DEFAULT 0, latency_ms int, ttfb_ms int, overhead_ms real,
  cache text, cache_similarity real, fallback boolean DEFAULT false, attempts jsonb, guardrails jsonb, spans jsonb,
  prompt_name text, prompt_version int, ab_variant text, input text, output text);
CREATE INDEX IF NOT EXISTS traces_time ON traces (created_at DESC);
CREATE INDEX IF NOT EXISTS traces_team_time ON traces (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS traces_session ON traces (session_id) WHERE session_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS shadow_results (
  trace_id text PRIMARY KEY, team_id text NOT NULL, route text, created_at timestamptz NOT NULL DEFAULT now(),
  primary_model text, shadow_model text, primary_latency_ms int, shadow_latency_ms int,
  primary_cost bigint, shadow_cost bigint, agreement real, primary_output text, shadow_output text, error text);
CREATE TABLE IF NOT EXISTS feedback (
  trace_id text PRIMARY KEY, team_id text NOT NULL, score int NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

-- Mock orders database for the reference refund agent.
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, customer_id text NOT NULL, customer_name text NOT NULL, phone text NOT NULL, restaurant text NOT NULL,
  items jsonb NOT NULL, total_paise int NOT NULL, status text NOT NULL, promised_minutes int NOT NULL, actual_minutes int, placed_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS refunds (
  order_id text PRIMARY KEY REFERENCES orders(id),   -- one refund per order, enforced by the database
  amount_paise int NOT NULL, reason text NOT NULL, session_id text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS escalations (
  id text PRIMARY KEY, order_id text, summary text NOT NULL, session_id text, created_at timestamptz NOT NULL DEFAULT now());
