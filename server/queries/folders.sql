-- Board folders (#877, T11 §4.3). Every query names org_id explicitly (T11-002) in addition to the
-- row-level security policies. Lock order: root, folder, board row, audit chain.

-- name: SetFolderLockTimeout :exec
SELECT set_config('lock_timeout', '5s', true);

-- name: LockFolderTree :one
-- The tree lock of every folder write. NO KEY: the foreign keys of boards and rules in the root take
-- KEY SHARE and don't wait for it.
SELECT id FROM folders WHERE org_id = $1 AND uid = 'root' FOR NO KEY UPDATE;

-- name: FoldersForWrite :many
-- Every live folder, the root included, read under the tree lock. fold is the title as the unique
-- index compares it, same whether it equals the given title so compared.
SELECT id, uid, title, parent_id, path, coalesce(managed_by, '')::text AS managed_by, lower(title)::text AS fold,
       (lower(title) = lower(sqlc.arg(title)::text))::boolean AS same
FROM folders WHERE org_id = sqlc.arg(org_id) AND deleted_at IS NULL ORDER BY lower(title), uid;

-- name: InsertFolder :execrows
INSERT INTO folders (org_id, id, uid, title, parent_id, path) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, uid) DO NOTHING;

-- name: SetFolder :exec
UPDATE folders SET title = $3, parent_id = $4 WHERE org_id = $1 AND id = $2;

-- name: MoveFolderPaths :exec
-- Rewrites the prefix of the paths at and below old_path, deleted folders included, but for the folder
-- but_id (a folder being deleted keeps its own path).
UPDATE folders SET path = sqlc.arg(new_path)::text || substr(path, char_length(sqlc.arg(old_path)::text) + 1)
WHERE org_id = sqlc.arg(org_id) AND uid <> 'root' AND id <> sqlc.arg(but_id)::uuid AND starts_with(path, sqlc.arg(old_path)::text);

-- name: DeleteFolder :exec
-- NO KEY UPDATE of the row: it waits for the FOR SHARE of a board write into the folder, and lets the
-- foreign key check of a rule through.
UPDATE folders SET deleted_at = now() WHERE org_id = $1 AND id = $2;

-- name: ReparentFolders :exec
-- The children of a folder just deleted, deleted ones too, so that no parent is ever a deleted row.
UPDATE folders SET parent_id = sqlc.arg(new_parent)::uuid WHERE org_id = sqlc.arg(org_id) AND parent_id = sqlc.arg(old_parent)::uuid;

-- name: ReparentBoards :many
-- The boards of a folder just deleted, deleted ones too. Neither version nor ETag changes.
UPDATE boards SET folder_id = sqlc.arg(new_folder)::uuid WHERE org_id = sqlc.arg(org_id) AND folder_id = sqlc.arg(old_folder)::uuid
RETURNING uid, (deleted_at IS NULL)::boolean AS live;

-- name: ShareFolder :one
-- A live folder held FOR SHARE to COMMIT, so that it isn't deleted under a board put into it.
SELECT id FROM folders WHERE org_id = $1 AND uid = $2 AND deleted_at IS NULL FOR SHARE;

-- name: BoardFolder :one
SELECT b.folder_id, f.uid FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id WHERE b.org_id = $1 AND b.id = $2;

-- name: SetBoardFolder :exec
UPDATE boards SET folder_id = $3 WHERE org_id = $1 AND id = $2;

-- name: TreeFolders :many
SELECT f.uid, f.title, coalesce(p.uid, 'root')::text AS parent
FROM folders f LEFT JOIN folders p ON p.org_id = f.org_id AND p.id = f.parent_id AND p.deleted_at IS NULL
WHERE f.org_id = $1 AND f.deleted_at IS NULL AND f.uid <> 'root' ORDER BY lower(f.title), f.uid;

-- name: TreeBoards :many
-- A board whose folder is missing or deleted is at the top level, never dropped.
SELECT b.uid, b.title, coalesce(f.uid, 'root')::text AS folder
FROM boards b LEFT JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id AND f.deleted_at IS NULL
WHERE b.org_id = $1 AND b.deleted_at IS NULL ORDER BY lower(b.title), b.uid LIMIT sqlc.arg(n)::int;
