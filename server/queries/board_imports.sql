-- The records of imported boards (#888, SRF-025, T11 §4.3). Every query names org_id explicitly (T11-002).
--
-- Of a board that was moved to Shared, the records up to that move were written in private (IA-029). So a record
-- counts for the viewer only if its version is above boards.shared_version, or if the viewer or the local
-- principal wrote it: while sign-in is off, nothing is private (#60). Above, not
-- from: shared_version is the head at the move, the version of an import made in Personal. "The newest record"
-- is the newest that counts for the viewer.

-- name: LockImportKey :exec
-- Serialises the creates of one source board, before any row lock.
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.boardimport:' || sqlc.arg(org_id)::uuid::text || ':' || sqlc.arg(key)::text, 0));

-- name: InsertBoardImport :exec
INSERT INTO board_imports (org_id, board_id, version, source_key, source_hash, source_name, converter, report)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8);

-- name: ImportedBoards :many
-- audience: viewer
-- The live boards the viewer may see whose newest record has one of the keys; of one area, or of both.
SELECT r.source_key, r.source_hash, r.converter, r.version, b.uid, b.title, b.etag, b.head_version,
       (CASE WHEN f.owner_id IS NOT NULL AND (f.parent_id IS NULL OR f.deleted_at IS NOT NULL) THEN 'personal'
             WHEN f.deleted_at IS NOT NULL THEN 'root' ELSE f.uid END)::text AS folder
FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
JOIN LATERAL (SELECT i.source_key, i.source_hash, i.converter, i.version
              FROM board_imports i JOIN board_versions v ON v.org_id = i.org_id AND v.board_id = i.board_id AND v.version = i.version
              WHERE i.org_id = b.org_id AND i.board_id = b.id
                AND (b.shared_version IS NULL OR i.version > b.shared_version OR v.author_id = sqlc.arg(viewer)::uuid OR v.author_kind = 'local')
              ORDER BY i.version DESC LIMIT 1) r ON true
WHERE b.org_id = sqlc.arg(org_id) AND b.deleted_at IS NULL AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid)
  AND b.id IN (SELECT k.board_id FROM board_imports k WHERE k.org_id = sqlc.arg(org_id) AND k.source_key = ANY(sqlc.arg(keys)::text[]))
  AND r.source_key = ANY(sqlc.arg(keys)::text[])
  AND (sqlc.narg(personal)::boolean IS NULL OR (f.owner_id IS NOT NULL) = sqlc.narg(personal)::boolean)
ORDER BY r.source_key COLLATE "C", b.uid COLLATE "C" LIMIT 1000;

-- name: BoardImport :one
-- audience: viewer
-- The newest record of a live board the viewer may see; its report only when asked for.
SELECT i.version, i.source_key, i.source_name, i.converter, i.created_at,
       (CASE WHEN sqlc.arg(with_report)::boolean THEN i.report ELSE '{}'::json END)::json AS report
FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
JOIN board_imports i ON i.org_id = b.org_id AND i.board_id = b.id
JOIN board_versions v ON v.org_id = i.org_id AND v.board_id = i.board_id AND v.version = i.version
WHERE b.org_id = sqlc.arg(org_id) AND b.uid = sqlc.arg(uid) AND b.deleted_at IS NULL AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid)
  AND (b.shared_version IS NULL OR i.version > b.shared_version OR v.author_id = sqlc.arg(viewer)::uuid OR v.author_kind = 'local')
ORDER BY i.version DESC LIMIT 1;
