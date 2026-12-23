-- +goose Up
-- A contact point is held only by the policy versions that can still send (#771, T11 §4.6). A
-- dispatcher goes from the version in use straight to the newest, so with no dispatcher at work a
-- version in between holds nothing. Three functions and a new body of a trigger function: metadata
-- only (T11-012, T11-013). The schema-43 binary serves the schema: its deletes pass the same trigger,
-- and its dispatcher stamps its term (flush_progress_token), which the trigger reads.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- +goose StatementBegin
-- Whether the live alerting leader's dispatcher has worked for the organisation in this term. Its
-- first write of a term stamps the lease's token, in the transaction in which it first aims at a
-- newer version; that aim is only in its memory.
CREATE FUNCTION public.pulsus_dispatching(org uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM public.job_leases l JOIN public.dispatch_state s ON s.flush_progress_token = l.fencing
    WHERE l.job_key = 'alerting/leader' AND l.expires_at > clock_timestamp() AND s.org_id = org)
$$;
-- +goose StatementEnd
GRANT EXECUTE ON FUNCTION public.pulsus_dispatching(uuid) TO pulsus_app;

-- +goose StatementBegin
-- Whether no dispatcher works for the organisation, now and until this transaction ends. Every
-- write of the leader holds the lease's row FOR SHARE, so the lock waits for the ones under way and
-- keeps out the next. It gives up when one wait lasts 500 ms (such a write may wait for a contact
-- point that this transaction holds): then a dispatcher may be at work. Writes that overlap can make
-- it wait several times, so a caller sets a statement_timeout. The rest of the transaction is bounded
-- here, for every caller, as a write of the leader is: it holds back the lease's renewal, so when its
-- client stalls or is gone Postgres ends it after 2 s.
CREATE FUNCTION public.pulsus_dispatch_idle(org uuid) RETURNS boolean
  LANGUAGE plpgsql SET search_path = pg_catalog, public SET lock_timeout = '500ms' AS $$
BEGIN
  IF public.pulsus_dispatching(org) THEN
    RETURN false;
  END IF;
  BEGIN
    PERFORM 1 FROM public.job_leases l WHERE l.job_key = 'alerting/leader' FOR NO KEY UPDATE;
  EXCEPTION WHEN lock_not_available THEN
    RETURN false;
  END;
  PERFORM set_config('statement_timeout', '2s', true), set_config('idle_in_transaction_session_timeout', '2s', true);
  RETURN NOT public.pulsus_dispatching(org);
END $$;
-- +goose StatementEnd
GRANT EXECUTE ON FUNCTION public.pulsus_dispatch_idle(uuid) TO pulsus_app;

-- +goose StatementBegin
-- Whether anything goes by the policy version in use: an alert's event that no dispatcher has read
-- (heartbeats and what people did are not routed), or a notification group. Without either, the switch
-- to the newest version changes nothing but the version. alert_events_pending serves it.
CREATE FUNCTION public.pulsus_policy_waits(org uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM public.alert_events e WHERE e.org_id = org AND e.consumed_at IS NULL AND e.rule_id IS NOT NULL
      AND e.kind IN ('transition', 'flag') AND coalesce(e.body->'actor', 'null'::jsonb) = 'null'::jsonb)
    OR EXISTS (SELECT 1 FROM public.notify_groups g WHERE g.org_id = org)
$$;
-- +goose StatementEnd
GRANT EXECUTE ON FUNCTION public.pulsus_policy_waits(uuid) TO pulsus_app;

-- +goose StatementBegin
-- Migration 37's in-use check. A version older than the newest that names the contact point holds it
-- while a dispatcher may be at work (it may aim at that version), and otherwise only when it is the
-- one in use or the target of a switch that has begun.
CREATE OR REPLACE FUNCTION public.pulsus_contact_in_use() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  naming bigint[];
  newest bigint;
  held boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pulsus.routing:' || NEW.org_id::text, 0));
  SELECT max(p.version), array_agg(p.version) FILTER (WHERE jsonb_path_exists(p.tree, 'strict $.**.receiver ? (@ == $u)',
      jsonb_build_object('u', NEW.uid))) INTO newest, naming
    FROM public.notification_policies p WHERE p.org_id = NEW.org_id
     AND p.version >= COALESCE((SELECT s.policy_version FROM public.dispatch_state s WHERE s.org_id = NEW.org_id), 0);
  IF naming IS NOT NULL THEN
    held := newest = ANY (naming) OR NOT public.pulsus_dispatch_idle(NEW.org_id);
    IF NOT held THEN
      -- Read again: a write that the lock waited for may have changed them.
      held := EXISTS (SELECT 1 FROM public.dispatch_state s WHERE s.org_id = NEW.org_id
        AND (s.policy_version = ANY (naming) OR s.cut_target = ANY (naming)));
    END IF;
  END IF;
  IF held OR EXISTS (SELECT 1 FROM public.notify_groups g WHERE g.org_id = NEW.org_id
                     AND g.receiver_ref IN (NEW.uid, '@owner:' || NEW.uid)) THEN
    RAISE EXCEPTION 'contact point % is in use by a notification policy', NEW.uid USING ERRCODE = 'PD409';
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
