-- +goose Up
-- Webhook client certificates and OAuth2 client credentials (#602, ALR-055, T11 §4.6, ADR-0085):
-- the jobs' credential-request accounting (failed token requests, known-unsent receiver marks, an
-- unresolved lost receiver mark), the hiding of the jobs that need webhook_auth_v1 from sessions
-- without it, and a per-capability activation (#633's mechanism for any capability). Metadata only
-- (T11-012): constant-default and nullable columns, a new function, a new trigger, the policy
-- replaced, one new table with one row. A schema-39 binary serves this schema: it never declares
-- pulsus.caps, so RLS keeps every needs_webhook_auth job from its claims, locks and writes (it
-- never claims, updates or fails one; it may read one; its inserts succeed and are flagged), and
-- its heartbeat stamps
-- capability_activation, so no OAuth2 or client-certificate settings are saved while it is live.
-- Migration 37's pulsus_integration_outcome is unchanged: it reads lost_resends only, which counts
-- lost sends and never known-unsent ones. There is no Down section (T11-012); the reverse drops
-- the trigger, the functions, the table and the columns and restores migration 11's policy.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- needs_webhook_auth: the integration had OAuth2 or a client certificate at the enqueue (the
-- trigger) or a save switched it to them (HideAuthJobs). token_*: the last failed credential
-- request (never its text); token_attempts counts them. not_sent_attempts: receiver marks refused
-- before the wire (ADR-0085 §4), outside max_attempts and lost_resends. receiver_unknown: a lost
-- receiver mark not yet resolved by a known receiver outcome (sticky across not_sent).
ALTER TABLE delivery_jobs ADD COLUMN needs_webhook_auth boolean NOT NULL DEFAULT false,
  ADD COLUMN token_attempts bigint NOT NULL DEFAULT 0,
  -- an HTTP status (100 to 599), never a count
  -- squawk-ignore prefer-bigint-over-int
  ADD COLUMN token_status int,
  ADD COLUMN token_class text, ADD COLUMN token_reason text,
  ADD COLUMN not_sent_attempts bigint NOT NULL DEFAULT 0,
  ADD COLUMN receiver_unknown boolean NOT NULL DEFAULT false;

-- +goose StatementBegin
-- Whether the transaction declared the capability (pulsus.caps, set transaction-locally by
-- this release's organisation binding; an older binary never sets it).
CREATE FUNCTION public.pulsus_has_cap(c text) RETURNS boolean LANGUAGE sql STABLE
  SET search_path = pg_catalog, public AS $$
  SELECT c = ANY (string_to_array(coalesce(current_setting('pulsus.caps', true), ''), ','))
$$;
-- +goose StatementEnd
GRANT EXECUTE ON FUNCTION public.pulsus_has_cap(text) TO pulsus_app;

-- Jobs that need the capability cannot be claimed, locked, updated or deleted by a session
-- without it: org_isolation (every command) adds the capability test, and SELECT ... FOR UPDATE,
-- UPDATE and DELETE apply it as a filter, so an older worker's claim, lock and writes skip such
-- rows without an error. org_read lets every session of the organisation read them (plain
-- SELECT, and the RETURNING of an older producer's insert, which must not fail: an older leader's
-- heartbeat enqueue runs inside its ingest transaction). WITH CHECK is the organisation only, so
-- an older producer's insert succeeds.
DROP POLICY org_isolation ON delivery_jobs;
CREATE POLICY org_isolation ON delivery_jobs
  USING (org_id = pulsus_org() AND (NOT needs_webhook_auth OR pulsus_has_cap('webhook_auth_v1')))
  WITH CHECK (org_id = pulsus_org());
CREATE POLICY org_read ON delivery_jobs FOR SELECT USING (org_id = pulsus_org());

-- +goose StatementBegin
-- Every producer's insert, older ones too: the contact point is read FOR SHARE, so an insert and
-- a save that switches the integration serialise (under READ COMMITTED a read blocked by a save's
-- FOR UPDATE returns the committed new row); the job needs the capability when its integration
-- has OAuth2 or a client certificate. Runs as the invoker, inside the writer's
-- organisation-bound transaction.
CREATE FUNCTION public.pulsus_flag_auth_job() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  integs jsonb;
BEGIN
  SELECT c.integrations INTO integs FROM public.contact_points c
    WHERE c.org_id = NEW.org_id AND c.id = NEW.contact_point_id FOR SHARE;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(integs, '[]'::jsonb)) AS i(v)
      WHERE i.v->>'uid' = NEW.integration_uid AND i.v->>'kind' = 'webhook'
        AND (i.v #>> '{settings,auth,kind}' = 'oauth2' OR i.v #> '{settings,tls,clientCert}' IS NOT NULL)) THEN
    NEW.needs_webhook_auth := true;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER delivery_jobs_flag_auth BEFORE INSERT ON delivery_jobs
  FOR EACH ROW EXECUTE FUNCTION pulsus_flag_auth_job();

-- The per-capability activation (#633's delivery_activation, per capability): deployment-wide
-- like members (no tenant data, no RLS). pending until first eligible; active while every live
-- member has the capability; deactivated by a heartbeat without it (in that heartbeat's
-- transaction). last_noncapable_at is the clock of the latest such heartbeat.
CREATE TABLE capability_activation (cap text PRIMARY KEY CHECK (char_length(cap) BETWEEN 1 AND 64),
  state text NOT NULL CHECK (state IN ('pending','active','deactivated')), since timestamptz NOT NULL,
  last_noncapable_at timestamptz);
-- Every members row that exists now was written by an earlier release: last_noncapable_at starts
-- at the migration's time when there is one, so an older member holds activation off for the TTL
-- plus the longest claim.
INSERT INTO capability_activation (cap, state, since, last_noncapable_at)
  SELECT 'webhook_auth_v1', 'pending', now(), CASE WHEN EXISTS (SELECT 1 FROM members) THEN now() END;
GRANT SELECT, UPDATE ON capability_activation TO pulsus_app;

-- +goose StatementBegin
-- Any binary's heartbeat, for each capability its row lacks: stamps last_noncapable_at and turns
-- active into deactivated (since = that time). The UPDATE waits for every transaction holding the
-- row FOR SHARE (every save that read it active). Runs as the invoker (pulsus_app).
CREATE FUNCTION public.pulsus_cap_noncapable_seen() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  c timestamptz := public.pulsus_activation_now();
BEGIN
  UPDATE public.capability_activation SET last_noncapable_at = c,
    since = CASE WHEN state = 'active' THEN c ELSE since END,
    state = CASE WHEN state = 'active' THEN 'deactivated' ELSE state END
  WHERE NOT (cap = ANY (NEW.capabilities));
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER members_noncapable_cap AFTER INSERT OR UPDATE ON members FOR EACH ROW
  EXECUTE FUNCTION pulsus_cap_noncapable_seen();
