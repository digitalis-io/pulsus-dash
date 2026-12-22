-- +goose Up
-- The delivery record of a contact point (#765, T16-016, T11 §4.6): the outcome trigger also counts
-- each finished notification in its hour (notification_hour_counts, kept 8 days by the daily prune)
-- and keeps each integration's latest failure and whether its last message failed. counts_since is
-- when the counts of a contact point begin: this migration for the ones that exist, its creation
-- for a new one. now() is stable, so both tables change in their metadata only (T11-012, T11-013,
-- T11-014). A schema-42 binary serves this schema: it names its columns and fires this trigger.
-- There is no Down section (T11-012); the reverse restores migration 41's function, then drops the
-- table and the columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

CREATE TABLE notification_hour_counts (org_id uuid NOT NULL, contact_point_id uuid NOT NULL,
  hour timestamptz NOT NULL, integration_uid text NOT NULL,
  sent bigint NOT NULL DEFAULT 0, failed bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, contact_point_id, hour, integration_uid));
ALTER TABLE notification_hour_counts ENABLE ROW LEVEL SECURITY;  ALTER TABLE notification_hour_counts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notification_hour_counts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_hour_counts TO pulsus_app;

ALTER TABLE pipeline_integration_health
  ADD COLUMN last_failed boolean NOT NULL DEFAULT false, ADD COLUMN last_failed_at timestamptz,
  ADD COLUMN last_failed_kind text, ADD COLUMN last_failed_class text, ADD COLUMN last_failed_status bigint,
  ADD COLUMN last_failed_reason text;
ALTER TABLE contact_points ADD COLUMN counts_since timestamptz NOT NULL DEFAULT now();

-- +goose StatementBegin
-- Migration 41's outcome, and the delivery record (#765). The texts compared here are the worker's
-- constants (internal/notify/run.go); TestOutcomeTriggerTexts pins them.
CREATE OR REPLACE FUNCTION public.pulsus_integration_outcome() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  result text;
  n bigint;
  unknown boolean;
  counted text;     -- what the hour counts: delivered, failed or nothing
  paused boolean;   -- held for a paused rule until its lifetime ended
  edited boolean;   -- ended by an edit of the contact point
  unsent boolean;   -- never sent within its lifetime
  a record;         -- its last attempt since the job was enqueued
  f_class text;
  f_status bigint;
  f_reason text;
