-- +goose Up
-- Slack and email integrations (#574, T11 §4.6, §4.11, ADR-0074, ADR-0076): the kind a delivery
-- job was enqueued for, the Message-ID domain of a lineage, and the route revision trigger
-- counting a kind change. Metadata only: integration_kind has a constant default (no rewrite,
-- no backfill, T11-014) so every existing row, and every row a schema-15 binary inserts (webhook
-- only), reads 'webhook'; msgid_domain is nullable without a default (NULL: opened by an older
-- writer). The table-level grants already cover both columns. There is no Down section
-- (T11-012); the reverse is restoring migration 13's pulsus_route_revision and dropping the two
-- columns, which loses only the kind binding and the lineages' domains.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

-- The integration's kind at enqueue: a job is never rendered or sent by another kind's notifier.
ALTER TABLE delivery_jobs ADD COLUMN integration_kind text NOT NULL DEFAULT 'webhook';
-- msgDomain(server.public_url) when the lineage opened, never changed: its emails' Message-IDs.
ALTER TABLE nflog_lineages ADD COLUMN msgid_domain text;

-- +goose StatementBegin
-- As migration 13, with each integration's kind compared too: a contact point that is or was the
-- live default (is_default and not deleted): an insert, a delete, or a change of is_default,
-- deleted_at or the integrations' (uid, disabled, kind) list bumps its organisation's route
-- revision, so a kind switched in place by any writer retires the lineage. Runs as the invoker
-- under the writer's RLS binding.
CREATE OR REPLACE FUNCTION pulsus_route_revision() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  was_default boolean := false;
  now_default boolean := false;
  org uuid;
  changed boolean := true;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    was_default := OLD.is_default AND OLD.deleted_at IS NULL;
    org := OLD.org_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    now_default := NEW.is_default AND NEW.deleted_at IS NULL;
    org := NEW.org_id;
  END IF;
  IF NOT (was_default OR now_default) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    changed := OLD.is_default IS DISTINCT FROM NEW.is_default OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
      OR (SELECT COALESCE(jsonb_agg(jsonb_build_array(x.e->'uid', COALESCE(x.e->'disabled', 'false'::jsonb), x.e->'kind') ORDER BY x.n), '[]'::jsonb)
            FROM jsonb_array_elements(OLD.integrations) WITH ORDINALITY AS x(e, n))
         IS DISTINCT FROM
         (SELECT COALESCE(jsonb_agg(jsonb_build_array(x.e->'uid', COALESCE(x.e->'disabled', 'false'::jsonb), x.e->'kind') ORDER BY x.n), '[]'::jsonb)
            FROM jsonb_array_elements(NEW.integrations) WITH ORDINALITY AS x(e, n));
  END IF;
  IF changed THEN
    INSERT INTO public.notify_route_state AS s (org_id, revision) VALUES (org, 1)
      ON CONFLICT (org_id) DO UPDATE SET revision = s.revision + 1;
  END IF;
  RETURN NULL;
END $$;
-- +goose StatementEnd
