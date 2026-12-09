-- +goose Up
-- Alert acknowledgement and the live feed (#640, T16 §4.3, §4.15, T11 §4.6): the instances'
-- episode number and the episode an ack belongs to, the trigger that numbers episodes, the
-- per-organisation, commit-ordered ack sequence and its log, and the trigger that NOTIFYs every
-- instance change on dash_alert_feed. Metadata only (T11-012): two column adds (a constant default
-- and a nullable column), two new empty tables, two invoker functions and three triggers; no
-- backfill and no rewrite. A schema-22 binary serves this schema: its upserts fire both triggers
-- (the episode moves with every state it writes, its rows reach the feed) and it never reads the
-- new columns or tables. There is no Down section (T11-012); the reverse drops the triggers, the
-- functions, the two tables and the two columns, which loses only the ack log and the episodes.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- episode counts the instance's state changes (any writer, by trigger); acked_episode is the
-- episode an ack was written in: an ack is effective only while it equals episode (T16 §4.3).
ALTER TABLE alert_instances ADD COLUMN episode bigint NOT NULL DEFAULT 0, ADD COLUMN acked_episode bigint;

-- +goose StatementBegin
-- Every write that changes state starts a new episode, whatever tick time it computed: an ack
-- never covers a state written after it. The ack's own UPDATE never writes state.
CREATE FUNCTION public.pulsus_alert_episode() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.episode := OLD.episode + 1;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER alert_instances_episode BEFORE UPDATE OF state ON alert_instances FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state) EXECUTE FUNCTION public.pulsus_alert_episode();

-- The ack sequence of an organisation: seq is the last number taken (NextAckSeq locks the row to
-- COMMIT, so seq order is commit order); pruned_through is the highest seq whose log row may be
-- gone (the log is pruned as a contiguous prefix). The row is never deleted.
CREATE TABLE alert_ack_seq (org_id uuid PRIMARY KEY REFERENCES orgs (id), seq bigint NOT NULL,
  pruned_through bigint NOT NULL DEFAULT 0);

-- One row per ack and unack, the feed's alerts.ack frames (7 days, prefix prune).
CREATE TABLE alert_ack_log (org_id uuid NOT NULL, seq bigint NOT NULL, at timestamptz NOT NULL,
  rule_id uuid NOT NULL, labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8), acked boolean NOT NULL,
  actor_kind text NOT NULL, actor_id uuid NOT NULL, PRIMARY KEY (org_id, seq));

-- RLS template (T11-003) on both tables.
ALTER TABLE alert_ack_seq ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_ack_seq FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_ack_seq USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_ack_log ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_ack_log FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_ack_log USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT, INSERT, UPDATE ON alert_ack_seq TO pulsus_app;
GRANT SELECT, INSERT, DELETE ON alert_ack_log TO pulsus_app;

-- +goose StatementBegin
-- "org:rule:labels_hash hex" on dash_alert_feed for each changed instance; Postgres delivers it at
-- COMMIT only. Runs as the invoker (the writer's role).
CREATE FUNCTION public.pulsus_alert_feed_notify() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  r public.alert_instances;
BEGIN
  IF TG_OP = 'DELETE' THEN
    r := OLD;
  ELSE
    r := NEW;
  END IF;
  PERFORM pg_catalog.pg_notify('dash_alert_feed', r.org_id::text || ':' || r.rule_id::text || ':' || pg_catalog.encode(r.labels_hash, 'hex'));
  RETURN NULL;
END $$;
-- +goose StatementEnd
CREATE TRIGGER alert_instances_feed AFTER INSERT OR DELETE ON alert_instances
  FOR EACH ROW EXECUTE FUNCTION public.pulsus_alert_feed_notify();
-- An UPDATE notifies only when a column the feed shows (or the ack reads) changed.
CREATE TRIGGER alert_instances_feed_update AFTER UPDATE ON alert_instances FOR EACH ROW
  WHEN ((OLD.state, OLD.state_since, OLD.flags, OLD.acked_by, OLD.acked_at, OLD.acked_episode, OLD.labels,
         OLD.last_value, OLD.active_at, OLD.fired_at, OLD.resolved_at, OLD.last_eval_at, OLD.eval_state->>'data')
        IS DISTINCT FROM (NEW.state, NEW.state_since, NEW.flags, NEW.acked_by, NEW.acked_at, NEW.acked_episode, NEW.labels,
         NEW.last_value, NEW.active_at, NEW.fired_at, NEW.resolved_at, NEW.last_eval_at, NEW.eval_state->>'data'))
  EXECUTE FUNCTION public.pulsus_alert_feed_notify();
