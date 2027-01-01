-- +goose Up
-- How long an organisation keeps its audit log: 13 (the default), 25, 37, 61 or 84 months (ENT-017, T11-008 to T11-010, T11-017, #992). Expand only (T11-012): a domain
-- more in retention_policies, columns that may be null, a new table, a trigger for the audit log's policy only, and the same functions with the same parameters. A schema-58 binary beside it binds and drops by these
-- functions, so it goes by the policies too; it can't change that of the audit log, as it doesn't know it. There is no Down section (T11-012).
--   Every entry stays in rclass 13, which is a name here and not a time. The floor hides what is older than the organisation's class, and a month is dropped once no organisation
--   keeps it: so that of one which keeps less stays on the disk, hidden, for as long as another keeps its own.
--   retention_policies.back_until, back_floor: until when a shorter class can be taken back, and the floor from before it. Until then nothing above that floor is dropped.
--     The trigger works both out, and floor_min, whoever changes the class and how.
--   install_state.audit_run_at, audit_run_since, audit_held: when months were last dropped or looked at, since when that has gone on steadily, and how many wait for it.
--   audit_chain_heads.new_since: when the log's first entry with a hash of the new form was written (store.AuditHash). The release before doesn't know it, and leaves it.
--   audit_chain_cuts: of each log whose first months are gone the last entry that went, which the oldest one left follows on from.
SET LOCAL lock_timeout = '1200ms';
SET LOCAL statement_timeout = '1min';

-- +goose StatementBegin
-- Both locks in one go, as in migrations 51, 55 and 57: every transaction reads the policies, and audited changes write the log. They wait behind this while it waits, so it
-- gives up after a moment, lets them pass and tries again. What follows is quick.
DO $$
BEGIN
  FOR i IN 1..35 LOOP
    BEGIN
      LOCK TABLE ONLY public.audit_events, public.audit_chain_heads, public.retention_policies, public.install_state IN ACCESS EXCLUSIVE MODE;
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF i = 35 THEN
        RAISE;
      END IF;
    END;
    PERFORM pg_catalog.pg_sleep(0.2);
  END LOOP;
END $$;
-- +goose StatementEnd

ALTER TABLE retention_policies ADD COLUMN back_until timestamptz, ADD COLUMN back_floor timestamptz;
ALTER TABLE audit_chain_heads ADD COLUMN new_since timestamptz;
ALTER TABLE install_state ADD COLUMN audit_run_at timestamptz, ADD COLUMN audit_run_since timestamptz, ADD COLUMN audit_held bigint;
-- Both are replaced in the same transaction by one that allows more.
-- squawk-ignore ban-drop-constraint
ALTER TABLE retention_policies DROP CONSTRAINT retention_policies_domain_check, DROP CONSTRAINT retention_policies_check;
-- squawk-ignore constraint-missing-not-valid
ALTER TABLE retention_policies ADD CONSTRAINT retention_policies_check CHECK ((domain = 'alert_history' AND rclass IN (3,6,13,25,37))
  OR (domain = 'eval_health' AND rclass IN (30,90)) OR (domain = 'audit' AND rclass IN (13,25,37,61,84)));

CREATE TABLE audit_chain_cuts (org_id uuid PRIMARY KEY REFERENCES orgs (id), at timestamptz NOT NULL,
  hash bytea NOT NULL CHECK (octet_length(hash) = 32));
ALTER TABLE audit_chain_cuts ENABLE ROW LEVEL SECURITY;  ALTER TABLE audit_chain_cuts FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON audit_chain_cuts USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
GRANT SELECT ON audit_chain_cuts TO pulsus_app;    -- only the function that drops writes it
-- That function runs as the owner, and needs to read every log and write every cut.
CREATE POLICY audit_maintain ON audit_chain_cuts TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.audit_maintain', true) = 'on') WITH CHECK (pg_catalog.current_setting('pulsus.audit_maintain', true) = 'on');
CREATE POLICY audit_maintain ON audit_events FOR SELECT TO pulsus_owner
  USING (pg_catalog.current_setting('pulsus.audit_maintain', true) = 'on');

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.pulsus_retention_default(domain text) RETURNS bigint
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT CASE domain WHEN 'alert_history' THEN 13 WHEN 'eval_health' THEN 30 WHEN 'audit' THEN 13 END::bigint $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- A class of the audit log: a shorter one hides at once what is older, and what was seen stays on the disk for 7 days. Until they are over every longer class shows it again,
-- whatever was chosen in between; after that a longer class holds from then on only. What the statement itself has for the three columns doesn't count.
CREATE FUNCTION public.pulsus_audit_class() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  was bigint := public.pulsus_retention_default('audit');           -- an organisation without a row
  seen timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.org_id, OLD.domain) IS DISTINCT FROM (NEW.org_id, NEW.domain) THEN
    RAISE EXCEPTION 'a retention policy stays that of its organisation and domain' USING ERRCODE = '22023';
  END IF;
  IF NEW.domain <> 'audit'
    -- A restore of the data alone: what the owner or a superuser inserts is as it was.
    OR TG_OP = 'INSERT' AND pg_catalog.pg_has_role(current_user, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE') THEN
    RETURN NEW;
  END IF;
  NEW.floor_min := NULL; NEW.back_until := NULL; NEW.back_floor := NULL;
  IF TG_OP = 'UPDATE' THEN
    was := OLD.rclass;
    NEW.floor_min := OLD.floor_min;
    IF OLD.back_until > pg_catalog.clock_timestamp() THEN
      NEW.back_until := OLD.back_until; NEW.back_floor := OLD.back_floor;
    END IF;
  END IF;
  seen := public.pulsus_retention_floor('audit', was, NEW.floor_min);
  IF NEW.rclass < was THEN
    NEW.back_floor := least(seen, NEW.back_floor);
    NEW.back_until := pg_catalog.now() + interval '168 hours';
  ELSIF NEW.rclass > was THEN
    NEW.floor_min := coalesce(NEW.back_floor, seen);
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_audit_class() FROM PUBLIC;
CREATE TRIGGER retention_policies_audit BEFORE INSERT OR UPDATE ON retention_policies FOR EACH ROW EXECUTE FUNCTION public.pulsus_audit_class();
-- +goose StatementBegin
-- Until when a longer class would show entries again that a shorter one hid, null if none would: the class isn't as long as that which showed them at the time.
CREATE FUNCTION public.pulsus_audit_back(rclass bigint, floor_min timestamptz, back_until timestamptz, back_floor timestamptz) RETURNS timestamptz
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN back_until > pg_catalog.now() AND public.pulsus_retention_floor('audit', rclass, floor_min) > back_floor
    AND ((back_until - interval '168 hours') AT TIME ZONE 'UTC' - pg_catalog.make_interval(months => rclass::int)) AT TIME ZONE 'UTC' > back_floor THEN back_until END $$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION public.pulsus_audit_back(bigint, timestamptz, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pulsus_audit_back(bigint, timestamptz, timestamptz, timestamptz) TO pulsus_app;
-- +goose StatementBegin
-- As before, but the floor of the audit log is that of the organisation's policy, or of the default class. audit_floor isn't used any more: a binary of a release before works it
-- out for 13 months, and at the end of a month by another calendar than the one that drops.
CREATE OR REPLACE FUNCTION public.pulsus_bind_settings(org uuid, audit_floor timestamptz) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  d text;
  cls bigint;
  fmin timestamptz;
BEGIN
  PERFORM pg_catalog.set_config('pulsus.org_id', org::text, true);
  FOREACH d IN ARRAY ARRAY['alert_history', 'eval_health', 'audit'] LOOP
    SELECT p.rclass, p.floor_min INTO cls, fmin FROM public.retention_policies p WHERE p.org_id = org AND p.domain = d;
    IF NOT FOUND THEN
      cls := public.pulsus_retention_default(d);
      fmin := NULL;
    END IF;
    IF d <> 'audit' THEN                                            -- whose entries are all stamped 13
      PERFORM pg_catalog.set_config('pulsus.rclass.' || d, cls::text, true);
    END IF;
    PERFORM pg_catalog.set_config('pulsus.floor.' || d,
      pg_catalog.to_char(public.pulsus_retention_floor(d, cls, fmin) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), true);
  END LOOP;
END $$;
-- +goose StatementEnd
-- +goose StatementBegin
-- Migration 2's, with another rule for what is dropped: a month that is over for every organisation, by its class and by what it can still take back. Before it goes, the last
-- entry of each log in it becomes the cut. Changes of a class hold the same advisory lock, so none happens meanwhile.
-- What is over goes by the clock, so none goes while the clock may have jumped: if the last run was more than 2 days ago, or is as far ahead, months wait (audit_held) until the
-- runs have been going on steadily for a day. That is so too when no server ran for days, and harms nothing.
CREATE OR REPLACE FUNCTION public.pulsus_audit_partitions_maintain(months_ahead int,
    OUT created int, OUT dropped int, OUT horizon int)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '5s' SET "TimeZone" = 'UTC' AS $$
DECLARE
  first date := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC')::date;
  m date; leaf text; st text; r record; lo timestamptz; hi timestamptz;
  steady boolean; held int := 0;
  kept timestamptz := public.pulsus_retention_floor('audit', public.pulsus_retention_default('audit'), NULL);
BEGIN
  created := 0; dropped := 0;
  IF months_ahead IS NULL OR months_ahead < 1 OR months_ahead > 12 THEN
    RAISE EXCEPTION 'months_ahead must be between 1 and 12' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(8103502347670585347);   -- "pulsus" + 3
  FOR i IN 0..months_ahead LOOP                                     -- create ahead (T11-021)
    m := (first + pg_catalog.make_interval(months => i))::date;
    leaf := 'audit_events_r13_' || pg_catalog.to_char(m, 'YYYY_MM');
    st := public.pulsus_audit_leaf_state(m);
    IF st = 'collision' THEN
      RAISE EXCEPTION 'audit_partition_collision: public.% exists but is not the expected partition', leaf
        USING ERRCODE = 'PD001';
    END IF;
    CONTINUE WHEN st = 'ok';
    EXECUTE pg_catalog.format('CREATE TABLE public.%I PARTITION OF public.audit_events_r13 FOR VALUES FROM (%L) TO (%L)',
      leaf, m::timestamp AT TIME ZONE 'UTC', (m + interval '1 month')::timestamp AT TIME ZONE 'UTC');
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', leaf);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', leaf);
    EXECUTE pg_catalog.format('CREATE POLICY org_isolation ON public.%I USING (org_id = public.pulsus_org() AND at >= public.pulsus_floor(%L)) WITH CHECK (org_id = public.pulsus_org())', leaf, 'audit');
    EXECUTE pg_catalog.format('REVOKE ALL ON public.%I FROM PUBLIC, pulsus_app', leaf);
    created := created + 1;
  END LOOP;
  -- Row security is forced on the owner too: without these it would see no policy and no entry, and drop what somebody keeps.
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
       WHERE p.polrelid = 'public.retention_policies'::pg_catalog.regclass AND p.polname = 'retention_classes'
          OR p.polrelid IN ('public.audit_events'::pg_catalog.regclass, 'public.audit_chain_cuts'::pg_catalog.regclass) AND p.polname = 'audit_maintain') <> 3 THEN
    RAISE EXCEPTION 'audit_maintain_rights: a policy of retention_policies, audit_events or audit_chain_cuts is missing; nothing is dropped' USING ERRCODE = 'PD001';
  END IF;
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
  PERFORM pg_catalog.set_config('pulsus.audit_maintain', 'on', true);
  SELECT least(kept, pg_catalog.min(public.pulsus_retention_floor('audit', p.rclass, p.floor_min)),
               pg_catalog.min(p.back_floor) FILTER (WHERE p.back_until > pg_catalog.now()))
    INTO kept FROM public.retention_policies p WHERE p.domain = 'audit';
  UPDATE public.install_state i SET audit_run_at = pg_catalog.now(), audit_run_since = CASE
      WHEN i.audit_run_at IS NULL THEN pg_catalog.now() - interval '24 hours'                       -- the first run of all
      WHEN i.audit_run_at BETWEEN pg_catalog.now() - interval '48 hours' AND pg_catalog.now() + interval '48 hours' THEN i.audit_run_since
      ELSE pg_catalog.now() END
    RETURNING i.audit_run_since <= pg_catalog.now() - interval '24 hours' INTO steady;
  FOR r IN SELECT c.relname FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
           WHERE i.inhparent = 'public.audit_events_r13'::pg_catalog.regclass
             AND c.relname ~ '^audit_events_r13_[0-9]{4}_[0-9]{2}$' ORDER BY c.relname LOOP          -- drop expired (T11-008)
    m := pg_catalog.to_date(pg_catalog.right(r.relname, 7), 'YYYY_MM');
    lo := m::timestamp AT TIME ZONE 'UTC';
    hi := (m + interval '1 month')::timestamp AT TIME ZONE 'UTC';
    EXIT WHEN hi > kept;
    IF NOT steady THEN                                              -- null, so dropped, before the installation is seeded: no entries
      held := held + 1;
      CONTINUE;
    END IF;
    IF public.pulsus_audit_leaf_state(m) <> 'ok' THEN
      RAISE EXCEPTION 'audit_partition_collision: public.% exists but is not the expected partition', r.relname
        USING ERRCODE = 'PD001';
    END IF;
    -- From one organisation to the next by the primary key, however many entries each has.
    INSERT INTO public.audit_chain_cuts AS c (org_id, at, hash)
    WITH RECURSIVE o (id) AS (
      (SELECT e.org_id FROM public.audit_events e WHERE e.rclass = 13 AND e.at >= lo AND e.at < hi ORDER BY e.org_id LIMIT 1)
      UNION ALL
      SELECT (SELECT e.org_id FROM public.audit_events e WHERE e.rclass = 13 AND e.at >= lo AND e.at < hi AND e.org_id > o.id ORDER BY e.org_id LIMIT 1)
        FROM o WHERE o.id IS NOT NULL)
    SELECT o.id, l.at, l.hash FROM o CROSS JOIN LATERAL (SELECT e.at, e.hash FROM public.audit_events e
      WHERE e.org_id = o.id AND e.rclass = 13 AND e.at >= lo AND e.at < hi ORDER BY e.at DESC LIMIT 1) l
    ON CONFLICT (org_id) DO UPDATE SET at = excluded.at, hash = excluded.hash WHERE c.at < excluded.at;
    EXECUTE pg_catalog.format('ALTER TABLE public.audit_events_r13 DETACH PARTITION public.%I', r.relname);
    EXECUTE pg_catalog.format('DROP TABLE public.%I', r.relname);
    dropped := dropped + 1;
  END LOOP;
  UPDATE public.install_state i SET audit_held = held;
  PERFORM pg_catalog.set_config('pulsus.audit_maintain', '', true);
  PERFORM pg_catalog.set_config('pulsus.rules_for_eval', '', true);
  horizon := public.pulsus_audit_partition_horizon();
