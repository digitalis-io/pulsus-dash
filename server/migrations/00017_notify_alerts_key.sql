-- +goose NO TRANSACTION
-- +goose Up
-- The routed dispatcher reads a fingerprint's copies across groups (#575, T11 §4.6): an index by
-- alert key, built concurrently so the evaluator and the dispatcher keep writing; then the
-- route_ids CHECK added NOT VALID by migration 16 is validated (a scan under SHARE UPDATE
-- EXCLUSIVE, which blocks no writer). Outside a transaction (goose NO TRANSACTION): the session's
-- timeouts are set first and reset last. A failed build leaves an invalid index that the next run
-- of this migration replaces (IF NOT EXISTS would keep it), so it is dropped first.
SET lock_timeout = '1min';
SET statement_timeout = '30min';
-- squawk-ignore ban-concurrent-index-creation-in-transaction
DROP INDEX CONCURRENTLY IF EXISTS notify_alerts_key;
-- squawk-ignore ban-concurrent-index-creation-in-transaction
CREATE INDEX CONCURRENTLY notify_alerts_key ON notify_alerts (org_id, alert_key);
ALTER TABLE notify_alerts VALIDATE CONSTRAINT notify_alerts_route_ids_check;
RESET statement_timeout;
RESET lock_timeout;
