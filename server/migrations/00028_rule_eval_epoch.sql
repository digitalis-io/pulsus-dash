-- +goose Up
-- The evaluation epoch of a rule (#682, T11 §4.6, T16 §4.17 Restore): a rule import that restores
-- a deleted rule under its id bumps it in the restore's transaction, and the evaluator's mark of a
-- tick moves only while the rule's epoch is still the one the tick read as it started, so a tick
-- that began before the restore commits nothing. Metadata only (T11-012): one NOT NULL column with
-- a constant default, added without a table rewrite under this transaction's short lock. The
-- previous release neither reads nor writes it (its inserts take the default 0, and it never
-- restores a rule), so it serves this schema and a rollback is safe; the reverse drops the column.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';
ALTER TABLE alert_rules ADD COLUMN eval_epoch bigint NOT NULL DEFAULT 0;
