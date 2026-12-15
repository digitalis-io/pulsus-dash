-- +goose Up
-- Owner-of-origin routing (#703 part 1, T16 §4.8.2, T11 §4.6, ADR-0083): an owner group's recorded
-- contact point uid and the entity fixed at its first page; a lineage's supersede (an owner
-- change); the owner jobs' and members' lineage; the gated rows' due time and absolute expiry; the
-- roll barrier (a trigger every writer's INSERT and UPDATE of delivery_jobs passes); the in-use
-- check of an owner group's fallback; no health outcome for a superseded job. Metadata, one new
-- trigger and two functions replaced (T11-012): nullable columns, no backfill and no rewrite.
--
-- The gated-row invariant: a row with lineage_id or gate_due_at set (on INSERT also a digest job
-- with an owner member) has due_at 'infinity' and send_at and digest_due_at NULL, so neither of a
-- schema-36 worker's claim branches (coalesce(send_at, due_at); digest_due_at) selects it; any
-- finite due written by any binary moves into gate_due_at (the earliest). A schema-36 binary serves
-- this schema: it never claims owner work (its wakes, retries, holds and upserts of a gated row
-- pass the trigger), its leader refuses an owner tree (its strict parser) and a digest it flushes
-- holding an owner member is gated. Owner work waits for a schema-37 worker at most until
-- gate_expires_at (enqueue + lifetime, the roll's time included), then expires unsent.
--
-- The indexes on the new columns are follow-ups built concurrently by migrate. There is no Down
-- section (T11-012); the reverse drops the trigger, its function and the columns and restores
-- migration 17's pulsus_contact_in_use and migration 19's pulsus_integration_outcome.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- effective_ref: the contact point uid an owner group's last deadline used; routing_entity_key:
-- the entity fixed at its first page ('' none).
ALTER TABLE notify_groups ADD COLUMN effective_ref text, ADD COLUMN routing_entity_key text;
-- Set only by an owner change, in the deadline's fenced transaction.
ALTER TABLE nflog_lineages ADD COLUMN superseded_at timestamptz;
-- Owner work only (an @owner: group's lineage); null on every other row.
ALTER TABLE delivery_jobs ADD COLUMN lineage_id uuid, ADD COLUMN gate_due_at timestamptz,
  ADD COLUMN gate_expires_at timestamptz;
ALTER TABLE notify_digest_members ADD COLUMN lineage_id uuid;

-- +goose StatementBegin
-- The roll barrier on every INSERT and UPDATE of delivery_jobs, by any binary (see the header).
-- Runs as the invoker, inside the writer's organisation-bound transaction.
CREATE FUNCTION pulsus_gate_owner_job() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.lineage_id IS NOT NULL OR NEW.gate_due_at IS NOT NULL OR (TG_OP = 'INSERT'
       AND NEW.digest_due_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.notify_digests d
         JOIN public.notify_digest_members m ON m.org_id = d.org_id AND m.digest_id = d.id
         WHERE d.org_id = NEW.org_id AND d.job_id = NEW.id AND m.lineage_id IS NOT NULL)) THEN
    NEW.gate_due_at := least(NEW.gate_due_at,
      CASE WHEN isfinite(NEW.due_at) THEN NEW.due_at END, NEW.send_at, NEW.digest_due_at);
    NEW.due_at := 'infinity';
    NEW.send_at := NULL;
    NEW.digest_due_at := NULL;
    IF TG_OP = 'INSERT' THEN
      -- Absolute: enqueue + lifetime, the roll's time included.
      NEW.gate_expires_at := CASE WHEN isfinite(NEW.expires_at) THEN NEW.expires_at ELSE now() + NEW.digest_lifetime END;
    END IF;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER delivery_jobs_gate_owner BEFORE INSERT OR UPDATE ON delivery_jobs
  FOR EACH ROW EXECUTE FUNCTION pulsus_gate_owner_job();

-- +goose StatementBegin
-- Migration 17's in-use check, also for an owner group whose fallback is the contact point
-- (receiver_ref '@owner:' || uid).
CREATE OR REPLACE FUNCTION public.pulsus_contact_in_use() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  routed bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pulsus.routing:' || NEW.org_id::text, 0));
  SELECT COALESCE((SELECT s.policy_version FROM public.dispatch_state s WHERE s.org_id = NEW.org_id), 0) INTO routed;
  IF EXISTS (SELECT 1 FROM public.notification_policies p WHERE p.org_id = NEW.org_id AND p.version >= routed
             AND jsonb_path_exists(p.tree, 'strict $.**.receiver ? (@ == $u)', jsonb_build_object('u', NEW.uid)))
     OR EXISTS (SELECT 1 FROM public.notify_groups g WHERE g.org_id = NEW.org_id
                AND g.receiver_ref IN (NEW.uid, '@owner:' || NEW.uid)) THEN
    RAISE EXCEPTION 'contact point % is in use by a notification policy', NEW.uid USING ERRCODE = 'PD409';
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- Migration 19's outcome, with no outcome for a job superseded at the send gate (#703, the T16-038
-- exception): neither a delivery nor a failure of its integration.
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
  IF NEW.status = 'expired' AND NEW.last_error = 'superseded: receiver changed' THEN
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
