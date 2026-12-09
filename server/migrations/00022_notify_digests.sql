-- +goose Up
-- Notification rate limits and digests (#633, T11 §4.6, T16-015, ADR-0074): the members'
-- capabilities and the deployment's rate-limit activation (its trigger and functions), the
-- digest jobs' due time and lifetime, the rate_limits_inactive watchdog kind, and four new
-- organisation tables: the admission and send logs, the integrations' destination hosts, the
-- digests and their members. Metadata only (T11-012): one constant-default column on members, two
-- nullable columns on delivery_jobs, a NOT VALID CHECK, one partial index on a new, empty column,
-- new empty tables and one row. A schema-21 binary serves this schema: it never writes a
-- capability, so its heartbeat keeps the limits inactive (and deactivates active ones), and its
-- claim never selects a digest job (due_at stays 'infinity'). There is no Down section (T11-012);
-- the reverse drops the trigger, the functions, the policies, the tables, the index and the
-- columns, which loses only undelivered digests (the rollback procedure drains them first).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- The features a binary obeys, written by every heartbeat of this release and later; a schema-21
-- binary writes none: non-capable.
ALTER TABLE members ADD COLUMN capabilities text[] NOT NULL DEFAULT '{}';

-- The deployment's rate-limit activation (§4.1): deployment-wide like members (no tenant data, no
-- RLS), one row. pending until first eligible; active while every live member is capable;
-- deactivated by a non-capable heartbeat (in that heartbeat's transaction). last_noncapable_at is
-- the clock of the latest non-capable heartbeat.
CREATE TABLE delivery_activation (id boolean PRIMARY KEY DEFAULT true CHECK (id),
  state text NOT NULL CHECK (state IN ('pending','active','deactivated')), since timestamptz NOT NULL,
  last_noncapable_at timestamptz);
-- Every members row that exists now was written by an earlier release (none has the capability):
-- last_noncapable_at starts at the migration's time when there is one, so an older member that
-- never heartbeats on this schema still holds activation off for the full TTL plus the longest
-- claim, and its claims drain first.
INSERT INTO delivery_activation (state, since, last_noncapable_at)
  SELECT 'pending', now(), CASE WHEN EXISTS (SELECT 1 FROM members) THEN now() END;

-- +goose StatementBegin
-- The activation clock: now() in production; the activation itest replaces it.
CREATE FUNCTION public.pulsus_activation_now() RETURNS timestamptz LANGUAGE sql STABLE
  SET search_path = pg_catalog, public AS $$ SELECT now() $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- Any binary's heartbeat without rate_limits_v1, in the heartbeat's own transaction: stamps
-- last_noncapable_at and turns active into deactivated (since = that time). The UPDATE waits for
-- every transaction that holds the row FOR SHARE (every decision that read it active), and a
-- decision that starts after it reads deactivated. Runs as the invoker (pulsus_app).
CREATE FUNCTION public.pulsus_noncapable_seen() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  c timestamptz := public.pulsus_activation_now();
BEGIN
  UPDATE public.delivery_activation SET last_noncapable_at = c,
    since = CASE WHEN state = 'active' THEN c ELSE since END,
    state = CASE WHEN state = 'active' THEN 'deactivated' ELSE state END;
  RETURN NULL;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- Eligible iff no live member (heartbeat newer than clock − ttl) lacks the capability and the
-- latest non-capable heartbeat, if any, is older than clock − ttl − lease: every claim an older
-- worker held has expired or finished.
CREATE FUNCTION public.pulsus_limits_active(ttl_ms bigint, lease_ms bigint) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.members m
      WHERE m.heartbeat > c.now - ttl_ms * interval '1 millisecond' AND NOT m.capabilities @> '{rate_limits_v1}')
    AND (SELECT a.last_noncapable_at IS NULL OR a.last_noncapable_at < c.now - (ttl_ms + lease_ms) * interval '1 millisecond'
      FROM public.delivery_activation a)
  FROM (SELECT public.pulsus_activation_now() AS now) c
$$;
-- +goose StatementEnd

CREATE TRIGGER members_noncapable AFTER INSERT OR UPDATE ON members FOR EACH ROW
  WHEN (NOT NEW.capabilities @> '{rate_limits_v1}') EXECUTE FUNCTION pulsus_noncapable_seen();
GRANT SELECT, UPDATE ON delivery_activation TO pulsus_app;

-- Digest jobs are invisible to the schema-21 claim (due_at <= now()): due_at stays 'infinity' and
-- the real due time is digest_due_at (NULL for every other job). digest_lifetime is the
-- job_lifetime in force at the enqueue; the first claim derives expires_at from it.
ALTER TABLE delivery_jobs ADD COLUMN digest_due_at timestamptz, ADD COLUMN digest_lifetime interval;
-- A new, empty column: the index is built on no row.
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX delivery_jobs_digest_due ON delivery_jobs (org_id, digest_due_at) WHERE digest_due_at IS NOT NULL AND done_at IS NULL;

