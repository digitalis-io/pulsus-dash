-- +goose Up
-- Notification templates (#573, T11 §4.6, T16 §4.11): a contact point's title and text overrides
-- and the delivery's template fallback flag (T16-020). Three nullable columns without a default:
-- metadata only, no rewrite and no backfill (T11-012, T11-013); the table-level grants already
-- cover them. One invoker trigger copies the job's flag to every delivery row. A schema-14
-- binary serves this schema: it never reads the new columns, and the rows it writes leave them
-- NULL (the defaults, no fallback). There is no Down section (T11-012);
-- the reverse is dropping the trigger, its function and the three columns, which loses only
-- overrides and flags.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- {"title"?: string, "text"?: string}; NULL renders the defaults.
ALTER TABLE contact_points ADD COLUMN templates jsonb;
-- The gotmpl code of the override that fell back to its default for the stored body, or NULL.
ALTER TABLE delivery_jobs ADD COLUMN template_fallback text;
-- The job's template_fallback, copied to each of its rows by the trigger below.
ALTER TABLE notification_deliveries ADD COLUMN template_fallback text;

-- +goose StatementBegin
-- Copies the job's template_fallback to a delivery row as it is inserted, whichever binary
-- inserts it: a schema-14 worker retrying a body a schema-15 worker rendered records the flag
-- too. Runs as the invoker, inside the writer's organisation-bound transaction (RLS).
CREATE FUNCTION pulsus_delivery_template_fallback() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.job_id IS NOT NULL AND NEW.template_fallback IS NULL THEN
    SELECT j.template_fallback INTO NEW.template_fallback FROM public.delivery_jobs j
      WHERE j.org_id = NEW.org_id AND j.id = NEW.job_id;
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER notification_deliveries_template_fallback BEFORE INSERT ON notification_deliveries
  FOR EACH ROW EXECUTE FUNCTION pulsus_delivery_template_fallback();
