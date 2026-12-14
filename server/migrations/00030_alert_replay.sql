-- +goose Up
-- The state of the alert instances at a past time (#666, ALR-021, T11 §4.13.7, §5.3, T16 §4.3):
-- the timers of every evaluator transition (state_since, fired_at, resolved_at as the tick upserts
-- them), the instance's history_version and carry_since (when its next carry is due), the carries
-- (a full snapshot of a live instance with its episode's effective ack, written by the leader on a
-- rule version change and a day after the episode start or the last carry, so that every live
-- interval has its opening row and its latest ack evidence in the 48 h a read scans), and the
-- replay coverage (the organisation's first recorded hour and the hours the leader evaluated in).
-- Additive and metadata only (T11-012, T11-013): nullable columns without a default (no rewrite),
-- four new empty tables, and the alerting definers replaced with the carries' table added (the
-- previous release's tables unchanged). The previous release serves this schema: it never reads
-- or writes the new tables and columns, calls the replaced definers (unchanged for its tables) and
-- skips the new converge unit. There is no Down section (T11-012): the reverse is restoring
-- migration 25's functions, dropping the four tables and the five columns, which loses only the
-- replay history.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- The tick's own timers on its transitions (the leader writes them; a human row leaves them NULL).
ALTER TABLE alert_transitions ADD COLUMN state_since timestamptz, ADD COLUMN fired_at timestamptz,
  ADD COLUMN resolved_at timestamptz;
-- The rule version of the instance's last History row or carry, and the time of its last state
-- change or carry (NULL: written by the previous release, or none yet).
ALTER TABLE alert_instances ADD COLUMN history_version bigint, ADD COLUMN carry_since timestamptz;

-- A carry (class alert_history, monthly leaves as alert_transitions'): the instance as the tick
-- upserts it, with the episode's effective ack copied from the instance row. reason is rule (a new
-- rule version without a History row that tick) or interval (24 h after the episode start or the
-- last carry). No outbox event goes with a carry (T16-007: it is not a transition).
CREATE TABLE alert_transition_carries (org_id uuid NOT NULL, rclass bigint NOT NULL, at timestamptz NOT NULL,
  id uuid NOT NULL, rule_id uuid NOT NULL, rule_version bigint NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8),
  reason text NOT NULL CHECK (reason IN ('interval','rule')),
  state text NOT NULL CHECK (state IN ('normal','pending','firing','resolved','nodata','error','paused')),
  state_since timestamptz NOT NULL,
  -- the instance's flag bits (alert_instances.flags, bit 0 never): a bit set, never a count
  -- squawk-ignore prefer-bigint-over-smallint
  flags smallint NOT NULL, data_status text NOT NULL CHECK (data_status IN ('ok','noData','error')),
  active_at timestamptz, fired_at timestamptz, resolved_at timestamptz, severity text NOT NULL,
  labels jsonb NOT NULL, entity_id uuid, tenant_binding_id uuid NOT NULL,
  acked_by uuid, acked_at timestamptz, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, at, id)) PARTITION BY LIST (rclass);
-- The state-at window scan's index (a new, empty table: no row is locked or read).
CREATE INDEX alert_transition_carries_rule ON alert_transition_carries (org_id, rule_id, at);

-- The organisation's first hour the leader recorded (set once), and the hours it evaluated in: a
-- read refuses a window with a run longer than 21 h that no hour covers.
CREATE TABLE alert_replay_coverage (org_id uuid PRIMARY KEY REFERENCES orgs (id), since timestamptz NOT NULL);
CREATE TABLE alert_replay_hours (org_id uuid NOT NULL REFERENCES orgs (id), hour timestamptz NOT NULL,
  PRIMARY KEY (org_id, hour));

-- A rule's past deletions, recorded by its restore (#682) with the time it was deleted and the
-- time it was restored: the state at a past time does not see a rule while it was deleted. A rule
-- deleted now has its deleted_at; a restore by the previous release records nothing (the read
-- refuses before such a restore).
CREATE TABLE alert_rule_deletions (org_id uuid NOT NULL, rule_id uuid NOT NULL, deleted_at timestamptz NOT NULL,
  restored_at timestamptz NOT NULL, CHECK (restored_at >= deleted_at),
  PRIMARY KEY (org_id, rule_id, deleted_at), FOREIGN KEY (org_id, rule_id) REFERENCES alert_rules (org_id, id));