BEGIN
  IF NEW.status = 'delivered' THEN
    result := 'delivered';
  ELSIF NEW.status = 'failed' OR (NEW.status = 'expired' AND NEW.attempt >= 1) THEN
    result := 'failed';
  END IF;
  -- A job superseded by a newer one of its lane counts no outcome unless it had a known failed
  -- attempt (sent, not lost, not refused before the wire) and no newer job of its lane was
  -- delivered: an old failure never counts after a newer success.
  IF NEW.status = 'expired' AND (NEW.last_error = 'superseded: receiver changed' OR (NEW.last_error = 'superseded: newer notification'
       AND (NEW.attempt - NEW.lost_resends - NEW.not_sent_attempts <= 0
         OR EXISTS (SELECT 1 FROM public.delivery_jobs n WHERE n.org_id = NEW.org_id AND n.order_key = NEW.order_key
           AND n.order_seq > NEW.order_seq AND n.status = 'delivered')))) THEN
    result := NULL;
  END IF;
  -- Counted once per job (#765): as the outcome, and an unsent expiry as failed, unless a newer job
  -- replaced it or its rule was paused. One an edit ended is counted, but leaves the mark.
  unsent := coalesce(NEW.last_error, '') = 'not sent within delivery lifetime';
  paused := NEW.status = 'expired' AND unsent AND coalesce(OLD.last_error, '') = 'rule paused';
  counted := CASE WHEN paused THEN NULL ELSE coalesce(result, CASE WHEN NEW.status = 'expired'
    AND coalesce(NEW.last_error, '') NOT LIKE 'superseded: %' THEN 'failed' END) END;
  edited := NEW.status = 'failed' AND coalesce(NEW.last_error, '') IN ('contact point deleted', 'integration removed',
    'integration disabled', 'integration kind changed');
  IF result IS NOT NULL THEN
    INSERT INTO public.pipeline_integration_outcomes (org_id, job_id, contact_point_id, integration_uid, at, outcome)
      VALUES (NEW.org_id, NEW.id, NEW.contact_point_id, NEW.integration_uid, NEW.done_at, result)
      ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN
      INSERT INTO public.pipeline_integration_health AS h (org_id, contact_point_id, integration_uid, consecutive_failures)
        VALUES (NEW.org_id, NEW.contact_point_id, NEW.integration_uid, CASE WHEN result = 'delivered' THEN 0 ELSE 1 END)
        ON CONFLICT (org_id, contact_point_id, integration_uid) DO UPDATE
        SET consecutive_failures = CASE WHEN result = 'delivered' THEN 0 ELSE h.consecutive_failures + 1 END;
    END IF;
  END IF;
  IF counted = 'failed' THEN
    SELECT d.status, d.error_class, d.response_code, d.reason, d.error INTO a FROM public.notification_deliveries d
     WHERE d.org_id = NEW.org_id AND d.job_id = NEW.id AND d.attempt >= 1 AND d.at >= NEW.created_at
     -- a replaced job failed by its last try, not by one refused before the wire
     ORDER BY coalesce(NEW.last_error LIKE 'superseded: %' AND d.error_class = 'not_sent', false), d.attempt DESC LIMIT 1;
    IF NEW.token_attempts > OLD.token_attempts OR (unsent AND OLD.last_error LIKE 'send failed: token endpoint %') THEN
      -- its credential request failed
      f_class := NEW.token_class;
      f_reason := NEW.token_reason;
    ELSIF unsent AND OLD.last_error IN ('secret store unavailable', 'redaction policy unavailable',
        'notification could not be prepared') THEN
      -- what kept it from being sent
      f_class := 'not_sent';
      f_reason := OLD.last_error;
    ELSIF NEW.status = 'expired' AND a.status IN ('unknown', 'in_flight') THEN
      f_class := 'unknown';
      f_reason := 'outcome_unknown';
    ELSIF a.error_class <> 'not_sent' AND (NEW.status = 'expired' OR a.error = NEW.last_error) THEN
      -- its last attempt's answer
      f_class := a.error_class;
      f_status := a.response_code;
      f_reason := a.reason;
    ELSE
      f_class := 'not_sent';
      f_reason := NEW.last_error;
    END IF;
    INSERT INTO public.pipeline_integration_health AS h (org_id, contact_point_id, integration_uid, consecutive_failures,
        last_failed_at, last_failed_kind, last_failed_class, last_failed_status, last_failed_reason)
      VALUES (NEW.org_id, NEW.contact_point_id, NEW.integration_uid, 0, NEW.done_at, NEW.integration_kind, f_class, f_status, f_reason)
      ON CONFLICT (org_id, contact_point_id, integration_uid) DO UPDATE
      SET last_failed_at = EXCLUDED.last_failed_at, last_failed_kind = EXCLUDED.last_failed_kind,
        last_failed_class = EXCLUDED.last_failed_class, last_failed_status = EXCLUDED.last_failed_status,
        last_failed_reason = EXCLUDED.last_failed_reason,
        -- a job that an edit ended does not renew a mark that aged out or was another kind's
        last_failed = coalesce(h.last_failed AND h.last_failed_kind = EXCLUDED.last_failed_kind
          AND pg_catalog.date_trunc('hour', h.last_failed_at, 'UTC') >= pg_catalog.now() - interval '7 days', false)
      WHERE h.last_failed_at IS NULL OR h.last_failed_at <= EXCLUDED.last_failed_at;
  END IF;
  IF counted IS NOT NULL THEN
    -- The health row exists by now and is locked before the hour's row, on every path. It is written
    -- only when the mark changes: every worker of the integration waits for it.
    IF NOT edited THEN
      UPDATE public.pipeline_integration_health SET last_failed = (counted = 'failed')
       WHERE org_id = NEW.org_id AND contact_point_id = NEW.contact_point_id AND integration_uid = NEW.integration_uid
         AND last_failed IS DISTINCT FROM (counted = 'failed');
    END IF;
    INSERT INTO public.notification_hour_counts AS c (org_id, contact_point_id, hour, integration_uid, sent, failed)
      VALUES (NEW.org_id, NEW.contact_point_id, pg_catalog.date_trunc('hour', NEW.done_at, 'UTC'), NEW.integration_uid,
        (counted = 'delivered')::int, (counted = 'failed')::int)
      ON CONFLICT (org_id, contact_point_id, hour, integration_uid) DO UPDATE
      SET sent = c.sent + EXCLUDED.sent, failed = c.failed + EXCLUDED.failed;
  END IF;
  unknown := NEW.status <> 'delivered' AND (NEW.lost_resends > 0 OR (NEW.status = 'expired' AND NEW.attempt >= 1));
  -- A delivered meta body that carries fewer alerts than the job (an older worker applied a
  -- maxAlerts lowered after the enqueue): no member is known delivered. An unreadable body too.
  IF NEW.status = 'delivered' AND NEW.integration_kind = 'webhook' AND NEW.payload->>'groupKey' = '@meta'
     AND EXISTS (SELECT 1 FROM public.pipeline_lanes l WHERE l.org_id = NEW.org_id AND l.job_id = NEW.id) THEN
    BEGIN
      unknown := pg_catalog.jsonb_array_length(pg_catalog.convert_from(NEW.body, 'UTF8')::jsonb -> 'alerts')
        < pg_catalog.jsonb_array_length(NEW.payload -> 'alerts');
    EXCEPTION WHEN OTHERS THEN
      unknown := true;
    END;
    unknown := coalesce(unknown, true);
  END IF;
  UPDATE public.pipeline_lanes SET job_outcome = NEW.status, job_done_at = NEW.done_at, job_unknown = unknown
   WHERE org_id = NEW.org_id AND job_id = NEW.id;
  RETURN NULL;
END $$;

-- +goose StatementEnd
