-- +goose Up
-- The evaluator loop (#569, T11 §4.6, §4.13.1, ADR-0073): live instance state, transitions
-- (class 13, monthly), the alert_events outbox and the per-rule evaluation health (class 30,
-- daily); rules_for_eval() for the leader's cross-organisation rule list; and the definer
-- functions that keep the alerting leaves. New, empty tables, one policy and new functions: no
-- backfill and no lock on an existing table's data (T11-012, T11-013).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- labels are the series labels plus the rule's (the rule's win), merged again when a rule
-- version changes its labels; series_labels are the series labels alone (the identity, empty for
-- the placeholder). eval_state is the alertcore.InstanceState JSON the leader restores from;
-- history_since is the time of the instance's last transitions row; is_placeholder marks the
-- rule-level instance of an error or no-series answer; idle_since starts the absent-and-idle run
-- that deletes the row after 15 min. The ack columns (flags bit 0, acked_by, acked_at) belong to the API (T16 §4.3).
CREATE TABLE alert_instances (org_id uuid NOT NULL, rule_id uuid NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8), labels jsonb NOT NULL,
  series_labels jsonb NOT NULL, is_placeholder boolean NOT NULL DEFAULT false, entity_id uuid,
  state text NOT NULL CHECK (state IN ('normal','pending','firing','resolved','nodata','error','paused')),
  state_since timestamptz NOT NULL, active_at timestamptz, last_eval_at timestamptz,
  last_value double precision, fired_at timestamptz, resolved_at timestamptz,
  -- bit 0 acked, 1 silenced, 2 maintenance, 3 flapping, 4 stale: a bit set, never a count
  -- squawk-ignore prefer-bigint-over-smallint
  flags smallint NOT NULL DEFAULT 0, acked_by uuid, acked_at timestamptz, flap_ring timestamptz[],
  incident_id uuid, fencing bigint NOT NULL, eval_state jsonb NOT NULL,
  history_since timestamptz NOT NULL, idle_since timestamptz,
  PRIMARY KEY (org_id, rule_id, labels_hash),
  FOREIGN KEY (org_id, rule_id) REFERENCES alert_rules (org_id, id))
  WITH (fillfactor = 70);

CREATE TABLE alert_transitions (org_id uuid NOT NULL, rclass bigint NOT NULL, at timestamptz NOT NULL,
  id uuid NOT NULL, rule_id uuid NOT NULL, rule_version bigint NOT NULL, labels_hash bytea NOT NULL,
  kind text NOT NULL CHECK (kind IN ('state','flag')),
  from_state text, to_state text NOT NULL, from_since timestamptz NOT NULL,
  -- the instance's flag bits before and after (alert_instances.flags): a bit set, never a count
  -- squawk-ignore prefer-bigint-over-smallint
  flags_before smallint NOT NULL, flags_after smallint NOT NULL, active_at timestamptz,
  value double precision, threshold double precision, severity text NOT NULL,
  entity_id uuid, tenant_binding_id uuid NOT NULL, incident_id uuid,
  actor_kind text, actor_id uuid, labels jsonb NOT NULL, fencing bigint NOT NULL,
  data_status text NOT NULL CHECK (data_status IN ('ok','noData','error')),
  PRIMARY KEY (org_id, rclass, at, id)) PARTITION BY LIST (rclass);
CREATE TABLE alert_transitions_r13 PARTITION OF alert_transitions FOR VALUES IN (13) PARTITION BY RANGE (at);
CREATE INDEX alert_transitions_instance ON alert_transitions (org_id, rule_id, labels_hash, at);
CREATE INDEX alert_transitions_incident ON alert_transitions (org_id, incident_id, at) WHERE incident_id IS NOT NULL;
CREATE INDEX alert_transitions_entity ON alert_transitions (org_id, entity_id, at);
CREATE INDEX alert_transitions_overlap ON alert_transitions (org_id, from_since);

-- The outbox (ADR-0073 §4): idem_key is unique per organisation and inserted ON CONFLICT DO
-- NOTHING. The pending index comes with the dispatcher (#572), led by org_id.
CREATE TABLE alert_events (org_id uuid NOT NULL, id bigint GENERATED ALWAYS AS IDENTITY,
  rule_id uuid, labels_hash bytea,
  kind text NOT NULL CHECK (kind IN ('transition','flag','heartbeat','meta')),
  idem_key bytea NOT NULL CHECK (octet_length(idem_key) = 32), fencing bigint, body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), consumed_at timestamptz,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, idem_key));

