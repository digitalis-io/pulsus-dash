-- +goose Up
-- What an entry of the audit log is about, and the indexes its page reads by (ENT-018, T11 §4.7, T11-017). Expand only (T11-012): two columns that
-- may be null, without a default, and four indexes; no row is rewritten or filled in. A schema-56 binary beside it writes entries without the two,
-- and the chain goes on through both: they are in an entry's hash only when they are set (store.AuditHash). There is no Down section (T11-012); the
-- reverse drops the indexes and the columns.
--   audit_events.subject_id: the thing's own id, for boards, folders, contact points and saved queries, whose uid can go to another one. Of an
--   entry *.uid.free it is the id of the one that gave the uid up. Null for every other kind, and for what was written before.
--   audit_events.subject_version: the version of a board that the change made.
SET LOCAL lock_timeout = '1200ms';
SET LOCAL statement_timeout = '1min';

-- +goose StatementBegin
-- The builds below are plain ones, since a partitioned table has no CONCURRENTLY: every audited change waits for them. With some million entries
-- that is too long, so this stops, before it holds anything, and an operator builds the indexes month by month first
-- (docs/operations/audit-log.md). CREATE INDEX on the parent then takes them as they are. A month counts unless it has all three; the index
-- by subject doesn't count, as it is empty at first.
DO $$
DECLARE size numeric;
BEGIN
  SELECT coalesce(sum(pg_catalog.pg_relation_size(l.inhrelid)), 0) INTO size
    FROM pg_catalog.pg_inherits l
   WHERE l.inhparent = 'public.audit_events_r13'::pg_catalog.regclass
     AND EXISTS (
       SELECT 1 FROM unnest(ARRAY['(org_id, actor_id, action, at)', '(org_id, token_id, at) WHERE (token_id IS NOT NULL)',
         '(org_id, token_id, action, at) WHERE (token_id IS NOT NULL)']) AS want
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_index i
          WHERE i.indrelid = l.inhrelid AND i.indisvalid AND NOT i.indisunique
            AND pg_catalog.split_part(pg_catalog.pg_get_indexdef(i.indexrelid), ' USING btree ', 2) = want));
  IF size > pg_catalog.pg_size_bytes('1 GB') THEN
    RAISE EXCEPTION 'audit_index_size: % of audit_events lack an index of migration 57; build them month by month first (docs/operations/audit-log.md)',
      pg_catalog.pg_size_pretty(size) USING ERRCODE = 'PD001';
  END IF;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
-- The lock on the table and every month of it in one go, as in migrations 51 and 55: audited changes wait behind this while it waits, so it
-- gives up after a moment, lets them pass and tries again. After it nothing below waits.
DO $$
BEGIN
  FOR i IN 1..35 LOOP
    BEGIN
      LOCK TABLE public.audit_events IN ACCESS EXCLUSIVE MODE;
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

ALTER TABLE audit_events ADD COLUMN subject_id uuid, ADD COLUMN subject_version bigint;
-- A named exception to T11-013: plain builds, of 1 GB at most.
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX audit_events_subject ON audit_events (org_id, subject_id, at) WHERE subject_id IS NOT NULL;
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX audit_events_actor_action ON audit_events (org_id, actor_id, action, at);
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX audit_events_token ON audit_events (org_id, token_id, at) WHERE token_id IS NOT NULL;
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX audit_events_token_action ON audit_events (org_id, token_id, action, at) WHERE token_id IS NOT NULL;
