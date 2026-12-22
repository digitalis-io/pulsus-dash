-- +goose Up
-- The send order of ordered integrations (#754, T16 §4.9, T11 §4.6): a delivery job of a kind
-- whose notifier is ordered (pagerduty) carries its order lane (SHA-256 of the contact point, the
-- integration uid and the lineage's thread) and a sequence number taken while the dispatcher holds
-- the group's lock, so the number follows the flushes' order. At its mark, under the lane's
-- advisory lock, a job is superseded when a newer job of its lane exists, and held while an earlier
-- one is in flight. Two nullable columns without a default and one new sequence (T11-014), and an
-- index built on the new all-NULL column. The outcome function is replaced so a superseded job
-- counts no health outcome unless it had a known failed attempt. A schema-40 binary serves this schema: it never writes the columns
-- (its jobs are unordered) and fails pagerduty jobs as an unsupported kind. There is no Down
-- section (T11-012); the reverse drops the index, the columns and the sequence and restores
-- migration 37's function.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- One value per ordered job, taken in the dispatcher's flush under the group's lock. It holds no
-- tenant data and is never reset.
CREATE SEQUENCE delivery_order_seq AS bigint;
GRANT USAGE ON SEQUENCE delivery_order_seq TO pulsus_app;

-- order_key: the job's order lane (NULL: unordered, every other kind and every older writer's
-- job); order_seq: its place in the lane.
ALTER TABLE delivery_jobs ADD COLUMN order_key bytea, ADD COLUMN order_seq bigint;
-- New all-NULL columns: the index is built on no row.
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX delivery_jobs_order ON delivery_jobs (org_id, order_key, order_seq) WHERE order_key IS NOT NULL;

-- +goose StatementBegin
-- Migration 37's outcome, with no outcome either for a job a newer notification of its order lane
-- superseded before any known failed attempt (#754): the newer one carries the outcome. One that
-- failed an attempt first counts that failure, unless a newer job of its lane was delivered.
CREATE OR REPLACE FUNCTION public.pulsus_integration_outcome() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  result text;
  n bigint;
  unknown boolean;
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
