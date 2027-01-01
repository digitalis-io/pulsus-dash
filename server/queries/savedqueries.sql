-- Saved queries (migration 54, T11 §4.3, T11-028). Each statement names its audience like those on boards and folders (folders.sql):
-- the row itself has the owner. Lock order: tree root, the row, audit chain.

-- name: InsertSavedQuery :execrows
-- audience: system
-- There is no row to compare yet; the caller has checked who may write to the area. 0: the uid is taken.
INSERT INTO saved_queries (org_id, id, uid, owner_id, title, lang, spec, etag, created_by_kind, created_by, updated_by_kind, updated_by)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(uid), sqlc.narg(owner_id), sqlc.arg(title), sqlc.arg(lang), sqlc.arg(spec), sqlc.arg(etag),
  sqlc.arg(by_kind), sqlc.narg(by_id), sqlc.arg(by_kind), sqlc.narg(by_id)) ON CONFLICT (org_id, uid) DO NOTHING;

-- name: SavedQueryByUID :one
-- audience: viewer
SELECT id, uid, (owner_id IS NOT NULL)::boolean AS personal, title, spec, etag, updated_at, updated_by_kind, updated_by
FROM saved_queries WHERE org_id = sqlc.arg(org_id) AND uid = sqlc.arg(uid) AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid);

-- name: LockSavedQuery :one
-- audience: viewer
-- Once the lock is there, the owner is compared again: the row may have changed area while this waited.
SELECT id, uid, (owner_id IS NOT NULL)::boolean AS personal, title, spec, etag, updated_at, updated_by_kind, updated_by
FROM saved_queries WHERE org_id = sqlc.arg(org_id) AND uid = sqlc.arg(uid) AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid) FOR UPDATE;

-- name: SavedQueries :many
-- audience: viewer
-- Those of one language, or of all for ''. text is how the first query begins.
SELECT uid, (owner_id IS NOT NULL)::boolean AS personal, title, lang, "left"(spec->'queries'->0->>'text', 300)::text AS text,
       jsonb_array_length(spec->'queries')::bigint AS queries, etag, updated_at, updated_by_kind, updated_by
FROM saved_queries WHERE org_id = sqlc.arg(org_id) AND (sqlc.arg(lang)::text = '' OR lang = sqlc.arg(lang)::text)
  AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid) ORDER BY updated_at DESC, uid;

-- name: UpdateSavedQuery :execrows
-- audience: viewer
-- Who made it stays, whoever changes it and whatever area it goes to. Without a spec the stored one stays as it is, with what a later release has put there.
UPDATE saved_queries SET title = sqlc.arg(title), owner_id = sqlc.narg(owner_id), spec = coalesce(sqlc.narg(spec), spec), etag = etag + 1, updated_at = now(),
  updated_by_kind = sqlc.arg(by_kind), updated_by = sqlc.narg(by_id)
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid);

-- name: DeleteSavedQuery :execrows
-- audience: viewer
DELETE FROM saved_queries WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid);

-- name: CountSharedSavedQueries :one
-- audience: shared
SELECT count(*) FROM saved_queries WHERE org_id = sqlc.arg(org_id) AND owner_id IS NULL;

-- name: CountPersonalSavedQueries :one
-- audience: viewer
SELECT count(*) FROM saved_queries WHERE org_id = sqlc.arg(org_id) AND owner_id = sqlc.arg(viewer)::uuid;

-- name: ShareLocalSavedQueries :execrows
-- audience: system
-- The day sign-in is turned on: what everybody shared as Personal is Shared. For nobody; on the owner's connection, under the tree lock.
UPDATE saved_queries SET owner_id = NULL, etag = etag + 1 WHERE org_id = sqlc.arg(org_id) AND owner_id = sqlc.arg(local)::uuid;