-- RLS template (T11-003): the carries with the alert history floors (the session floor and the
-- committed policy floor, as migration 25), the converge and hold policies of the other history
-- parents; the coverage tables by organisation.
ALTER TABLE alert_transition_carries ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_transition_carries FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_transition_carries USING (org_id = pulsus_org()
  AND at >= pulsus_floor('alert_history') AND at OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor('alert_history')))
  WITH CHECK (org_id = pulsus_org());
CREATE POLICY retention_converge ON alert_transition_carries FOR ALL TO pulsus_owner
  USING (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on')
  WITH CHECK (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on');
CREATE POLICY retention_hold ON alert_transition_carries FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
ALTER TABLE alert_replay_coverage ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_replay_coverage FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_replay_coverage USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_rule_deletions ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_rule_deletions FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_rule_deletions USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE alert_replay_hours ENABLE ROW LEVEL SECURITY;  ALTER TABLE alert_replay_hours FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON alert_replay_hours USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
-- No privilege on a partition (T11-026): the class parents and leaves are reached through the parent.
GRANT SELECT, INSERT ON alert_transition_carries, alert_replay_coverage, alert_rule_deletions TO pulsus_app;
GRANT SELECT, INSERT, DELETE ON alert_replay_hours TO pulsus_app;

-- The alerting definers of migration 25, each with the carries' table added (the other tables'
-- behaviour unchanged).

-- +goose StatementBegin
-- The state of an alerting leaf (migration 18), for the parents of every class of Table 4.11a.
CREATE OR REPLACE FUNCTION public.pulsus_alerting_leaf_state(parent text, leaf text, lo timestamptz, hi timestamptz) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp SET "TimeZone" = 'UTC' SET "DateStyle" = 'ISO, YMD' AS $$
DECLARE
  rel regclass := pg_catalog.to_regclass('public.' || leaf);
  want text := pg_catalog.format('FOR VALUES FROM (%L) TO (%L)', lo::text, hi::text);
  ok boolean;
BEGIN
  IF parent !~ '^(alert_transitions|alert_transition_carries|notification_deliveries|notification_job_log|alert_notifications)_r(3|6|13|25|37)$'
     AND parent !~ '^rule_eval_stats_r(30|90)$' THEN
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
-- The state of a class parent <tbl>_r<cls>: absent, ok (a partitioned direct child of tbl, owned
-- by pulsus_owner, FOR VALUES IN ('<cls>')) or collision. An unknown table or class is 22023.
CREATE OR REPLACE FUNCTION public.pulsus_alerting_class_state(tbl text, cls bigint) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  rel regclass;
  ok boolean;
BEGIN
  IF cls IS NULL OR NOT ((tbl IN ('alert_transitions', 'alert_transition_carries', 'notification_deliveries', 'notification_job_log', 'alert_notifications')
                          AND cls IN (3, 6, 13, 25, 37)) OR (tbl = 'rule_eval_stats' AND cls IN (30, 90))) THEN
    RAISE EXCEPTION 'unknown alerting class %_r%', tbl, cls USING ERRCODE = '22023';
  END IF;
  rel := pg_catalog.to_regclass('public.' || tbl || '_r' || cls);
  IF rel IS NULL THEN RETURN 'absent'; END IF;
  SELECT c.relkind = 'p' AND c.relispartition
     AND c.relowner = 'pulsus_owner'::pg_catalog.regrole
     AND i.inhparent = pg_catalog.to_regclass('public.' || tbl)
     AND pg_catalog.pg_get_expr(c.relpartbound, c.oid) = pg_catalog.format('FOR VALUES IN (%L)', cls::text)
    INTO ok
    FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_inherits i ON i.inhrelid = c.oid
   WHERE c.oid = rel;
  RETURN CASE WHEN ok THEN 'ok' ELSE 'collision' END;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- Keeps, per history table and class in use (the domain's default and every class of
-- retention_policies), the class parent (created when absent) and its leaves from the class's
-- retention back to 3 months ahead (7 days for the daily stats), and drops a leaf of any existing
-- class parent whose whole range is older than that class's retention (T11-008, T11-021): it locks
-- the class parent and the leaf (5 s, else the leaf counts busy and waits for the next run), then
-- keeps the leaf (held) while an organisation of another class still has rows in it within its
-- own retention, not yet moved. Definer: trusted search_path, every object schema-qualified.
CREATE OR REPLACE FUNCTION public.pulsus_alerting_partitions_maintain(OUT created int, OUT dropped int, OUT held int, OUT busy int)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s'
  SET "TimeZone" = 'UTC' AS $$
DECLARE
  month0 date := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC')::date;
  day0 date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  lo date; hi date; leaf text; parent text; st text; r record; cp record; spec record;
  cls bigint; keep interval; is_held boolean;
BEGIN
  created := 0; dropped := 0; held := 0; busy := 0;
  PERFORM pg_catalog.pg_advisory_xact_lock(8103502347670585348);   -- "pulsus" + 4
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  FOR spec IN SELECT * FROM (VALUES
      ('alert_transitions', 'at', 'alert_history', 'month', 3, 'YYYY_MM', '(3|6|13|25|37)'),
      ('alert_transition_carries', 'at', 'alert_history', 'month', 3, 'YYYY_MM', '(3|6|13|25|37)'),
      ('rule_eval_stats', 'hour', 'eval_health', 'day', 7, 'YYYY_MM_DD', '(30|90)'),
      ('notification_deliveries', 'at', 'alert_history', 'month', 3, 'YYYY_MM', '(3|6|13|25|37)'),
      ('notification_job_log', 'at', 'alert_history', 'month', 3, 'YYYY_MM', '(3|6|13|25|37)'),
      ('alert_notifications', 'at', 'alert_history', 'month', 3, 'YYYY_MM', '(3|6|13|25|37)'))
      AS s(tbl, col, domain, grain, ahead, fmt, classes) LOOP
    FOR cls IN SELECT x.c FROM (SELECT public.pulsus_retention_default(spec.domain) AS c
                                UNION SELECT p.rclass FROM public.retention_policies p WHERE p.domain = spec.domain) x ORDER BY 1 LOOP
      parent := spec.tbl || '_r' || cls;
      st := public.pulsus_alerting_class_state(spec.tbl, cls);
      IF st = 'collision' THEN
        RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected class parent', parent
          USING ERRCODE = 'PD001';
      ELSIF st = 'absent' THEN
        EXECUTE pg_catalog.format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES IN (%s) PARTITION BY RANGE (%I)',
          parent, spec.tbl, cls, spec.col);
        EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', parent);
        EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', parent);
        EXECUTE pg_catalog.format('CREATE POLICY org_isolation ON public.%I USING (org_id = public.pulsus_org() AND %I >= public.pulsus_floor(%L) AND %I OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor(%L))) WITH CHECK (org_id = public.pulsus_org())',
          parent, spec.col, spec.domain, spec.col, spec.domain);
        EXECUTE pg_catalog.format('REVOKE ALL ON public.%I FROM PUBLIC, pulsus_app', parent);
      END IF;
      FOR i IN -cls::int..spec.ahead LOOP                             -- the class's window (T11-021)
        IF spec.grain = 'month' THEN
          lo := (month0 + pg_catalog.make_interval(months => i))::date; hi := (lo + interval '1 month')::date;
        ELSE
          lo := day0 + i; hi := lo + 1;
        END IF;
        leaf := parent || '_' || pg_catalog.to_char(lo, spec.fmt);
        st := public.pulsus_alerting_leaf_state(parent, leaf, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC');
        IF st = 'collision' THEN
          RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected partition', leaf
            USING ERRCODE = 'PD001';
        END IF;
        CONTINUE WHEN st = 'ok';
        EXECUTE pg_catalog.format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
          leaf, parent, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC');
        EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', leaf);
        EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', leaf);
        EXECUTE pg_catalog.format('CREATE POLICY org_isolation ON public.%I USING (org_id = public.pulsus_org() AND %I >= public.pulsus_floor(%L) AND %I OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor(%L))) WITH CHECK (org_id = public.pulsus_org())',
          leaf, spec.col, spec.domain, spec.col, spec.domain);
        EXECUTE pg_catalog.format('REVOKE ALL ON public.%I FROM PUBLIC, pulsus_app', leaf);
        created := created + 1;
      END LOOP;
    END LOOP;
    -- Every existing class parent, in use or not (T11-008).
    FOR cp IN SELECT c.relname::text AS relname, pg_catalog.substring(c.relname::text, '_r([0-9]+)$')::bigint AS cls
              FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
              WHERE i.inhparent = pg_catalog.to_regclass('public.' || spec.tbl)
                AND c.relname ~ ('^' || spec.tbl || '_r' || spec.classes || '$') ORDER BY 2 LOOP
      IF public.pulsus_alerting_class_state(spec.tbl, cp.cls) <> 'ok' THEN
        RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected class parent', cp.relname
          USING ERRCODE = 'PD001';
      END IF;
      keep := CASE spec.grain WHEN 'month' THEN pg_catalog.make_interval(months => cp.cls::int)
                              ELSE pg_catalog.make_interval(days => cp.cls::int) END;
      FOR r IN SELECT c.relname FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
               WHERE i.inhparent = pg_catalog.to_regclass('public.' || cp.relname)
                 AND c.relname ~ ('^' || cp.relname || CASE spec.grain WHEN 'month' THEN '_[0-9]{4}_[0-9]{2}$' ELSE '_[0-9]{4}_[0-9]{2}_[0-9]{2}$' END)
               ORDER BY 1 LOOP
        lo := pg_catalog.to_date(pg_catalog.substr(r.relname, pg_catalog.length(cp.relname) + 2), spec.fmt);
        hi := CASE spec.grain WHEN 'month' THEN (lo + interval '1 month')::date ELSE lo + 1 END;
        CONTINUE WHEN hi::timestamp AT TIME ZONE 'UTC' > pg_catalog.now() - keep;   -- whole range expired (T11-008)
        IF public.pulsus_alerting_leaf_state(cp.relname, r.relname, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC') <> 'ok' THEN
          RAISE EXCEPTION 'alerting_partition_collision: public.% exists but is not the expected partition', r.relname
            USING ERRCODE = 'PD001';
        END IF;
        BEGIN
          -- Waits out in-flight inserts (they lock the class parent, then the leaf) and blocks new
          -- ones until commit: the probe sees every row.
          EXECUTE pg_catalog.format('LOCK TABLE ONLY public.%I, public.%I IN ACCESS EXCLUSIVE MODE', cp.relname, r.relname);
          EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM public.retention_policies p WHERE p.domain = $1 AND p.rclass <> $2
              AND EXISTS (SELECT 1 FROM public.%I x WHERE x.org_id = p.org_id AND x.rclass = $2
                AND x.%I >= greatest($3, public.pulsus_retention_floor($1, p.rclass, p.floor_min)) AND x.%I < $4))',
            spec.tbl, spec.col, spec.col)
            INTO is_held USING spec.domain, cp.cls, lo::timestamp AT TIME ZONE 'UTC', hi::timestamp AT TIME ZONE 'UTC';
          IF is_held THEN
            held := held + 1;
          ELSE
            EXECUTE pg_catalog.format('ALTER TABLE public.%I DETACH PARTITION public.%I', cp.relname, r.relname);
            EXECUTE pg_catalog.format('DROP TABLE public.%I', r.relname);
            dropped := dropped + 1;
          END IF;
        EXCEPTION WHEN lock_not_available THEN
          busy := busy + 1;
        END;
      END LOOP;
    END LOOP;
  END LOOP;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- The converge rotation (§4.4 of plan #641): every (policy of a live organisation × converge
-- unit) pair, least recently worked first (never worked first). Read under rules_for_eval, which
-- it sets around the one read and clears.
CREATE OR REPLACE FUNCTION public.pulsus_retention_pending()
  RETURNS TABLE (org_id uuid, domain text, tbl text, changed_at timestamptz, converged_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  RETURN QUERY
    SELECT p.org_id, p.domain, u.tbl, p.changed_at, p.converged_at
      FROM public.retention_policies p
      JOIN public.orgs g ON g.id = p.org_id AND g.deleted_at IS NULL
      JOIN (VALUES ('alert_history', 'alert_transitions'), ('alert_history', 'alert_transition_carries'), ('alert_history', 'notification_deliveries'),
                   ('alert_history', 'notification_jobs'), ('eval_health', 'rule_eval_stats')) AS u(domain, tbl)
        ON u.domain = p.domain
      LEFT JOIN public.retention_progress w ON w.org_id = p.org_id AND w.domain = p.domain AND w.tbl = u.tbl
     ORDER BY w.last_worked_at NULLS FIRST, p.org_id, p.domain, u.tbl;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- One converge batch of the bound organisation for one unit (alert_transitions,
-- alert_transition_carries, notification_deliveries, notification_jobs: the job log and its
-- members together, rule_eval_stats): under the policy row's lock, purges at most lim rows of other
-- classes below the class's floor and moves at most the rest of lim settled rows of other classes
-- into the current class, oldest first, skipping locked rows; then records the counts and the
-- unit's progress (clean: nothing done and nothing of another class left) under the policy's
-- changed_at. No policy row: nothing to do. 22023 without an organisation, for an unknown unit or
-- a lim outside 1–10000.
CREATE OR REPLACE FUNCTION public.pulsus_retention_converge(unit text, lim int, OUT purged bigint, OUT moved bigint, OUT remaining boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o uuid := public.pulsus_org();
  dom text;
  pol record;
  cur bigint;
  fl timestamptz;
  keys int;
  orphan_purged bigint;
  orphan_moved bigint;
BEGIN
  purged := 0; moved := 0; remaining := false;
  IF o IS NULL THEN
    RAISE EXCEPTION 'retention converge without an organisation' USING ERRCODE = '22023';
  END IF;
  dom := CASE unit WHEN 'alert_transitions' THEN 'alert_history' WHEN 'alert_transition_carries' THEN 'alert_history'
                   WHEN 'notification_deliveries' THEN 'alert_history'
                   WHEN 'notification_jobs' THEN 'alert_history' WHEN 'rule_eval_stats' THEN 'eval_health' END;
  IF dom IS NULL THEN
    RAISE EXCEPTION 'unknown retention unit %', unit USING ERRCODE = '22023';
  END IF;
  IF lim IS NULL OR lim < 1 OR lim > 10000 THEN
    RAISE EXCEPTION 'retention converge batch % is outside 1-10000', lim USING ERRCODE = '22023';
  END IF;
  SELECT p.rclass, p.floor_min, p.changed_at INTO pol FROM public.retention_policies p
   WHERE p.org_id = o AND p.domain = dom FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  cur := pol.rclass;
  fl := public.pulsus_retention_floor(dom, cur, pol.floor_min);
  PERFORM pg_catalog.set_config('pulsus.retention_converge', 'on', true);

  IF unit = 'alert_transitions' THEN
    WITH k AS (SELECT x.rclass, x.at, x.id FROM public.alert_transitions x
                WHERE x.org_id = o AND x.rclass <> cur AND x.at < fl ORDER BY x.at LIMIT lim FOR UPDATE SKIP LOCKED),
         d AS (DELETE FROM public.alert_transitions x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.at = k.at AND x.id = k.id RETURNING 1)
    SELECT pg_catalog.count(*) INTO purged FROM d;
    WITH k AS (SELECT x.rclass, x.at, x.id FROM public.alert_transitions x
                WHERE x.org_id = o AND x.rclass <> cur AND x.at >= fl ORDER BY x.at LIMIT (lim - purged) FOR UPDATE SKIP LOCKED),
         b AS (DELETE FROM public.alert_transitions x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.at = k.at AND x.id = k.id RETURNING x.*),
         i AS (INSERT INTO public.alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
                 to_state, from_since, flags_before, flags_after, active_at, value, threshold, severity, entity_id, tenant_binding_id,
                 incident_id, actor_kind, actor_id, labels, fencing, data_status, state_since, fired_at, resolved_at)
               SELECT b.org_id, cur, b.at, b.id, b.rule_id, b.rule_version, b.labels_hash, b.kind, b.from_state,
                 b.to_state, b.from_since, b.flags_before, b.flags_after, b.active_at, b.value, b.threshold, b.severity, b.entity_id,
                 b.tenant_binding_id, b.incident_id, b.actor_kind, b.actor_id, b.labels, b.fencing, b.data_status,
                 b.state_since, b.fired_at, b.resolved_at FROM b
               ON CONFLICT DO NOTHING)
    SELECT pg_catalog.count(*) INTO moved FROM b;
    remaining := EXISTS (SELECT 1 FROM public.alert_transitions x WHERE x.org_id = o AND x.rclass <> cur);

  ELSIF unit = 'alert_transition_carries' THEN
    WITH k AS (SELECT x.rclass, x.at, x.id FROM public.alert_transition_carries x
                WHERE x.org_id = o AND x.rclass <> cur AND x.at < fl ORDER BY x.at LIMIT lim FOR UPDATE SKIP LOCKED),
         d AS (DELETE FROM public.alert_transition_carries x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.at = k.at AND x.id = k.id RETURNING 1)
    SELECT pg_catalog.count(*) INTO purged FROM d;
    WITH k AS (SELECT x.rclass, x.at, x.id FROM public.alert_transition_carries x
                WHERE x.org_id = o AND x.rclass <> cur AND x.at >= fl ORDER BY x.at LIMIT (lim - purged) FOR UPDATE SKIP LOCKED),
         b AS (DELETE FROM public.alert_transition_carries x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.at = k.at AND x.id = k.id RETURNING x.*),
         i AS (INSERT INTO public.alert_transition_carries (org_id, rclass, at, id, rule_id, rule_version, labels_hash, reason, state,
                 state_since, flags, data_status, active_at, fired_at, resolved_at, severity, labels, entity_id, tenant_binding_id,
                 acked_by, acked_at, fencing)
               SELECT b.org_id, cur, b.at, b.id, b.rule_id, b.rule_version, b.labels_hash, b.reason, b.state,
                 b.state_since, b.flags, b.data_status, b.active_at, b.fired_at, b.resolved_at, b.severity, b.labels, b.entity_id,
                 b.tenant_binding_id, b.acked_by, b.acked_at, b.fencing FROM b
               ON CONFLICT DO NOTHING)
    SELECT pg_catalog.count(*) INTO moved FROM b;
    remaining := EXISTS (SELECT 1 FROM public.alert_transition_carries x WHERE x.org_id = o AND x.rclass <> cur);

  ELSIF unit = 'notification_deliveries' THEN
    WITH k AS (SELECT x.rclass, x.at, x.id FROM public.notification_deliveries x
                WHERE x.org_id = o AND x.rclass <> cur AND x.at < fl ORDER BY x.at LIMIT lim FOR UPDATE SKIP LOCKED),
         d AS (DELETE FROM public.notification_deliveries x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.at = k.at AND x.id = k.id RETURNING 1)
    SELECT pg_catalog.count(*) INTO purged FROM d;
    WITH k AS (SELECT x.rclass, x.at, x.id FROM public.notification_deliveries x
                WHERE x.org_id = o AND x.rclass <> cur AND x.at >= fl
                  AND (x.job_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.delivery_jobs j
                        WHERE j.org_id = o AND j.id = x.job_id AND j.done_at IS NULL))
                ORDER BY x.at LIMIT (lim - purged) FOR UPDATE OF x SKIP LOCKED),
         b AS (DELETE FROM public.notification_deliveries x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.at = k.at AND x.id = k.id RETURNING x.*),
         i AS (INSERT INTO public.notification_deliveries (org_id, rclass, at, id, incident_id, rule_id, labels_hash, group_key,
                 route_id, route_path, contact_point_id, integration_idx, integration_kind, attempt, status, reason, response_code,
                 response_content_type, response_length, latency_ms, payload_hash, error, error_class, job_id, fencing, template_fallback)
               SELECT b.org_id, cur, b.at, b.id, b.incident_id, b.rule_id, b.labels_hash, b.group_key,
                 b.route_id, b.route_path, b.contact_point_id, b.integration_idx, b.integration_kind, b.attempt, b.status, b.reason,
                 b.response_code, b.response_content_type, b.response_length, b.latency_ms, b.payload_hash, b.error, b.error_class,
                 b.job_id, b.fencing, b.template_fallback FROM b
               ON CONFLICT DO NOTHING)
    SELECT pg_catalog.count(*) INTO moved FROM b;
    remaining := EXISTS (SELECT 1 FROM public.notification_deliveries x WHERE x.org_id = o AND x.rclass <> cur);

  ELSIF unit = 'notification_jobs' THEN
    -- Whole jobs first: up to lim job keys of the log in other classes, each purged (below the
    -- floor) or moved (job no longer live) with every member row of its key, in one statement,
    -- so every commit leaves a job's log row and members in one class.
    WITH k AS (SELECT l.rclass, l.at, l.job_id FROM public.notification_job_log l
                WHERE l.org_id = o AND l.rclass <> cur
                  AND (l.at < fl OR NOT EXISTS (SELECT 1 FROM public.delivery_jobs j
                        WHERE j.org_id = o AND j.id = l.job_id AND j.done_at IS NULL))
                ORDER BY l.at, l.job_id LIMIT lim FOR UPDATE OF l SKIP LOCKED),
         lg AS (DELETE FROM public.notification_job_log l USING k
                 WHERE l.org_id = o AND l.rclass = k.rclass AND l.at = k.at AND l.job_id = k.job_id RETURNING l.*),
         mm AS (DELETE FROM public.alert_notifications n USING k
                 WHERE n.org_id = o AND n.rclass <> cur AND n.at = k.at AND n.job_id = k.job_id RETURNING n.*),
         il AS (INSERT INTO public.notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid,
                  integration_kind, route_id, reason, alerts, truncated, outcome, attempts, frozen_at, finished_at)
                SELECT lg.org_id, cur, lg.at, lg.job_id, lg.contact_point_id, lg.integration_uid, lg.integration_kind, lg.route_id,
                  lg.reason, lg.alerts, lg.truncated, lg.outcome, lg.attempts, lg.frozen_at, lg.finished_at FROM lg WHERE lg.at >= fl
                ON CONFLICT DO NOTHING),
         im AS (INSERT INTO public.alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
                SELECT mm.org_id, cur, mm.at, mm.job_id, mm.rule_id, mm.labels_hash, mm.starts_at, mm.sent_as, mm.alert_state
                  FROM mm WHERE mm.at >= fl
                ON CONFLICT DO NOTHING)
    SELECT (SELECT pg_catalog.count(*) FROM lg), (SELECT pg_catalog.count(*) FROM lg WHERE lg.at < fl) + (SELECT pg_catalog.count(*) FROM mm WHERE mm.at < fl),
           (SELECT pg_catalog.count(*) FROM lg WHERE lg.at >= fl) + (SELECT pg_catalog.count(*) FROM mm WHERE mm.at >= fl)
      INTO keys, purged, moved;
    -- Then members with no log row in another class (a job never logged, or logged in the
    -- current class), alone, with the rest of lim.
    IF lim > keys THEN
      WITH k AS (SELECT n.rclass, n.at, n.job_id, n.rule_id, n.labels_hash, n.starts_at FROM public.alert_notifications n
                  WHERE n.org_id = o AND n.rclass <> cur
                    AND NOT EXISTS (SELECT 1 FROM public.notification_job_log l
                          WHERE l.org_id = o AND l.rclass <> cur AND l.at = n.at AND l.job_id = n.job_id)
                    AND (n.at < fl OR NOT EXISTS (SELECT 1 FROM public.delivery_jobs j
                          WHERE j.org_id = o AND j.id = n.job_id AND j.done_at IS NULL))
                  ORDER BY n.at LIMIT (lim - keys) FOR UPDATE OF n SKIP LOCKED),
           mm AS (DELETE FROM public.alert_notifications n USING k
                   WHERE n.org_id = o AND n.rclass = k.rclass AND n.at = k.at AND n.job_id = k.job_id AND n.rule_id = k.rule_id
                     AND n.labels_hash = k.labels_hash AND n.starts_at = k.starts_at RETURNING n.*),
           im AS (INSERT INTO public.alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
                  SELECT mm.org_id, cur, mm.at, mm.job_id, mm.rule_id, mm.labels_hash, mm.starts_at, mm.sent_as, mm.alert_state
                    FROM mm WHERE mm.at >= fl
                  ON CONFLICT DO NOTHING)
      SELECT (SELECT pg_catalog.count(*) FROM mm WHERE mm.at < fl), (SELECT pg_catalog.count(*) FROM mm WHERE mm.at >= fl)
        INTO orphan_purged, orphan_moved;
      purged := purged + orphan_purged;
      moved := moved + orphan_moved;
    END IF;
    remaining := EXISTS (SELECT 1 FROM public.notification_job_log l WHERE l.org_id = o AND l.rclass <> cur)
              OR EXISTS (SELECT 1 FROM public.alert_notifications n WHERE n.org_id = o AND n.rclass <> cur);

  ELSE -- rule_eval_stats: settled hours only (the current and the previous hour are still written)
    WITH k AS (SELECT x.rclass, x.hour, x.rule_id FROM public.rule_eval_stats x
                WHERE x.org_id = o AND x.rclass <> cur AND x.hour < fl ORDER BY x.hour LIMIT lim FOR UPDATE SKIP LOCKED),
         d AS (DELETE FROM public.rule_eval_stats x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.hour = k.hour AND x.rule_id = k.rule_id RETURNING 1)
    SELECT pg_catalog.count(*) INTO purged FROM d;
    WITH k AS (SELECT x.rclass, x.hour, x.rule_id FROM public.rule_eval_stats x
                WHERE x.org_id = o AND x.rclass <> cur AND x.hour >= fl
                  AND x.hour < pg_catalog.date_trunc('hour', pg_catalog.now(), 'UTC') - interval '1 hour'
                ORDER BY x.hour LIMIT (lim - purged) FOR UPDATE SKIP LOCKED),
         b AS (DELETE FROM public.rule_eval_stats x USING k
                WHERE x.org_id = o AND x.rclass = k.rclass AND x.hour = k.hour AND x.rule_id = k.rule_id RETURNING x.*),
         i AS (INSERT INTO public.rule_eval_stats AS s (org_id, rclass, hour, rule_id, evals, errors, late, missed, missed_ranges,
                 dur_sum_ms, dur_max_ms)
               SELECT b.org_id, cur, b.hour, b.rule_id, b.evals, b.errors, b.late, b.missed, b.missed_ranges, b.dur_sum_ms, b.dur_max_ms
                 FROM b
               ON CONFLICT (org_id, rclass, hour, rule_id) DO UPDATE SET evals = s.evals + EXCLUDED.evals,
                 errors = s.errors + EXCLUDED.errors, late = s.late + EXCLUDED.late, missed = s.missed + EXCLUDED.missed,
                 missed_ranges = s.missed_ranges || EXCLUDED.missed_ranges, dur_sum_ms = s.dur_sum_ms + EXCLUDED.dur_sum_ms,
                 dur_max_ms = greatest(s.dur_max_ms, EXCLUDED.dur_max_ms))
    SELECT pg_catalog.count(*) INTO moved FROM b;
    remaining := EXISTS (SELECT 1 FROM public.rule_eval_stats x WHERE x.org_id = o AND x.rclass <> cur);
  END IF;

  UPDATE public.retention_policies p SET purged_rows = p.purged_rows + purged, moved_rows = p.moved_rows + moved
   WHERE p.org_id = o AND p.domain = dom;
  INSERT INTO public.retention_progress AS w (org_id, domain, tbl, last_worked_at, clean, changed_at)
  VALUES (o, dom, unit, pg_catalog.clock_timestamp(), purged + moved = 0 AND NOT remaining, pol.changed_at)
  ON CONFLICT (org_id, domain, tbl) DO UPDATE SET last_worked_at = EXCLUDED.last_worked_at, clean = EXCLUDED.clean,
    changed_at = EXCLUDED.changed_at;
  PERFORM pg_catalog.set_config('pulsus.retention_converge', '', true);
END $$;
-- +goose StatementEnd
