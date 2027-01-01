-- What happens to a board without a new version: moves, deletions, returns (T11-029). Every query names org_id explicitly (T11-002) in addition
-- to the row-level security policies.
--
-- Private is what is written or done in the Personal area of a person. The one area for all while sign-in is off belongs to the local principal, whose
-- id this file and boards.sql spell out as migration 50 does, and nothing in it is private, then or later (T11-031).

-- name: InsertBoardEvents :exec
-- audience: system
-- One event of a kind for each board, whose rows the transaction holds and whose folder is already the new one. The titles of a way are joined by
-- U+001F, which no title has; only those of a folder in Shared are kept. The database, not the caller, says what is private: what has no
-- side in Shared, in the area of a person.
INSERT INTO board_events (org_id, board_id, id, kind, version, uid, author_kind, author_id, private, live, from_area, to_area, shared_version, from_folder, from_titles, to_titles)
SELECT b.org_id, b.id, e.id, sqlc.arg(kind), b.head_version, b.uid, sqlc.arg(author_kind), sqlc.narg(author_id),
  (f.owner_id IS NOT NULL AND f.owner_id <> '00000000-0000-0000-0000-000000000001'
    AND coalesce(sqlc.narg(from_area)::text, '') <> 'shared' AND coalesce(sqlc.narg(to_area)::text, '') <> 'shared'), b.deleted_at IS NULL,
  sqlc.narg(from_area)::text, sqlc.narg(to_area)::text,
  CASE WHEN sqlc.narg(from_area)::text = 'shared' AND sqlc.narg(to_area)::text = 'personal' THEN b.shared_version END,
  CASE WHEN sqlc.narg(from_area)::text = 'shared' THEN e.from_folder END,
  CASE WHEN sqlc.narg(from_area)::text = 'shared' THEN string_to_array(e.from_way, E'\x1f') END,
  CASE WHEN sqlc.narg(to_area)::text = 'shared' THEN string_to_array(e.to_way, E'\x1f') END
FROM ROWS FROM (unnest(sqlc.arg(ids)::uuid[]), unnest(sqlc.arg(boards)::uuid[]), unnest(sqlc.arg(from_folders)::uuid[]),
       unnest(sqlc.arg(from_ways)::text[]), unnest(sqlc.arg(to_ways)::text[])) AS e(id, board, from_folder, from_way, to_way)
JOIN boards b ON b.org_id = sqlc.arg(org_id) AND b.id = e.board
JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id;

-- name: FolderWays :many
-- audience: shared
-- The titles on the way to each of the folders in Shared, from the top, joined by U+001F; '' for the top.
SELECT f.id, coalesce((SELECT string_agg(a.title, E'\x1f' ORDER BY char_length(a.path)) FROM folders a
  WHERE a.org_id = f.org_id AND a.uid <> 'root' AND a.owner_id IS NULL AND a.deleted_at IS NULL AND starts_with(f.path, a.path)), '')::text AS way
FROM folders f WHERE f.org_id = sqlc.arg(org_id) AND f.id = ANY(sqlc.arg(ids)::uuid[]) AND f.owner_id IS NULL;

-- name: KeepPrivateDeleted :many
-- audience: system
-- Of the boards on their way from a person's Personal to Shared, the deleted ones that not everybody will see there stay, at the top
-- of that Personal: their deletion was private; or it has no event, and their head, which would be the version that was shared, isn't
-- everybody's (T11-031). The caller holds their rows. Nobody reads the answer: it says which boards didn't move.
UPDATE boards b SET folder_id = sqlc.arg(top)::uuid
WHERE b.org_id = sqlc.arg(org_id) AND b.id = ANY(sqlc.arg(ids)::uuid[]) AND b.deleted_at IS NOT NULL
  AND CASE WHEN b.delete_event IS NOT NULL THEN
      EXISTS (SELECT 1 FROM board_events e WHERE e.org_id = b.org_id AND e.board_id = b.id AND e.id = b.delete_event AND e.private)
    ELSE NOT EXISTS (SELECT 1 FROM board_versions v WHERE v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version
      AND (v.author_kind = 'local' OR NOT v.private OR v.private IS NULL AND EXISTS (
        SELECT 1 FROM board_events m WHERE m.org_id = b.org_id AND m.board_id = b.id AND m.kind = 'move' AND m.from_area = 'shared' AND m.to_area = 'personal'
          AND m.version >= v.version AND (m.shared_version IS NULL OR m.shared_version < v.version)))) END
RETURNING b.id;
