-- +goose Up
-- The notification delivery engine (#572, T11 §4.6, §4.13.2, ADR-0073 §4, ADR-0074): contact
-- points (written by the contact-point API, #600), the delivery jobs the dispatcher enqueues (#601)
-- and every replica's workers claim, and the attempt rows (class 13, monthly). alerting_org_ids()
-- lists the organisations the workers claim for. New, empty tables, one new function and two
-- functions replaced with the same signatures: no backfill and no lock on an existing table's
-- data (T11-012, T11-013).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

-- integrations is a list of {uid, kind, disabled, settings}; a secret setting holds {"ref": uuid}
-- of a secrets row owned by (contact_points, id, "<integration uid>.<key>"). delivery is
-- {retries, timeoutSeconds, sendResolved}.
CREATE TABLE contact_points (org_id uuid NOT NULL, id uuid NOT NULL,
  uid text NOT NULL CHECK (uid ~ '^[a-z0-9-]{1,40}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  integrations jsonb NOT NULL, delivery jsonb NOT NULL,
  is_default boolean NOT NULL DEFAULT false, is_fallback boolean NOT NULL DEFAULT false,
  version bigint NOT NULL, managed_by text,
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, deleted_at timestamptz,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE UNIQUE INDEX contact_points_default ON contact_points (org_id) WHERE is_default AND deleted_at IS NULL;

-- One job per notification and integration (ADR-0073 §4): idem_key is the delivery key,
-- attempt counts the sends started (marks written), lost_resends the unknown outcomes so far (no
-- cap, ADR-0074). body is rendered once and sent byte-identical on every attempt; NULL until the
-- first claim renders it. claim_token fences every write of a claim.
CREATE TABLE delivery_jobs (org_id uuid NOT NULL, id uuid NOT NULL,
  idem_key bytea NOT NULL CHECK (octet_length(idem_key) = 32),
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL,
  -- the integration's index in the contact point (at most a few): an index, never a count
  -- squawk-ignore prefer-bigint-over-smallint
  integration_idx smallint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('notification','test')), due_at timestamptz NOT NULL,
  attempt bigint NOT NULL DEFAULT 0,
  max_attempts bigint NOT NULL CHECK (max_attempts BETWEEN 1 AND 11),
  lost_resends bigint NOT NULL DEFAULT 0,
  -- an unknown outcome converted by a claim and not yet decided (resend or test failure): the
  -- next claimant honours it even when the converting claimant died before deciding
  unknown_pending boolean NOT NULL DEFAULT false,
  timeout_ms bigint NOT NULL CHECK (timeout_ms BETWEEN 1000 AND 30000), expires_at timestamptz NOT NULL,
  body bytea CHECK (octet_length(body) <= 4194304), body_hash bytea,
  claimed_by uuid, claim_token bigint NOT NULL DEFAULT 0, claim_expires_at timestamptz,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed','expired')),
  done_at timestamptz, last_error text, fencing bigint NOT NULL, payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (done_at IS NULL)),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, idem_key));
CREATE INDEX delivery_jobs_due ON delivery_jobs (org_id, due_at) WHERE done_at IS NULL;

-- One row per send (attempt ≥ 1, written in_flight before the send and updated with its outcome;
-- unknown when its claim expired first) and per decision (attempt 0). No response body text is
-- kept: the status, the content type class and the length (T16-016). (job_id, attempt) is unique
-- by construction: attempt is incremented under the job row's lock by the statement that writes
-- the mark.
CREATE TABLE notification_deliveries (org_id uuid NOT NULL, rclass bigint NOT NULL, at timestamptz NOT NULL,
  id uuid NOT NULL, incident_id uuid, rule_id uuid, labels_hash bytea, group_key bytea NOT NULL,
  route_id text NOT NULL, route_path text[] NOT NULL, contact_point_id uuid,
  -- the integration's index in the contact point: an index, never a count
  -- squawk-ignore prefer-bigint-over-smallint
  integration_idx smallint,
  integration_kind text, attempt bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('delivered','retrying','failed','rate_limited','coalesced','muted','silenced',
    'inhibited','test','in_flight','unknown','expired')),
  reason text, response_code bigint,
  response_content_type text CHECK (response_content_type IN ('json','text','html','xml','other','none')),
  response_length bigint, latency_ms bigint, payload_hash bytea, error text, error_class text, job_id uuid,
  fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, at, id)) PARTITION BY LIST (rclass);