END $$;
-- +goose StatementEnd

-- The cuts of the logs that have lost months already: what their oldest entry follows on from. Of when that one was, only that it was earlier is known, and in a month that was
-- over for 13 months: no cut is ever newer than that, which the check of the log relies on.
SELECT pg_catalog.set_config('pulsus.audit_maintain', 'on', true), pg_catalog.set_config('pulsus.rules_for_eval', 'on', true);
INSERT INTO audit_chain_cuts (org_id, at, hash)
SELECT o.id, least(e.at, pg_catalog.date_trunc('month', pulsus_retention_floor('audit', 13, NULL) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 microsecond', e.prev_hash FROM orgs o
  CROSS JOIN LATERAL (SELECT a.at, a.prev_hash FROM audit_events a WHERE a.org_id = o.id AND a.rclass = 13 ORDER BY a.at LIMIT 1) e
 WHERE e.prev_hash IS NOT NULL;
-- +goose StatementBegin
-- Of a log of which every month is gone the head has the last entry. Its table is read one organisation at a time, as row security has it.
DO $$
DECLARE o uuid;
BEGIN
  FOR o IN SELECT id FROM public.orgs LOOP
    PERFORM pg_catalog.set_config('pulsus.org_id', o::text, true);
    INSERT INTO public.audit_chain_cuts (org_id, at, hash)
    SELECT h.org_id, h.last_at, h.last_hash FROM public.audit_chain_heads h
     WHERE h.org_id = o AND NOT EXISTS (SELECT 1 FROM public.audit_events a WHERE a.org_id = o AND a.rclass = 13);
  END LOOP;
  PERFORM pg_catalog.set_config('pulsus.org_id', '', true);
END $$;
-- +goose StatementEnd
SELECT pg_catalog.set_config('pulsus.audit_maintain', '', true), pg_catalog.set_config('pulsus.rules_for_eval', '', true);
