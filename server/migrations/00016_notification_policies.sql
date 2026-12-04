-- +goose Up
-- Notification policy routing (#575, T11 §4.6, T16 §4.8, ADR-0077): the versioned policy tree of
-- each organisation, the routed version and boundary the dispatcher switched to, the receiver
-- reference, group labels and first-decision flag of a routed group, the routes placing an
-- episode's copy, and a contact point's receiver revision. One new table, nullable or constant-
-- default columns, one NOT NULL dropped, three functions and their triggers: metadata only, no
-- rewrite and no backfill (T11-012, T11-013). The routed dispatcher's index notify_alerts_key is not
-- built here: `migrate` builds it concurrently after the migrations (T11-013's 2026-12-04 note), so
-- this transaction holds its locks only briefly and a schema-15 binary stays within its window. A
-- schema-15 binary serves this schema: it never reads the new
-- columns; once an organisation saves a policy, the guard trigger refuses its dispatcher's writes
-- for that organisation (it would route by the interim route), and the in-use trigger refuses its
-- deletion of a contact point a policy names. There is no Down section (T11-012); to roll back,
-- follow docs/server/database.md "Rolling back migration 16" (before and after the first save).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- One row per saved version; the head is the highest. tree is the API's JSON as written (route
-- ids are computed, never stored). Versions below min(head − 99, the routed version) are pruned
-- by the save.
CREATE TABLE notification_policies (org_id uuid NOT NULL REFERENCES orgs (id),
  version bigint NOT NULL CHECK (version >= 1),
  tree jsonb NOT NULL CHECK (octet_length(tree::text) <= 2097152),
  created_at timestamptz NOT NULL DEFAULT now(), created_by_kind text NOT NULL, created_by uuid,
  PRIMARY KEY (org_id, version));
ALTER TABLE notification_policies ENABLE ROW LEVEL SECURITY;  ALTER TABLE notification_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notification_policies USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, DELETE ON notification_policies TO pulsus_app;

-- The version the dispatcher routes by (0: the interim route) and the boundary B it switched at.
ALTER TABLE dispatch_state ADD COLUMN policy_version bigint NOT NULL DEFAULT 0, ADD COLUMN switched_at timestamptz;
-- A routed group: rule_id NULL, its receiver reference (a contact point uid, or @default; NULL on
-- a legacy group reads @default), its group labels, the explicit receiver's revision of its last
-- decision, the held rules when its cutoff was taken, the deadline that cutoff was taken for (a
-- deferred deadline is decided before the next is computed), and decided = false until its first
-- decision.
-- Dropping NOT NULL breaks no client: a schema-15 binary only writes rule_id, and the guard
-- refuses its writes to a routed organisation, the only one with NULLs.
-- squawk-ignore ban-drop-not-null
ALTER TABLE notify_groups ALTER COLUMN rule_id DROP NOT NULL,
  ADD COLUMN receiver_ref text, ADD COLUMN group_labels jsonb, ADD COLUMN receiver_revision bigint,
  ADD COLUMN cutoff_holds uuid[], ADD COLUMN cutoff_deadline timestamptz, ADD COLUMN decided boolean NOT NULL DEFAULT true;
-- Every route of the routed version placing this copy (R3-1); NULL on a legacy copy. The CHECK is
-- added NOT VALID (no scan under this transaction's locks) and enforced on new writes at once;
-- `migrate` validates it afterwards in its own transaction (SHARE UPDATE EXCLUSIVE).
ALTER TABLE notify_alerts ADD COLUMN route_ids text[];
ALTER TABLE notify_alerts ADD CONSTRAINT notify_alerts_route_ids_check
  CHECK (route_ids IS NULL OR cardinality(route_ids) >= 1) NOT VALID;
-- Bumped by pulsus_receiver_revision: an explicit receiver's lineages are retired when it changes.
ALTER TABLE contact_points ADD COLUMN receiver_revision bigint NOT NULL DEFAULT 0;

-- +goose StatementBegin
-- An update of deleted_at or of the integrations' (uid, disabled) list bumps the contact point's
-- receiver revision; is_default does not (an explicit reference names the contact point, not the
-- default). Runs as the invoker, for every writer's update, a schema-15 binary's included.
CREATE FUNCTION pulsus_receiver_revision() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
     OR (SELECT COALESCE(jsonb_agg(jsonb_build_array(x.e->'uid', COALESCE(x.e->'disabled', 'false'::jsonb)) ORDER BY x.n), '[]'::jsonb)
           FROM jsonb_array_elements(OLD.integrations) WITH ORDINALITY AS x(e, n))
        IS DISTINCT FROM
        (SELECT COALESCE(jsonb_agg(jsonb_build_array(x.e->'uid', COALESCE(x.e->'disabled', 'false'::jsonb)) ORDER BY x.n), '[]'::jsonb)
           FROM jsonb_array_elements(NEW.integrations) WITH ORDINALITY AS x(e, n)) THEN
    NEW.receiver_revision := OLD.receiver_revision + 1;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER contact_points_receiver_revision BEFORE UPDATE ON contact_points
  FOR EACH ROW EXECUTE FUNCTION pulsus_receiver_revision();

-- +goose StatementBegin
-- A contact point being deleted (deleted_at becomes set) that a policy version in [the routed
-- version, the head] or a group's receiver reference names refuses the delete with SQLSTATE
-- PD409, whichever binary deletes it. It first takes the organisation's routing lock, the lock a
-- policy save holds, so a delete and a save naming the contact point serialise.
CREATE FUNCTION pulsus_contact_in_use() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  routed bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pulsus.routing:' || NEW.org_id::text, 0));
  SELECT COALESCE((SELECT s.policy_version FROM public.dispatch_state s WHERE s.org_id = NEW.org_id), 0) INTO routed;
  IF EXISTS (SELECT 1 FROM public.notification_policies p WHERE p.org_id = NEW.org_id AND p.version >= routed
             AND jsonb_path_exists(p.tree, 'strict $.**.receiver ? (@ == $u)', jsonb_build_object('u', NEW.uid)))
     OR EXISTS (SELECT 1 FROM public.notify_groups g WHERE g.org_id = NEW.org_id AND g.receiver_ref = NEW.uid) THEN
    RAISE EXCEPTION 'contact point % is in use by a notification policy', NEW.uid USING ERRCODE = 'PD409';
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER contact_points_in_use BEFORE UPDATE OF deleted_at ON contact_points
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION pulsus_contact_in_use();

-- +goose StatementBegin
-- The dispatcher of this release marks each of its write transactions
-- (set_config('pulsus.dispatcher', '2', true)); any other write to the dispatcher's state of an
-- organisation that has saved a policy fails (P0001): a schema-15 leader, which routes by the
-- interim route only, then changes nothing of that organisation (N2), its retention included. An
-- unmarked write first takes the organisation's routing lock in shared mode for the rest of its
-- transaction: the first save holds it exclusively, so a write committing after the save has seen
-- the policy, and the save waits for a write that passed the check. Runs as the invoker.
CREATE FUNCTION pulsus_dispatch_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  org uuid;
BEGIN
  IF current_setting('pulsus.dispatcher', true) IS DISTINCT FROM '2' THEN
    IF TG_OP = 'DELETE' THEN
      org := OLD.org_id;
    ELSE
      org := NEW.org_id;
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('pulsus.routing:' || org::text, 0));
    IF EXISTS (SELECT 1 FROM public.notification_policies p WHERE p.org_id = org) THEN
      RAISE EXCEPTION 'the dispatcher of an earlier release cannot write a routed organisation''s state' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER notify_groups_dispatch_guard BEFORE INSERT OR UPDATE OR DELETE ON notify_groups
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();
CREATE TRIGGER notify_alerts_dispatch_guard BEFORE INSERT OR UPDATE OR DELETE ON notify_alerts
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();
CREATE TRIGGER nflog_lineages_dispatch_guard BEFORE INSERT OR UPDATE OR DELETE ON nflog_lineages
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();
CREATE TRIGGER nflog_dispatch_guard BEFORE INSERT OR UPDATE OR DELETE ON nflog
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();
CREATE TRIGGER dispatch_state_dispatch_guard BEFORE INSERT OR UPDATE OR DELETE ON dispatch_state
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();
CREATE TRIGGER alert_events_dispatch_guard BEFORE UPDATE OF consumed_at ON alert_events
  FOR EACH ROW WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL) EXECUTE FUNCTION pulsus_dispatch_guard();
