-- +goose Up
-- Silences (ALR-077, ALR-078, ADR-0098, T11 §4.6): what a silence matches and why, its windows as exact instants, and
-- which alerts it muted when. With them the marks that the dispatcher and the delivery worker need to hold a message
-- back, to tell the alert again and to let new alerts go first. Expand only (T11-012): three empty tables, nullable
-- columns, one with a constant default, two CHECKs that allow one more value each; no row is read or rewritten. A
-- schema-52 binary serves this schema: it names its columns, never sets the new ones, and writes only the old values.
-- migrate builds the indexes on the tables that hold rows, and validates the CHECKs, afterwards and without holding a
-- writer up (T11-013: notify_alerts_open, notify_groups_look, delivery_jobs_claim). There is no Down section (T11-012); the
-- reverse drops the tables, the trigger's function and the columns, and restores the two CHECKs.
SET LOCAL lock_timeout = '1200ms';
SET LOCAL statement_timeout = '1min';

-- +goose StatementBegin
-- The locks in one go, as in migration 52: the dispatcher and the workers take these tables in different orders, so nothing
-- may wait here while it holds one. It waits for the first alone, up to 1.2 s, takes the others only if they are free, and
-- otherwise lets go of all and tries again. After it nothing below waits.
DO $$
BEGIN
  FOR i IN 1..35 LOOP
    BEGIN
      LOCK TABLE public.delivery_jobs IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE public.notify_groups, public.notify_alerts, public.nflog, public.notify_digests IN ACCESS EXCLUSIVE MODE NOWAIT;
      LOCK TABLE public.orgs IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF i = 35 THEN
        RAISE;
      END IF;
    END;
    PERFORM pg_catalog.pg_sleep(0.2);
  END LOOP;
END $$;
-- +goose StatementEnd

-- scope and schedule are as they were sent. alert_keys are what scope.alerts stands for (rule id ‖ labels hash), resolved
-- at the save. ended_at: ended by hand, the whole of it. wake_pending: the leader has yet to look at the groups it mutes.
CREATE TABLE silences (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  uid text NOT NULL CHECK (uid ~ '^[a-z0-9-]{1,40}$'), etag bigint NOT NULL DEFAULT 1,
  scope jsonb NOT NULL, schedule jsonb NOT NULL, alert_keys bytea[] NOT NULL DEFAULT '{}',
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  last_end timestamptz NOT NULL,
  created_at timestamptz NOT NULL, created_by_kind text NOT NULL, created_by uuid,
  updated_at timestamptz NOT NULL, updated_by_kind text NOT NULL, updated_by uuid,
  ended_at timestamptz, ended_by_kind text, ended_by uuid,
  wake_pending boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE INDEX silences_last_end ON silences (org_id, last_end);
CREATE INDEX silences_wake ON silences (org_id) WHERE wake_pending;

-- A window holds from starts_at until before ends_at. planned_end is set only on one that was ended by hand: the end it
-- would have had. No later change of the silence rewrites such a row or starts a window before that end.
CREATE TABLE silence_windows (org_id uuid NOT NULL, silence_id uuid NOT NULL,
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, CHECK (ends_at >= starts_at),
  planned_end timestamptz CHECK (planned_end >= ends_at), ended_by_kind text, ended_by uuid,
  PRIMARY KEY (org_id, silence_id, starts_at),
  FOREIGN KEY (org_id, silence_id) REFERENCES silences (org_id, id) ON DELETE CASCADE);
CREATE INDEX silence_windows_ends ON silence_windows (org_id, ends_at);

-- What people see, never what a decision reads: one row per alert (its run as the dispatcher knows it), silence and span.
CREATE TABLE silenced_alerts (org_id uuid NOT NULL, rule_id uuid NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8), starts_at timestamptz NOT NULL,
  state text NOT NULL, silence_id uuid NOT NULL, muted_from timestamptz NOT NULL, muted_to timestamptz,
  PRIMARY KEY (org_id, rule_id, labels_hash, silence_id, starts_at, state, muted_from),
  FOREIGN KEY (org_id, silence_id) REFERENCES silences (org_id, id));
CREATE INDEX silenced_alerts_open ON silenced_alerts (org_id, rule_id, labels_hash) WHERE muted_to IS NULL;
CREATE INDEX silenced_alerts_silence ON silenced_alerts (org_id, silence_id, muted_from);

-- RLS template (T11-003).
ALTER TABLE silences ENABLE ROW LEVEL SECURITY;  ALTER TABLE silences FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON silences USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE silence_windows ENABLE ROW LEVEL SECURITY;  ALTER TABLE silence_windows FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON silence_windows USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE silenced_alerts ENABLE ROW LEVEL SECURITY;  ALTER TABLE silenced_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON silenced_alerts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON silences, silence_windows, silenced_alerts TO pulsus_app;

-- +goose StatementBegin
-- The alert feed's notice "org:rule:labels_hash hex" of migration 23, for a mark that begins or ends: the instance itself
-- doesn't change. Runs as the invoker.
CREATE FUNCTION public.pulsus_silenced_alert_notify() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  PERFORM pg_catalog.pg_notify('dash_alert_feed', NEW.org_id::text || ':' || NEW.rule_id::text || ':' || pg_catalog.encode(NEW.labels_hash, 'hex'));
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER silenced_alerts_feed AFTER INSERT ON silenced_alerts
  FOR EACH ROW EXECUTE FUNCTION public.pulsus_silenced_alert_notify();
CREATE TRIGGER silenced_alerts_feed_update AFTER UPDATE OF muted_to ON silenced_alerts FOR EACH ROW
  WHEN (OLD.muted_to IS DISTINCT FROM NEW.muted_to) EXECUTE FUNCTION public.pulsus_silenced_alert_notify();

-- muted_by: 'silence:<id>' or 'quiet:<route id>' while the copy is muted, and until it is told again. unmuted_at: when a
-- message told it after a mute.
ALTER TABLE notify_alerts ADD COLUMN muted_by text, ADD COLUMN unmuted_at timestamptz;
-- look_at: when to ask whether a mute has gone (NULL: none here); muted_by: the silences that mute here; regular_at:
-- the regular deadline, kept while the decision of a look is under way.
ALTER TABLE notify_groups ADD COLUMN look_at timestamptz, ADD COLUMN muted_by uuid[], ADD COLUMN regular_at timestamptz;
-- after_mute: the message tells only alerts that come out of a mute, so those of new alerts go first.
ALTER TABLE delivery_jobs ADD COLUMN after_mute boolean NOT NULL DEFAULT false;

-- Each is replaced in the same transaction by one that allows more.
-- squawk-ignore ban-drop-constraint
ALTER TABLE notify_digests DROP CONSTRAINT notify_digests_cause_check;
ALTER TABLE notify_digests ADD CONSTRAINT notify_digests_cause_check
  CHECK (cause IN ('rate_limit','schedule','after_mute')) NOT VALID;
-- squawk-ignore ban-drop-constraint
ALTER TABLE nflog DROP CONSTRAINT nflog_reason_check;
ALTER TABLE nflog ADD CONSTRAINT nflog_reason_check
  CHECK (reason IN ('first','new_alerts','some_resolved','all_resolved','repeat','reset','unmuted')) NOT VALID;
