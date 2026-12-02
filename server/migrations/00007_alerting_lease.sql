-- +goose Up
-- Coordination tables (T11 §4.6, ADR-0073): infrastructure, no org_id, exempt from RLS. They hold
-- no organisation's data: the job leases (holder, fencing token, expiry on the Postgres clock)
-- and one row per live serve process. pulsus_app may update a lease but never insert or delete
-- one: the rows come only from migrations.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
CREATE TABLE job_leases (job_key text PRIMARY KEY CHECK (job_key ~ '^[a-z0-9._/-]{1,200}$'),
  holder uuid NOT NULL, fencing bigint NOT NULL CHECK (fencing >= 0),
  acquired_at timestamptz NOT NULL, renewed_at timestamptz NOT NULL, expires_at timestamptz NOT NULL);
INSERT INTO job_leases VALUES
  ('alerting/leader',   '00000000-0000-0000-0000-000000000000', 0, '-infinity', '-infinity', '-infinity'),
  ('alerting/watchdog', '00000000-0000-0000-0000-000000000000', 0, '-infinity', '-infinity', '-infinity');
CREATE TABLE members (instance uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 253), roles text[] NOT NULL,
  version text NOT NULL CHECK (char_length(version) BETWEEN 1 AND 64),
  started_at timestamptz NOT NULL, heartbeat timestamptz NOT NULL, stats jsonb);
GRANT SELECT, UPDATE ON job_leases TO pulsus_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON members TO pulsus_app;
