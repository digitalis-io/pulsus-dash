-- +goose Up
-- Delivery refusal reasons (#615, T16-016) and durable rule pause spans (#616).
--
-- The delivery worker records why the egress policy refused a send (denied_cidr, cluster_cidr,
-- scheme, host, mode) or why a 3xx was not followed (redirect) in the attempt row's existing
-- reason column when it writes the outcome: a privilege only.
--
-- rule_pause_spans keeps one row per pause of a rule: paused_at (the pause route), resumed_at (the
-- resume route) and settled_at, set by the evaluator in its tick transaction at the first tick
-- after resumed_at at which no instance is Paused or awaits damping confirmation. The dispatcher
-- holds every deadline W with paused_at <= W and (settled_at IS NULL OR W < settled_at), also when
-- deadlines are caught up late across several pauses; its retention prunes settled spans no group
-- deadline can reach any more. A new, empty table: no backfill and no lock on an existing table's
-- data (T11-012, T11-013). A schema-13 binary serves this schema: it never reads or writes it.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

GRANT UPDATE (reason) ON notification_deliveries TO pulsus_app;

CREATE TABLE rule_pause_spans (org_id uuid NOT NULL, rule_id uuid NOT NULL, span_id uuid NOT NULL,
  paused_at timestamptz NOT NULL, resumed_at timestamptz CHECK (resumed_at >= paused_at),
  settled_at timestamptz CHECK (settled_at >= resumed_at),
  CHECK (settled_at IS NULL OR resumed_at IS NOT NULL),
  PRIMARY KEY (org_id, rule_id, span_id),
  FOREIGN KEY (org_id, rule_id) REFERENCES alert_rules (org_id, id));
-- At most one open span per rule.
CREATE UNIQUE INDEX rule_pause_spans_open ON rule_pause_spans (org_id, rule_id) WHERE resumed_at IS NULL;

-- RLS template (T11-003)
ALTER TABLE rule_pause_spans ENABLE ROW LEVEL SECURITY;  ALTER TABLE rule_pause_spans FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON rule_pause_spans USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());

GRANT SELECT, INSERT, UPDATE, DELETE ON rule_pause_spans TO pulsus_app;  -- pruned once settled and unreachable