-- The watchdog's rate_limits_inactive kind (#633 §4.1): NOT VALID, so no row is scanned; every
-- existing row satisfies it.
-- squawk-ignore ban-drop-constraint
ALTER TABLE pipeline_alerts DROP CONSTRAINT pipeline_alerts_kind_check;
ALTER TABLE pipeline_alerts ADD CONSTRAINT pipeline_alerts_kind_check CHECK (kind IN ('rule_not_evaluating',
  'evaluation_stalled','no_leader','outbox_stalled','dispatch_stalled','integration_failing','rate_limits_inactive')) NOT VALID;

-- A log's spent tokens, ascending. Keys: admission 'a:i:<cp>:<uid>' and 'a:h:<host>', send
-- 's:i:<cp>:<uid>' and 's:h:<host>'. fencing is the writer's fence or claim token.
CREATE TABLE notify_rate_buckets (org_id uuid NOT NULL, bucket text NOT NULL CHECK (char_length(bucket) BETWEEN 1 AND 300),
  sent_at timestamptz[] NOT NULL CHECK (cardinality(sent_at) <= 1000),
  updated_at timestamptz NOT NULL, fencing bigint NOT NULL, PRIMARY KEY (org_id, bucket));

-- An integration's destination host (lowercase, no port), derived from contact_points.version
-- cp_version: current only while that is the contact point's version.
CREATE TABLE notify_integration_hosts (org_id uuid NOT NULL, contact_point_id uuid NOT NULL,
  integration_uid text NOT NULL, host text NOT NULL CHECK (char_length(host) BETWEEN 1 AND 253),
  cp_version bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, contact_point_id, integration_uid));

-- One digest of an integration: open (collecting or waiting for its due time), or sending (its
-- job enqueued, pending until the job's body is frozen). sealed: no member is added (100, or a
-- remainder).
CREATE TABLE notify_digests (org_id uuid NOT NULL, id uuid NOT NULL, job_id uuid NOT NULL,
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL,
  -- the integration's index in the contact point: an index, never a count
  -- squawk-ignore prefer-bigint-over-smallint
  integration_idx smallint NOT NULL, integration_kind text NOT NULL, host text,
  cause text NOT NULL CHECK (cause IN ('rate_limit','schedule')),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','sending')),
  opened_at timestamptz NOT NULL, due_at timestamptz NOT NULL,
  members bigint NOT NULL DEFAULT 0 CHECK (members BETWEEN 0 AND 100),
  sealed boolean NOT NULL DEFAULT false, fencing bigint NOT NULL, CHECK (state = 'open' OR sealed),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, job_id));
CREATE UNIQUE INDEX notify_digests_open ON notify_digests (org_id, contact_point_id, integration_uid, cause) WHERE NOT sealed;
CREATE INDEX notify_digests_due ON notify_digests (org_id, due_at) WHERE state = 'open';
CREATE INDEX notify_digests_host ON notify_digests (org_id, host) WHERE cause = 'rate_limit';

-- A digest's members: each notification's full payload and its delivery key (unique per
-- organisation: a key is admitted once, also across a split).
CREATE TABLE notify_digest_members (org_id uuid NOT NULL, digest_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq BETWEEN 1 AND 100),
  idem_key bytea NOT NULL CHECK (octet_length(idem_key) = 32), payload jsonb NOT NULL, coalesced_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, digest_id, seq), UNIQUE (org_id, idem_key),
  FOREIGN KEY (org_id, digest_id) REFERENCES notify_digests (org_id, id) ON DELETE CASCADE);

-- RLS template (T11-003) on the four organisation tables.
ALTER TABLE notify_rate_buckets ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_rate_buckets FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_rate_buckets USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notify_integration_hosts ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_integration_hosts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_integration_hosts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notify_digests ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_digests FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_digests USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notify_digest_members ENABLE ROW LEVEL SECURITY;  ALTER TABLE notify_digest_members FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notify_digest_members USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON notify_rate_buckets, notify_integration_hosts, notify_digests, notify_digest_members TO pulsus_app;

-- The deployment-wide digest backlog for the rollback check (counts only): open digests and
-- unfinished digest jobs of every organisation. The two policies hold for pulsus_owner only while
-- the function sets pulsus.rules_for_eval, as alerting_org_ids() does.
CREATE POLICY digest_backlog ON notify_digests FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
CREATE POLICY digest_backlog ON delivery_jobs FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
-- +goose StatementBegin
CREATE FUNCTION public.pulsus_digest_backlog(OUT open_digests bigint, OUT pending_digest_jobs bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  SELECT pg_catalog.count(*) INTO open_digests FROM public.notify_digests d WHERE d.state = 'open';
  SELECT pg_catalog.count(*) INTO pending_digest_jobs FROM public.delivery_jobs j
    WHERE j.digest_due_at IS NOT NULL AND j.done_at IS NULL;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_digest_backlog() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_digest_backlog() TO pulsus_app;
