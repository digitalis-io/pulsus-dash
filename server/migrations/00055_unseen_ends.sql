-- +goose Up
-- Alerts that ended without anybody having seen them fine, since their data stopped (T16-003, T11 §4.6). Expand only and metadata only (T11-012):
-- one column that may be null, without a default. A schema-54 binary beside it writes such an end as any other. There is no Down section (T11-012);
-- the reverse drops the column.
--   notify_alerts.unseen: on a copy that ended, 'open' while its incident or ticket outside stays open until the data is back, 'back' once the alert
--   fires again, 'fine' once it was seen so, until that is told; null: it was seen to be over when it ended, or still runs.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE notify_alerts ADD COLUMN unseen text;
