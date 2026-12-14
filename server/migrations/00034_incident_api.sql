-- +goose Up
-- The incident API (#695 part 1, T16 §4.15 and §4.6.1, T11 §4.5): the incidents' ack columns and
-- the human resolve (resolved_by, set once by a resolve through the API), a guard that keeps a
-- human-resolved incident and its members as the resolve left them against any writer (this
-- release's grouper, a previous release's, or any other statement of pulsus_app), and the NOTIFY
-- triggers of the live incident feed. Metadata only (T11-012): four nullable columns, two
-- invoker functions and six triggers; no backfill, no rewrite and no new grant. A schema-33
-- binary serves this schema: it never reads the new columns, its writes fire the notifies
-- (harmless), and the guard stops its grouper from reopening or joining a human-resolved incident.
-- The feed rows' incident index is a follow-up built concurrently by migrate (T11-013). There is
-- no Down section (T11-012); the reverse drops the triggers, the functions and the four columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- acked_at and acked_by are the incident's ack (an incident ack acks no member); unacked_at is the
-- last unack; resolved_by is the human who resolved it (null: open, or resolved by the grouper).
ALTER TABLE incidents ADD COLUMN acked_at timestamptz, ADD COLUMN acked_by uuid, ADD COLUMN unacked_at timestamptz,
  ADD COLUMN resolved_by uuid;

-- +goose StatementBegin
-- The resolve guard (#695 §3.1): an update of a human-resolved incident keeps its status, its
-- resolve time and its resolver; a member of one is never inserted (the statement skips the row)
-- and never changed, moved out or moved in (the update keeps the row as it was). The resolve ends the members
-- before it sets resolved_by, so the guard never stops it. Runs as the invoker.
CREATE FUNCTION public.pulsus_incident_resolve_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME = 'incidents' THEN
    IF OLD.resolved_by IS NOT NULL THEN
      NEW.status := 'resolved';
      NEW.resolved_at := OLD.resolved_at;
      NEW.resolved_by := OLD.resolved_by;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM public.incidents i WHERE i.org_id = NEW.org_id AND i.id = NEW.incident_id AND i.resolved_by IS NOT NULL) THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;
  -- An update is refused when the row is in a human-resolved incident before or after it (a
  -- member is never moved out of one, nor into one).
  IF EXISTS (SELECT 1 FROM public.incidents i WHERE i.resolved_by IS NOT NULL
             AND ((i.org_id = OLD.org_id AND i.id = OLD.incident_id) OR (i.org_id = NEW.org_id AND i.id = NEW.incident_id))) THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER incidents_resolve_guard BEFORE UPDATE ON incidents FOR EACH ROW EXECUTE FUNCTION public.pulsus_incident_resolve_guard();
CREATE TRIGGER incident_alerts_resolve_guard BEFORE INSERT OR UPDATE ON incident_alerts FOR EACH ROW
  EXECUTE FUNCTION public.pulsus_incident_resolve_guard();

-- +goose StatementBegin
-- "org:incident id" on dash_incident_feed for every incident or member written; a member inserted
-- or changing active also notifies its instance on dash_alert_feed (the alert row's incident).
-- Postgres delivers them at COMMIT only, once per payload. Runs as the invoker.
CREATE FUNCTION public.pulsus_incident_feed_notify() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME = 'incidents' THEN
    PERFORM pg_catalog.pg_notify('dash_incident_feed', NEW.org_id::text || ':' || NEW.id::text);
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.pg_notify('dash_incident_feed', NEW.org_id::text || ':' || NEW.incident_id::text);
  IF TG_OP = 'INSERT' OR OLD.active IS DISTINCT FROM NEW.active THEN
    PERFORM pg_catalog.pg_notify('dash_alert_feed', NEW.org_id::text || ':' || NEW.rule_id::text || ':' || pg_catalog.encode(NEW.labels_hash, 'hex'));
  END IF;
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER incidents_feed AFTER INSERT ON incidents FOR EACH ROW EXECUTE FUNCTION public.pulsus_incident_feed_notify();
CREATE TRIGGER incidents_feed_update AFTER UPDATE ON incidents FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION public.pulsus_incident_feed_notify();
CREATE TRIGGER incident_alerts_feed AFTER INSERT ON incident_alerts FOR EACH ROW EXECUTE FUNCTION public.pulsus_incident_feed_notify();
CREATE TRIGGER incident_alerts_feed_update AFTER UPDATE ON incident_alerts FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION public.pulsus_incident_feed_notify();
