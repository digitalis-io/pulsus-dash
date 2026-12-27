-- +goose Up
-- Folders of several levels for boards (#877, IA-006, SRF-026, T11 §4.3). parent_id is the truth; path
-- stays beside it, made of uids ('/<uid>/<uid>/'), for the prefix checks of ENT-005. Expand only and
-- metadata only (T11-012, T11-013): no backfill, since the root's parent is null and every board is in the
-- root. A schema-45 binary serves this schema: it reads and writes the root alone and names its columns.
-- The constraints are validated by a later release. There is no Down section (T11-012); the reverse drops
-- the index, the constraints and the two columns.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE folders ADD COLUMN parent_id uuid, ADD COLUMN deleted_at timestamptz;
ALTER TABLE folders ADD CONSTRAINT folders_parent FOREIGN KEY (org_id, parent_id) REFERENCES folders (org_id, id) NOT VALID;
ALTER TABLE folders ADD CONSTRAINT folders_not_own_parent CHECK (parent_id <> id) NOT VALID;
ALTER TABLE folders ADD CONSTRAINT folders_title_len CHECK (char_length(title) BETWEEN 1 AND 100) NOT VALID;
-- folders holds one row per organisation until this release: a plain build under the lock timeout.
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX folders_sibling_title ON folders (org_id, parent_id, lower(title)) WHERE deleted_at IS NULL;
