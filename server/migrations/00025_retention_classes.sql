-- +goose Up
-- Per-organisation retention classes (#641, T11-009, T11-010, T11-008, T11-021, ALR-084, ENT-020):
-- retention_policies holds an organisation's class per domain (alert_history 3, 6, 13, 25 or 37
-- months; eval_health 30 days, and 90 days staged for the next release) and retention_progress
-- the converge job's rotation (one row per policy and converge unit). pulsus_bind_org binds the
-- organisation, its classes and its floors transaction-locally; every insert stamps
-- pulsus_rclass('<domain>'). The org_isolation policy of the five history parents also requires
-- the committed policy floor (pulsus_policy_floor), so every binary, the previous release's
-- included, reads no row older than the organisation's retention from the commit on. The
-- maintenance keeps a leaf window per class in use and drops an expired leaf only after locking it
-- and proving no organisation of another class still needs its rows (the hold probe).
-- pulsus_retention_converge purges and moves a bound organisation's rows of other classes. New,
-- empty tables, policies and functions: metadata only, no backfill and no lock on an existing
-- table's data (T11-012, T11-013). The previous release's binary serves this schema: it stamps class 13 and
-- 30 (which the converge job moves), binds its own 13-month and 30-day session floors (the policy
-- floor still applies) and its maintenance call reads created and dropped only. There is no Down
-- section (T11-012): the reverse is restoring the replaced functions and policies and dropping the
-- two tables, which loses only the policies.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- One row per (organisation, domain) that ever had a policy written. floor_min keeps what had
-- already expired under a shorter class hidden after a change to a longer one; converged_at is
-- set once every converge unit of the domain was found clean at this changed_at.
CREATE TABLE retention_policies (org_id uuid NOT NULL REFERENCES orgs (id),
  domain text NOT NULL CHECK (domain IN ('alert_history','eval_health')),
  rclass bigint NOT NULL, changed_at timestamptz NOT NULL, changed_by uuid,
  floor_min timestamptz, converged_at timestamptz,
  purged_rows bigint NOT NULL DEFAULT 0, moved_rows bigint NOT NULL DEFAULT 0,
  CHECK ((domain = 'alert_history' AND rclass IN (3,6,13,25,37)) OR (domain = 'eval_health' AND rclass IN (30,90))),
  PRIMARY KEY (org_id, domain));
ALTER TABLE retention_policies ENABLE ROW LEVEL SECURITY;  ALTER TABLE retention_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON retention_policies USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
-- The maintenance and the pending list read every organisation's policy under rules_for_eval.
CREATE POLICY retention_classes ON retention_policies FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
GRANT SELECT, INSERT, UPDATE ON retention_policies TO pulsus_app;

-- The converge rotation: one row per (policy, unit) visited. clean is the last visit's finding
-- (nothing purged or moved and nothing of another class left); changed_at is the policy version
-- the visit ran under, so a visit under an older version never counts towards convergence.
CREATE TABLE retention_progress (org_id uuid NOT NULL, domain text NOT NULL, tbl text NOT NULL,
  last_worked_at timestamptz NOT NULL, clean boolean NOT NULL, changed_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, domain, tbl), FOREIGN KEY (org_id, domain) REFERENCES retention_policies ON DELETE CASCADE);
ALTER TABLE retention_progress ENABLE ROW LEVEL SECURITY;  ALTER TABLE retention_progress FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON retention_progress USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY retention_classes ON retention_progress FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
GRANT SELECT, INSERT, UPDATE ON retention_progress TO pulsus_app;

-- +goose StatementBegin
-- The default class of a domain (T11 Table 4.11a): 13 months of alert history, 30 days of
-- evaluation health; NULL for any other domain.
CREATE FUNCTION public.pulsus_retention_default(domain text) RETURNS bigint
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT CASE domain WHEN 'alert_history' THEN 13 WHEN 'eval_health' THEN 30 END::bigint $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The floor of a class: now less the class's months (days for eval_health), computed in UTC, and
-- never below floor_min. A NULL class is a NULL floor (every row hidden: fail closed).
CREATE FUNCTION public.pulsus_retention_floor(domain text, rclass bigint, floor_min timestamptz) RETURNS timestamptz
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT greatest(((pg_catalog.now() AT TIME ZONE 'UTC') - CASE domain
      WHEN 'eval_health' THEN pg_catalog.make_interval(days => rclass::int)
      ELSE pg_catalog.make_interval(months => rclass::int) END) AT TIME ZONE 'UTC', floor_min) $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The bound organisation's committed policy floor of a domain, the default class's without a row.
