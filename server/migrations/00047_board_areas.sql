-- +goose Up
-- The areas Shared and Personal of the boards (#879, IA-029, ENT-005, T11 §4.3). A folder with an owner is in
-- that user's Personal area, and a board is where its folder is; no owner is Shared. A user's area hangs from a
-- root of its own (parent null, managed_by 'system'), made at their first write to it, so the paths of a
-- subtree tell its area. shared_version is a board's head when it was last moved to Shared: what came before
-- was written in private (IA-006); null for a board that always was shared. Expand only and metadata only
-- (T11-012, T11-013): no backfill, every folder is shared.
--
-- The trigger, not the writer, sets the owner of every folder below a root, from its path. So a schema-45 or
-- schema-46 binary, which knows no owner, keeps it right when it makes or moves a folder. There is no Down
-- section (T11-012); the reverse drops the trigger, its function, the index and the two columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE folders ADD COLUMN owner_id uuid;
ALTER TABLE boards ADD COLUMN shared_version bigint;
-- One root for each owner. folders is small and no row has an owner yet: a plain build under the lock timeout.
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX folders_personal_root ON folders (org_id, owner_id) WHERE parent_id IS NULL AND owner_id IS NOT NULL;

-- +goose StatementBegin
-- The owner of the root a folder's path starts at; null in Shared, whose paths start at the folder itself.
CREATE FUNCTION public.pulsus_folder_owner() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.parent_id IS NOT NULL THEN
    NEW.owner_id := (SELECT r.owner_id FROM public.folders r
      WHERE r.org_id = NEW.org_id AND r.uid = split_part(NEW.path, '/', 2) AND r.parent_id IS NULL AND r.uid <> 'root' AND r.id <> NEW.id);
  END IF;
  RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER folders_owner BEFORE INSERT OR UPDATE ON folders FOR EACH ROW EXECUTE FUNCTION public.pulsus_folder_owner();
