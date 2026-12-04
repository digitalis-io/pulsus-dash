-- +goose Up
-- Notification templates (#573, T11 §4.6, T16 §4.11): a contact point's title and text overrides
-- and the delivery's template fallback flag (T16-020). Three nullable columns without a default:
-- metadata only, no rewrite and no backfill (T11-012, T11-013); the table-level grants already
-- cover them. A schema-13 binary serves this schema: it never reads the new columns, and the
-- rows it writes leave them NULL (the defaults, no fallback). There is no Down section (T11-012);
-- the reverse is dropping the three columns, which loses only overrides and flags.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- {"title"?: string, "text"?: string}; NULL renders the defaults.
ALTER TABLE contact_points ADD COLUMN templates jsonb;
-- The gotmpl code of the override that fell back to its default for the stored body, or NULL.
ALTER TABLE delivery_jobs ADD COLUMN template_fallback text;
-- The job's template_fallback, copied to each of its rows.
ALTER TABLE notification_deliveries ADD COLUMN template_fallback text;