-- Invoker (the app role reads its own organisation's row under RLS; nothing else), STABLE, with a
-- pinned search_path (never inlined). The policy quals read it as an uncorrelated scalar subquery:
-- once per statement (an InitPlan), against the statement's snapshot (under READ COMMITTED the
-- latest committed policy). It reads no session setting, so no session can lower it. Not
-- LEAKPROOF.
CREATE FUNCTION public.pulsus_policy_floor(domain text) RETURNS timestamptz
  LANGUAGE sql STABLE COST 5 SET search_path = pg_catalog, pg_temp
  AS $$ SELECT COALESCE(
    (SELECT public.pulsus_retention_floor(p.domain, p.rclass, p.floor_min) FROM public.retention_policies p
      WHERE p.org_id = public.pulsus_org() AND p.domain = $1),
    public.pulsus_retention_floor($1, public.pulsus_retention_default($1), NULL)) $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- The class every insert of a domain stamps, as pulsus_bind_org bound it; unset is NULL, which
-- the NOT NULL rclass refuses (fail closed).
CREATE FUNCTION public.pulsus_rclass(domain text) RETURNS bigint
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT nullif(pg_catalog.current_setting('pulsus.rclass.' || domain, true), '')::bigint $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Binds a transaction to org (T11-003, T11-009, T11-010): pulsus.org_id, the audit floor as given,
-- and per alerting domain its class (the default without a policy row) and floor, all
-- transaction-local. Invoker: the policy row is read under the caller's own RLS.
CREATE FUNCTION public.pulsus_bind_org(org uuid, audit_floor timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d text;
  cls bigint;
  fmin timestamptz;
BEGIN
  PERFORM pg_catalog.set_config('pulsus.org_id', org::text, true);
  PERFORM pg_catalog.set_config('pulsus.floor.audit',
    pg_catalog.to_char(audit_floor AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), true);
  FOREACH d IN ARRAY ARRAY['alert_history', 'eval_health'] LOOP
    SELECT p.rclass, p.floor_min INTO cls, fmin FROM public.retention_policies p WHERE p.org_id = org AND p.domain = d;
    IF NOT FOUND THEN
      cls := public.pulsus_retention_default(d);
      fmin := NULL;
    END IF;
    PERFORM pg_catalog.set_config('pulsus.rclass.' || d, cls::text, true);
    PERFORM pg_catalog.set_config('pulsus.floor.' || d,
      pg_catalog.to_char(public.pulsus_retention_floor(d, cls, fmin) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), true);
  END LOOP;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_retention_default(text), public.pulsus_retention_floor(text, bigint, timestamptz),
  public.pulsus_policy_floor(text), public.pulsus_rclass(text), public.pulsus_bind_org(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_retention_default(text), public.pulsus_retention_floor(text, bigint, timestamptz),
  public.pulsus_policy_floor(text), public.pulsus_rclass(text), public.pulsus_bind_org(uuid, timestamptz) TO pulsus_app;

-- >=| is timestamptz >= (timestamptz_ge, leakproof) with neqsel as its estimator: a comparison
-- with the policy floor, an InitPlan parameter the planner cannot know, is estimated to keep
-- nearly every row instead of the default third, so the session floor beside it keeps the row
-- estimates, index conditions and pruning it had alone.
CREATE OPERATOR public.>=| (LEFTARG = timestamptz, RIGHTARG = timestamptz, FUNCTION = pg_catalog.timestamptz_ge,
  RESTRICT = pg_catalog.neqsel, JOIN = pg_catalog.neqjoinsel);

-- The converge function's own access: a bound organisation's rows of every class and age, only
-- while pulsus.retention_converge is on (it sets and clears it); delivery_jobs for the live-job
-- check. The hold probe: every organisation's rows, under rules_for_eval, EXISTS only.
CREATE POLICY retention_converge ON alert_transitions FOR ALL TO pulsus_owner
  USING (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on')
  WITH CHECK (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on');
CREATE POLICY retention_converge ON notification_deliveries FOR ALL TO pulsus_owner
  USING (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on')
  WITH CHECK (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on');
CREATE POLICY retention_converge ON notification_job_log FOR ALL TO pulsus_owner
  USING (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on')
  WITH CHECK (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on');
CREATE POLICY retention_converge ON alert_notifications FOR ALL TO pulsus_owner
  USING (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on')
  WITH CHECK (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on');
CREATE POLICY retention_converge ON rule_eval_stats FOR ALL TO pulsus_owner
  USING (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on')
  WITH CHECK (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on');
CREATE POLICY retention_converge ON delivery_jobs FOR SELECT TO pulsus_owner
  USING (org_id = public.pulsus_org() AND pg_catalog.current_setting('pulsus.retention_converge', true) = 'on');
CREATE POLICY retention_hold ON alert_transitions FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
CREATE POLICY retention_hold ON notification_deliveries FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
CREATE POLICY retention_hold ON notification_job_log FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
CREATE POLICY retention_hold ON alert_notifications FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');
CREATE POLICY retention_hold ON rule_eval_stats FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.rules_for_eval', true) = 'on');

-- The database-enforced floor (T11-010), for every session and binary: the session floor (row
-- estimates, index conditions, pruning) and, independently, the committed policy floor, read once
-- per statement (an InitPlan) and compared through >=|. It reads no session setting, so a
-- hand-set or stale session floor never reaches below it; for a session whose floor is below the
-- policy's (the previous release, or a value set by hand) the policy floor is a filter, not
-- pruning: correct, only slower.
ALTER POLICY org_isolation ON alert_transitions USING (org_id = pulsus_org()
  AND at >= pulsus_floor('alert_history') AND at OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor('alert_history')));
ALTER POLICY org_isolation ON notification_deliveries USING (org_id = pulsus_org()
  AND at >= pulsus_floor('alert_history') AND at OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor('alert_history')));
ALTER POLICY org_isolation ON notification_job_log USING (org_id = pulsus_org()
  AND at >= pulsus_floor('alert_history') AND at OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor('alert_history')));
ALTER POLICY org_isolation ON alert_notifications USING (org_id = pulsus_org()
  AND at >= pulsus_floor('alert_history') AND at OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor('alert_history')));
ALTER POLICY org_isolation ON rule_eval_stats USING (org_id = pulsus_org()
  AND hour >= pulsus_floor('eval_health') AND hour OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor('eval_health')));

-- +goose StatementBegin
-- The same policy on every class parent and leaf that exists now (the default classes' _r13 and
-- _r30 and their leaves); those the maintenance creates later get it from it. The application
-- role holds no privilege on a partition; this keeps the policies identical should one be
-- reached directly.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT t.relid::regclass AS rel, s.col, s.domain
             FROM (VALUES ('alert_transitions', 'at', 'alert_history'), ('notification_deliveries', 'at', 'alert_history'),
                          ('notification_job_log', 'at', 'alert_history'), ('alert_notifications', 'at', 'alert_history'),
                          ('rule_eval_stats', 'hour', 'eval_health')) AS s(tbl, col, domain),
                  LATERAL pg_catalog.pg_partition_tree(('public.' || s.tbl)::regclass) t
            WHERE t.level > 0 LOOP
    EXECUTE pg_catalog.format('ALTER POLICY org_isolation ON %s USING (org_id = public.pulsus_org() AND %I >= public.pulsus_floor(%L) AND %I OPERATOR(public.>=|) (SELECT public.pulsus_policy_floor(%L)))',
      r.rel, r.col, r.domain, r.col, r.domain);
  END LOOP;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- Keeps a notification job's log row current (migration 18), in whichever class the row is.
CREATE OR REPLACE FUNCTION pulsus_notification_job_log() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.notification_job_log
     SET outcome = CASE NEW.status WHEN 'pending' THEN 'retrying' ELSE NEW.status END,
         attempts = NEW.attempt, finished_at = NEW.done_at
   WHERE org_id = NEW.org_id AND at = NEW.created_at AND job_id = NEW.id;
  RETURN NULL;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- The state of an alerting leaf (migration 18), for the parents of every class of Table 4.11a.
CREATE OR REPLACE FUNCTION public.pulsus_alerting_leaf_state(parent text, leaf text, lo timestamptz, hi timestamptz) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp SET "TimeZone" = 'UTC' SET "DateStyle" = 'ISO, YMD' AS $$
DECLARE
  rel regclass := pg_catalog.to_regclass('public.' || leaf);
  want text := pg_catalog.format('FOR VALUES FROM (%L) TO (%L)', lo::text, hi::text);
  ok boolean;
BEGIN
  IF parent !~ '^(alert_transitions|notification_deliveries|notification_job_log|alert_notifications)_r(3|6|13|25|37)$'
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
CREATE FUNCTION public.pulsus_alerting_class_state(tbl text, cls bigint) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  rel regclass;
  ok boolean;
BEGIN
  IF cls IS NULL OR NOT ((tbl IN ('alert_transitions', 'notification_deliveries', 'notification_job_log', 'alert_notifications')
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
REVOKE ALL ON FUNCTION public.pulsus_alerting_class_state(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_alerting_class_state(text, bigint) TO pulsus_app;

-- The maintenance gains held and busy (new OUT parameters need a DROP); it is created again below
-- in the same transaction, and the previous release's SELECT created, dropped still works.
-- squawk-ignore ban-drop-function
DROP FUNCTION public.pulsus_alerting_partitions_maintain();
-- +goose StatementBegin
-- Keeps, per history table and class in use (the domain's default and every class of
-- retention_policies), the class parent (created when absent) and its leaves from the class's
-- retention back to 3 months ahead (7 days for the daily stats), and drops a leaf of any existing
-- class parent whose whole range is older than that class's retention (T11-008, T11-021): it locks
-- the class parent and the leaf (5 s, else the leaf counts busy and waits for the next run), then
-- keeps the leaf (held) while an organisation of another class still has rows in it within its
-- own retention, not yet moved. Definer: trusted search_path, every object schema-qualified.
CREATE FUNCTION public.pulsus_alerting_partitions_maintain(OUT created int, OUT dropped int, OUT held int, OUT busy int)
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
REVOKE ALL ON FUNCTION public.pulsus_alerting_partitions_maintain() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_alerting_partitions_maintain() TO pulsus_app;

-- +goose StatementBegin
-- The converge rotation (§4.4 of plan #641): every (policy of a live organisation × converge
-- unit) pair, least recently worked first (never worked first). Read under rules_for_eval, which
-- it sets around the one read and clears.
CREATE FUNCTION public.pulsus_retention_pending()
  RETURNS TABLE (org_id uuid, domain text, tbl text, changed_at timestamptz, converged_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  RETURN QUERY
    SELECT p.org_id, p.domain, u.tbl, p.changed_at, p.converged_at
      FROM public.retention_policies p
      JOIN public.orgs g ON g.id = p.org_id AND g.deleted_at IS NULL
      JOIN (VALUES ('alert_history', 'alert_transitions'), ('alert_history', 'notification_deliveries'),
                   ('alert_history', 'notification_jobs'), ('eval_health', 'rule_eval_stats')) AS u(domain, tbl)
        ON u.domain = p.domain
      LEFT JOIN public.retention_progress w ON w.org_id = p.org_id AND w.domain = p.domain AND w.tbl = u.tbl
     ORDER BY w.last_worked_at NULLS FIRST, p.org_id, p.domain, u.tbl;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_retention_pending() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_retention_pending() TO pulsus_app;

-- +goose StatementBegin
-- One converge batch of the bound organisation for one unit (alert_transitions,
-- notification_deliveries, notification_jobs: the job log and its members together,
-- rule_eval_stats): under the policy row's lock, purges at most lim rows of other classes below
-- the class's floor and moves at most the rest of lim settled rows of other classes into the
-- current class, oldest first, skipping locked rows; then records the counts and the unit's
-- progress (clean: nothing done and nothing of another class left) under the policy's changed_at.
-- No policy row: nothing to do. 22023 without an organisation, for an unknown unit or a lim
-- outside 1–10000.
CREATE FUNCTION public.pulsus_retention_converge(unit text, lim int, OUT purged bigint, OUT moved bigint, OUT remaining boolean)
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
  dom := CASE unit WHEN 'alert_transitions' THEN 'alert_history' WHEN 'notification_deliveries' THEN 'alert_history'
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
                 incident_id, actor_kind, actor_id, labels, fencing, data_status)
               SELECT b.org_id, cur, b.at, b.id, b.rule_id, b.rule_version, b.labels_hash, b.kind, b.from_state,
                 b.to_state, b.from_since, b.flags_before, b.flags_after, b.active_at, b.value, b.threshold, b.severity, b.entity_id,
                 b.tenant_binding_id, b.incident_id, b.actor_kind, b.actor_id, b.labels, b.fencing, b.data_status FROM b
               ON CONFLICT DO NOTHING)
    SELECT pg_catalog.count(*) INTO moved FROM b;
    remaining := EXISTS (SELECT 1 FROM public.alert_transitions x WHERE x.org_id = o AND x.rclass <> cur);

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
REVOKE ALL ON FUNCTION public.pulsus_retention_converge(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_retention_converge(text, int) TO pulsus_app;