-- The retention run's deletes: consumed events and settled pause spans.
CREATE TRIGGER alert_events_dispatch_guard_delete BEFORE DELETE ON alert_events
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();
CREATE TRIGGER rule_pause_spans_dispatch_guard BEFORE DELETE ON rule_pause_spans
  FOR EACH ROW EXECUTE FUNCTION pulsus_dispatch_guard();

-- A delivery job whose payload carries pauseCheckRules (a routed decision, #575) is marked
-- semantics = 2 at enqueue: a schema-15 worker would pause-check every rule of its alerts and hold
-- a held member's group back, so only a worker of this release claims it. The constant default
-- keeps the add metadata only; the schema-15 enqueue leaves 0.
-- squawk-ignore prefer-bigint-over-smallint
ALTER TABLE delivery_jobs ADD COLUMN semantics smallint NOT NULL DEFAULT 0;

-- +goose StatementBegin
-- A claim (claim_token moving) of a semantics-2 job by a session that is not this release's
-- worker (set_config('pulsus.worker', '2', true) in its claim transaction) skips the row: the
-- previous release's claim statement simply does not get it, and goes on with its other jobs.
CREATE FUNCTION pulsus_delivery_claim_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF current_setting('pulsus.worker', true) IS DISTINCT FROM '2' THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER delivery_jobs_claim_guard BEFORE UPDATE OF claim_token ON delivery_jobs
  FOR EACH ROW WHEN (NEW.semantics >= 2 AND NEW.claim_token IS DISTINCT FROM OLD.claim_token)
  EXECUTE FUNCTION pulsus_delivery_claim_guard();
