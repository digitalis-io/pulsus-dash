-- +goose Up
-- Delivery refusal reasons (#615, T16-016) and durable pause timing (#616).
--
-- The delivery worker records why the egress policy refused a send (denied_cidr, cluster_cidr,
-- scheme, host, mode) or why a 3xx was not followed (redirect) in the attempt row's existing
-- reason column when it writes the outcome: a privilege only.
--
-- alert_rules gains three nullable columns (metadata only, no rewrite, T11-012): paused_at and
-- resumed_at, written by the pause and resume routes, and resume_eval_at, the first tick after
-- resumed_at that the evaluator ran unpaused (set in the tick transaction; cleared by a resume).
-- The dispatcher holds a deadline W with paused_at <= W < resume_eval_at, so a resumed rule is
-- decided again only from its first resumed evaluation on, also when deadlines are caught up late.
-- A schema-13 binary serves this schema: it never reads or writes the new columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

GRANT UPDATE (reason) ON notification_deliveries TO pulsus_app;

ALTER TABLE alert_rules ADD COLUMN paused_at timestamptz;
ALTER TABLE alert_rules ADD COLUMN resumed_at timestamptz;
ALTER TABLE alert_rules ADD COLUMN resume_eval_at timestamptz;
