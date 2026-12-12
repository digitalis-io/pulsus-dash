-- +goose Up
-- The checked head of a link row (#579, T11 §4.6, T16-032): the board state the row's link_state
-- was computed from, (head version, deleted), (0, false) for a board no row has, both NULL while
-- the row is unverified. The link sweeper recomputes every row whose checked head is not its
-- board's committed head, so a row the previous release writes (it inserts link rows without
-- these columns: NULL) and a board it saves or deletes (it recomputes nothing) are fixed in any
-- commit order. Metadata only (T11-012): two nullable columns and two CHECKs added NOT VALID (no
-- scan under this transaction's locks), enforced on new writes at once; `migrate` validates them
-- afterwards in its own transaction (SHARE UPDATE EXCLUSIVE). The previous release's inserts
-- leave both columns NULL, which both CHECKs allow, so it serves this schema; a rollback is safe,
-- and the reverse drops the two constraints and the two columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';
ALTER TABLE alert_rule_links ADD COLUMN checked_board_version bigint, ADD COLUMN checked_board_deleted boolean;
ALTER TABLE alert_rule_links ADD CONSTRAINT alert_rule_links_checked_version
  CHECK (checked_board_version >= 0) NOT VALID;
ALTER TABLE alert_rule_links ADD CONSTRAINT alert_rule_links_checked_head
  CHECK ((checked_board_version IS NULL) = (checked_board_deleted IS NULL)) NOT VALID;