-- One row per rule and hour (T16-011, T16-037): missed_ranges holds one grid range per commit
-- that skipped ticks ({"first": ms, "last": ms, "n": count, "reason": "notRun"|"queryRunning"}).
CREATE TABLE rule_eval_stats (org_id uuid NOT NULL, rclass bigint NOT NULL, hour timestamptz NOT NULL,
  rule_id uuid NOT NULL,
  -- tick counts per rule and hour (a missed range of 2^31 ticks of 30 s would span 2,000 years)
  -- squawk-ignore prefer-bigint-over-int
  evals int NOT NULL, errors int NOT NULL, late int NOT NULL, missed int NOT NULL,
  missed_ranges jsonb NOT NULL DEFAULT '[]', dur_sum_ms bigint NOT NULL,
  -- squawk-ignore prefer-bigint-over-int
  dur_max_ms int NOT NULL,
  PRIMARY KEY (org_id, rclass, hour, rule_id)) PARTITION BY LIST (rclass);
CREATE TABLE rule_eval_stats_r30 PARTITION OF rule_eval_stats FOR VALUES IN (30) PARTITION BY RANGE (hour);

-- RLS template (T11-003), with the retention floors of T11-010 on the partitioned tables.
ALTER TABLE alert_instances ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_instances FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_instances USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_events ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_events FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_events USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_transitions ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_transitions FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_transitions
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_transitions_r13 ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_transitions_r13 FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_transitions_r13
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());
ALTER TABLE rule_eval_stats ENABLE ROW LEVEL SECURITY;  ALTER TABLE rule_eval_stats FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON rule_eval_stats
  USING (org_id = pulsus_org() AND hour >= pulsus_floor('eval_health')) WITH CHECK (org_id = pulsus_org());
ALTER TABLE rule_eval_stats_r30 ENABLE ROW LEVEL SECURITY;  ALTER TABLE rule_eval_stats_r30 FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON rule_eval_stats_r30
  USING (org_id = pulsus_org() AND hour >= pulsus_floor('eval_health')) WITH CHECK (org_id = pulsus_org());

