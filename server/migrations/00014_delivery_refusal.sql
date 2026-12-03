-- +goose Up
-- Delivery refusal reasons (#615, T16-016): the delivery worker records why the egress policy
-- refused a send (denied_cidr, cluster_cidr, scheme, host, mode) or why a 3xx was not followed
-- (redirect) in the attempt row's existing reason column when it writes the outcome. A privilege
-- only: no column, no lock on the table's data (T11-012, T11-013). A schema-13 binary serves this
-- schema: it never writes the column on an update.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

GRANT UPDATE (reason) ON notification_deliveries TO pulsus_app;

