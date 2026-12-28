-- +goose Up
-- Ids of the caller's choice (T11 §4.3, §4.6): once a board is deleted its uid can be given to a new one. board_gone marks a rule's link
-- to the deleted board, so that it doesn't bind to the new one by itself: it stays unlinked until the link is made
-- anew. Metadata only (T11-012): a constant default, no row is read or rewritten, and no uid changes here. The release at schema 51 serves this schema:
-- it names its columns, and never gives a uid to a second board. There is no Down section (T11-012); the reverse drops the column.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE alert_rule_links ADD COLUMN board_gone boolean NOT NULL DEFAULT false;