CREATE TABLE notification_deliveries_r13 PARTITION OF notification_deliveries FOR VALUES IN (13) PARTITION BY RANGE (at);
CREATE INDEX notification_deliveries_cp ON notification_deliveries (org_id, contact_point_id, at);
CREATE INDEX notification_deliveries_incident ON notification_deliveries (org_id, incident_id, at) WHERE incident_id IS NOT NULL;
CREATE INDEX notification_deliveries_instance ON notification_deliveries (org_id, rule_id, labels_hash, at);
CREATE INDEX notification_deliveries_job ON notification_deliveries (org_id, job_id, attempt);

-- RLS template (T11-003); the attempt rows carry the alert_history floor (T11-010).
ALTER TABLE contact_points ENABLE ROW LEVEL SECURITY;  ALTER TABLE contact_points FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON contact_points USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE delivery_jobs ENABLE ROW LEVEL SECURITY;  ALTER TABLE delivery_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON delivery_jobs USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notification_deliveries ENABLE ROW LEVEL SECURITY;  ALTER TABLE notification_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notification_deliveries
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());
ALTER TABLE notification_deliveries_r13 ENABLE ROW LEVEL SECURITY;  ALTER TABLE notification_deliveries_r13 FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON notification_deliveries_r13
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')) WITH CHECK (org_id = pulsus_org());

-- Organisation-owned secrets (#572): the per-organisation key of the webhook's groupKey HMAC is
-- sealed in secrets under owner_table 'orgs'. The CHECK widens; every existing row satisfies it,
-- so it is added NOT VALID (no scan) and validated in the next release.
-- The constraint is replaced by a wider one in the same transaction: no client loses a guarantee.
-- squawk-ignore ban-drop-constraint
ALTER TABLE secrets DROP CONSTRAINT secrets_owner_table_check;
ALTER TABLE secrets ADD CONSTRAINT secrets_owner_table_check CHECK (owner_table IN ('contact_points', 'orgs')) NOT VALID;

-- The delivery workers' list of organisations (T11 §4.6): ids only, read under the same gate as
-- rules_for_eval (the rules_for_eval policy on orgs, set around this one read and cleared). The
-- workers then claim per organisation in an organisation-bound transaction.
-- +goose StatementBegin
CREATE FUNCTION public.alerting_org_ids() RETURNS SETOF uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ids uuid[];
BEGIN
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  SELECT pg_catalog.array_agg(x.id ORDER BY x.id) INTO ids FROM public.orgs x WHERE x.deleted_at IS NULL;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
  RETURN QUERY SELECT u FROM pg_catalog.unnest(COALESCE(ids, '{}'::uuid[])) AS u;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.alerting_org_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.alerting_org_ids() TO pulsus_app;

-- +goose StatementBegin
-- The state of an alerting leaf (as pulsus_audit_leaf_state): a relation is accepted only if it
-- is an ordinary table, a direct child of parent, owned by pulsus_owner, with exactly [lo, hi).
CREATE OR REPLACE FUNCTION public.pulsus_alerting_leaf_state(parent text, leaf text, lo timestamptz, hi timestamptz) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp SET "TimeZone" = 'UTC' SET "DateStyle" = 'ISO, YMD' AS $$
DECLARE
  rel regclass := pg_catalog.to_regclass('public.' || leaf);
  want text := pg_catalog.format('FOR VALUES FROM (%L) TO (%L)', lo::text, hi::text);
  ok boolean;
BEGIN
  IF parent NOT IN ('alert_transitions_r13', 'rule_eval_stats_r30', 'notification_deliveries_r13') THEN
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
-- Keeps the class-13 transitions and delivery leaves (monthly, current + 3) and the class-30 stats
-- leaves (daily, current + 7), and drops leaves whose whole range is older than 13 months and 30
-- days (T11-008, T11-021). Replaced by migration 11 to add the delivery leaves (#572). Definer: trusted search_path, every object schema-qualified.
CREATE OR REPLACE FUNCTION public.pulsus_alerting_partitions_maintain(OUT created int, OUT dropped int)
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
      ('rule_eval_stats_r30', 'hour', 'eval_health', 'day', 7, 'YYYY_MM_DD', pg_catalog.make_interval(days => 30)),
      ('notification_deliveries_r13', 'at', 'alert_history', 'month', 3, 'YYYY_MM', pg_catalog.make_interval(months => 13)))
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


REVOKE ALL ON notification_deliveries_r13 FROM PUBLIC, pulsus_app;
GRANT SELECT, INSERT, UPDATE ON contact_points TO pulsus_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON delivery_jobs TO pulsus_app;
-- Attempt rows: inserted, and only their outcome columns updated (a late result, ADR-0074).
GRANT SELECT, INSERT ON notification_deliveries TO pulsus_app;
GRANT UPDATE (status, response_code, response_content_type, response_length, latency_ms, error, error_class)
  ON notification_deliveries TO pulsus_app;
