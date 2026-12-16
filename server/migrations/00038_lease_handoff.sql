-- +goose Up
-- The PulsusDB-partition yield's targeted handoff (#593, ADR-0073 §8, T16 §4.2, T11 §4.6): a leader
-- that yields names its successor in the lease row; until handoff_until only the successor may
-- acquire. A BEFORE UPDATE trigger enforces the bar for every binary's acquire (a schema-37
-- binary's included: its UPDATE is skipped, its SELECT reports not acquired, without an error).
-- Rows come only from migrations: there is no INSERT … ON CONFLICT path.
--
-- Metadata only (T11-012): two nullable columns, no backfill and no rewrite. There is no Down
-- section; the reverse drops the trigger, its function and the columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE job_leases ADD COLUMN successor uuid, ADD COLUMN handoff_until timestamptz;

-- +goose StatementBegin
-- In a handoff, an UPDATE that changes the holder or the token is skipped unless it makes the
-- successor the holder. Every other update (renew, release, the vacancy stamp) applies.
CREATE FUNCTION job_leases_handoff_bar() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF OLD.handoff_until > now()
     AND (NEW.holder IS DISTINCT FROM OLD.holder OR NEW.fencing IS DISTINCT FROM OLD.fencing)
     AND NEW.holder IS DISTINCT FROM OLD.successor THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd

CREATE TRIGGER job_leases_handoff_bar BEFORE UPDATE ON job_leases
  FOR EACH ROW EXECUTE FUNCTION job_leases_handoff_bar();