-- The leader's cross-organisation rule list (T11 §4.6). No policy reads alert_rules across
-- organisations: the definer binds each organisation in turn, as Db.Tx does, and selects under
-- the org_isolation policy. Only the list of organisations needs a policy of its own: it holds
-- for pulsus_owner while pulsus.rules_for_eval is 'on', which the function sets around that one
-- read and clears, so an owner session (also one that SET ROLEs to pulsus_owner) sees no other
-- organisation without setting it deliberately, the same footing as pulsus.org_id.
CREATE POLICY rules_for_eval ON orgs FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
-- +goose StatementBegin
CREATE FUNCTION public.rules_for_eval(n int, k int) RETURNS TABLE (org_id uuid, rule_id uuid, uid text,
    head_version bigint, paused boolean, owner_sa_id uuid, owner_team_id uuid, last_eval_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  prev_org text := pg_catalog.current_setting('pulsus.org_id', true);
  org_ids uuid[];
  o uuid;
BEGIN
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  SELECT pg_catalog.array_agg(x.id ORDER BY x.id) INTO org_ids FROM public.orgs x WHERE x.deleted_at IS NULL;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
  FOREACH o IN ARRAY COALESCE(org_ids, '{}'::uuid[]) LOOP
    PERFORM pg_catalog.set_config('pulsus.org_id', o::text, true);
    RETURN QUERY SELECT r.org_id, r.id, r.uid, r.head_version, r.paused, r.owner_sa_id, r.owner_team_id, r.last_eval_at
      FROM public.alert_rules r WHERE r.org_id = o AND r.deleted_at IS NULL AND r.shard % n = k;
  END LOOP;
  PERFORM pg_catalog.set_config('pulsus.org_id', COALESCE(prev_org, ''), true);
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.rules_for_eval(int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rules_for_eval(int, int) TO pulsus_app;

-- +goose StatementBegin
-- The state of an alerting leaf (as pulsus_audit_leaf_state): a relation is accepted only if it
-- is an ordinary table, a direct child of parent, owned by pulsus_owner, with exactly [lo, hi).
CREATE FUNCTION public.pulsus_alerting_leaf_state(parent text, leaf text, lo timestamptz, hi timestamptz) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp SET "TimeZone" = 'UTC' SET "DateStyle" = 'ISO, YMD' AS $$
DECLARE
  rel regclass := pg_catalog.to_regclass('public.' || leaf);
  want text := pg_catalog.format('FOR VALUES FROM (%L) TO (%L)', lo::text, hi::text);
  ok boolean;
BEGIN
  IF parent NOT IN ('alert_transitions_r13', 'rule_eval_stats_r30') THEN
    RAISE EXCEPTION 'unknown alerting parent %', parent USING ERRCODE = '22023';
  END IF;
  IF rel IS NULL THEN RETURN 'absent'; END IF;
  SELECT c.relkind = 'r' AND c.relispartition
     AND c.relowner = 'pulsus_owner'::pg_catalog.regrole
     AND i.inhparent = pg_catalog.to_regclass('public.' || parent)
     AND pg_catalog.pg_get_expr(c.relpartbound, c.oid) = want
    INTO ok
    FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid
   WHERE c.oid = rel;
  RETURN CASE WHEN ok THEN 'ok' ELSE 'collision' END;     -- NULL (no pg_inherits row) → collision
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Keeps the class-13 transitions leaves (monthly, current + 3) and the class-30 stats leaves
-- (daily, current + 7), and drops leaves whose whole range is older than 13 months and 30 days
-- (T11-008, T11-021). Definer: trusted search_path, every object schema-qualified.
CREATE FUNCTION public.pulsus_alerting_partitions_maintain(OUT created int, OUT dropped int)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s'
  SET "TimeZone" = 'UTC' AS $$
DECLARE
  month0 date := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC')::date;
  day0 date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  lo date; hi date; leaf text; st text; r record; spec record;
BEGIN
  created := 0; dropped := 0;
  PERFORM pg_catalog.pg_advisory_xact_lock(8103502347670585348);   -- "pulsus" + 4
  FOR spec IN SELECT * FROM (VALUES
      ('alert_transitions_r13', 'at', 'alert_history', 'month', 3, 'YYYY_MM', pg_catalog.make_interval(months => 13)),
      ('rule_eval_stats_r30', 'hour', 'eval_health', 'day', 7, 'YYYY_MM_DD', pg_catalog.make_interval(days => 30)))
      AS s(parent, col, domain, grain, ahead, fmt, keep) LOOP
    FOR i IN 0..spec.ahead LOOP                                       -- create ahead (T11-021)
      IF spec.grain = 'month' THEN
        lo := (month0 + pg_catalog.make_interval(months => i))::date; hi := (lo + interval '1 month')::date;
      ELSE
        lo := day0 + i; hi := lo + 1;
      END IF;
      leaf := spec.parent || '_' || pg_catalog.to_char(lo, spec.fmt);
      st := public.pulsus_alerting_leaf_state(spec.parent, leaf, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC');
      IF st = 'collision' THEN
        RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected partition', leaf
          USING ERRCODE = 'PD001';
      END IF;
      CONTINUE WHEN st = 'ok';
      EXECUTE pg_catalog.format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
        leaf, spec.parent, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC');
      EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', leaf);
      EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', leaf);
      EXECUTE pg_catalog.format('CREATE POLICY org_isolation ON public.%I USING (org_id = public.pulsus_org() AND %I >= public.pulsus_floor(%L)) WITH CHECK (org_id = public.pulsus_org())',
        leaf, spec.col, spec.domain);
      EXECUTE pg_catalog.format('REVOKE ALL ON public.%I FROM PUBLIC, pulsus_app', leaf);
      created := created + 1;
    END LOOP;
    FOR r IN SELECT c.relname FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
             WHERE i.inhparent = pg_catalog.to_regclass('public.' || spec.parent)
               AND c.relname ~ ('^' || spec.parent || CASE spec.grain WHEN 'month' THEN '_[0-9]{4}_[0-9]{2}$' ELSE '_[0-9]{4}_[0-9]{2}_[0-9]{2}$' END) LOOP
      lo := pg_catalog.to_date(pg_catalog.substr(r.relname, pg_catalog.length(spec.parent) + 2), spec.fmt);
      hi := CASE spec.grain WHEN 'month' THEN (lo + interval '1 month')::date ELSE lo + 1 END;
      CONTINUE WHEN hi::timestamp AT TIME ZONE 'UTC' > pg_catalog.now() - spec.keep;   -- whole range expired (T11-008)
      IF public.pulsus_alerting_leaf_state(spec.parent, r.relname, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC') <> 'ok' THEN
        RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected partition', r.relname
          USING ERRCODE = 'PD001';
      END IF;
      EXECUTE pg_catalog.format('ALTER TABLE public.%I DETACH PARTITION public.%I', spec.parent, r.relname);
      EXECUTE pg_catalog.format('DROP TABLE public.%I', r.relname);
      dropped := dropped + 1;
    END LOOP;
  END LOOP;
END $$;
-- +goose StatementEnd

REVOKE ALL ON alert_transitions_r13, rule_eval_stats_r30 FROM PUBLIC, pulsus_app;
REVOKE ALL ON FUNCTION public.pulsus_alerting_partitions_maintain(), public.pulsus_alerting_leaf_state(text, text, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_alerting_partitions_maintain(), public.pulsus_alerting_leaf_state(text, text, timestamptz, timestamptz) TO pulsus_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON alert_instances TO pulsus_app;
GRANT SELECT, INSERT ON alert_transitions TO pulsus_app;           -- T11-006
GRANT SELECT, INSERT, UPDATE ON alert_events, rule_eval_stats TO pulsus_app;
