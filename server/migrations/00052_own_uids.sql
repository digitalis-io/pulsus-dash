-- +goose Up
-- Ids of the caller's choice (T11 §4.3, §4.6): once a board is deleted its uid can be given to a new one, and a deleted rule
-- comes back under its own. Metadata only (T11-012): three columns with constant defaults, no row is read or rewritten, and no uid changes here.
-- The release at schema 51 serves this schema: it names its columns. There is no Down section (T11-012); the
-- reverse drops the columns.
--   alert_rules.starts_fresh: a rule just brought back; its next tick starts every instance anew, and clears it.
--   boards.links_gone: the board's delete marked the links to it.
--   alert_rule_links.board_gone: the link was made for a board that is deleted. It doesn't bind to the next board of the uid.
SET LOCAL lock_timeout = '1200ms';
SET LOCAL statement_timeout = '1min';

-- +goose StatementBegin
-- The three locks in one go. Readers take these tables in any order, so nothing may wait here while it holds one: it waits for the first alone, up to
-- 1.2 s, takes the others only if they are free, and otherwise lets go of all and tries again. After it nothing below waits.
DO $$
BEGIN
  FOR i IN 1..35 LOOP
    BEGIN
      LOCK TABLE public.alert_rules IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE public.boards, public.alert_rule_links IN ACCESS EXCLUSIVE MODE NOWAIT;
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

ALTER TABLE alert_rules ADD COLUMN starts_fresh boolean NOT NULL DEFAULT false;
ALTER TABLE boards ADD COLUMN links_gone boolean NOT NULL DEFAULT false;
ALTER TABLE alert_rule_links ADD COLUMN board_gone boolean NOT NULL DEFAULT false;
