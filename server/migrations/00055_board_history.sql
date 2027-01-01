-- +goose Up
-- The history of boards (SRF-023, SRF-092, T11 §4.3, T11-029 to T11-031, ADR-0104). Expand only and metadata only (T11-012): columns that may be
-- null, without a default, and one empty table. Nothing is filled in, so nobody is named for what came before. A schema-54 binary beside it
-- writes versions without facts and deletions without an event. There is no Down section (T11-012); the reverse drops the table and the columns.
--   board_versions.changes: what changed since the version before, with the number of the rules it was worked out by (spec.Changes).
--   board_versions.private: whether it was written in the Personal area of a person; null: by a server that didn't say.
--   boards.delete_event: the event of this deletion; null while the board is live, and when none was written.
--   alert_rule_links.board_gone_id: the deleted board that a marked link (board_gone) was made for.
SET LOCAL lock_timeout = '1200ms';
SET LOCAL statement_timeout = '1min';

-- +goose StatementBegin
-- The locks in one go, as in migration 52: nothing may wait here while it holds one. It waits for the first alone, takes the others only if they
-- are free, and otherwise lets go of all and tries again. After it nothing below waits.
DO $$
BEGIN
  FOR i IN 1..35 LOOP
    BEGIN
      LOCK TABLE public.boards IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE public.board_versions, public.alert_rule_links IN ACCESS EXCLUSIVE MODE NOWAIT;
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

ALTER TABLE board_versions ADD COLUMN changes jsonb, ADD COLUMN restored_from bigint, ADD COLUMN private boolean;
ALTER TABLE boards ADD COLUMN delete_event uuid;
ALTER TABLE alert_rule_links ADD COLUMN board_gone_id uuid;

-- What happens to a board without a new version. version and uid are the board's at that moment, from_area and to_area 'shared' or
-- 'personal'. from_folder, from_titles and to_titles are of folders in Shared only: the titles on the way to the folder, from the top, none for the
-- top itself. shared_version is the board's when it left Shared. at is the clock, not the start of the transaction: who waited for the board comes after.
-- live: the board wasn't deleted then, or is by this event. Without it nobody could tell whether shared_version was ever there for everybody to see.
CREATE TABLE board_events (org_id uuid NOT NULL, board_id uuid NOT NULL, id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('move', 'delete', 'undelete')),
  version bigint NOT NULL CHECK (version >= 1), uid text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  author_kind text NOT NULL CHECK (author_kind IN ('local', 'user', 'service_account')), author_id uuid,
  private boolean NOT NULL, live boolean NOT NULL,
  from_area text CHECK (from_area IN ('shared', 'personal')), to_area text CHECK (to_area IN ('shared', 'personal')),
  shared_version bigint,
  from_folder uuid, from_titles text[], to_titles text[],
  PRIMARY KEY (org_id, board_id, id), FOREIGN KEY (org_id, board_id) REFERENCES boards (org_id, id));
CREATE INDEX board_events_order ON board_events (org_id, board_id, version, at);
-- boards has a row for each board, some thousands at most, and is held already: a plain build.
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX boards_deleted ON boards (org_id, deleted_at DESC, id) WHERE deleted_at IS NOT NULL;

-- RLS template (T11-003), and the policy by viewer of migration 50: an event is where its board is.
ALTER TABLE board_events ENABLE ROW LEVEL SECURITY;  ALTER TABLE board_events FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON board_events USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
CREATE POLICY viewer ON board_events AS RESTRICTIVE TO pulsus_app
  USING (EXISTS (SELECT 1 FROM public.boards b WHERE b.org_id = board_events.org_id AND b.id = board_events.board_id));
GRANT SELECT, INSERT ON board_events TO pulsus_app;          -- append-only, as board_versions
