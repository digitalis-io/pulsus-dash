-- Board folders (#877, T11 §4.3) and the areas Shared and Personal (#879). Every query names org_id
-- explicitly (T11-002) in addition to the row-level security policies. Lock order: tree root, folder rows,
-- rule rows by uid, board rows by uid, link locks, audit chain.
--
-- Every statement on boards or folders, in every file here, says who it is for (IA-029,
-- unit:board-query-audience): "audience: viewer" shows what the viewer may see, so it compares the
-- folder's owner_id with the viewer; "shared" is for everyone, so for all of alerting, and leaves out
-- every folder with an owner; "system" answers nobody, or follows a visible read in the transaction.

-- name: SetFolderLockTimeout :exec
SELECT set_config('lock_timeout', '5s', true);

-- name: LockFolderTree :one
-- audience: system
-- The tree lock of every folder write. NO KEY: the foreign keys of boards and rules in the root take
-- KEY SHARE and don't wait for it.
SELECT id FROM folders WHERE org_id = $1 AND uid = 'root' FOR NO KEY UPDATE;

-- name: FoldersForWrite :many
-- audience: viewer
-- Every live folder the viewer may see, the roots included, read under the tree lock. fold is the title as
-- the unique index compares it, same whether it equals the given title so compared.
SELECT id, uid, title, parent_id, path, coalesce(managed_by, '')::text AS managed_by, lower(title)::text AS fold,
       (lower(title) = lower(sqlc.arg(title)::text))::boolean AS same, (owner_id IS NOT NULL)::boolean AS personal
FROM folders WHERE org_id = sqlc.arg(org_id) AND deleted_at IS NULL
  AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid) ORDER BY lower(title), uid;

-- name: InsertFolder :execrows
-- audience: system
INSERT INTO folders (org_id, id, uid, title, parent_id, path) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, uid) DO NOTHING;

-- name: SetFolder :exec
-- audience: system
UPDATE folders SET title = $3, parent_id = $4 WHERE org_id = $1 AND id = $2;

-- name: MoveFolderPaths :exec
-- audience: system
-- Rewrites the prefix of the paths at and below old_path, deleted folders included, but for the folder
-- but_id (a folder being deleted keeps its own path).
UPDATE folders SET path = sqlc.arg(new_path)::text || substr(path, char_length(sqlc.arg(old_path)::text) + 1)
WHERE org_id = sqlc.arg(org_id) AND uid <> 'root' AND id <> sqlc.arg(but_id)::uuid AND starts_with(path, sqlc.arg(old_path)::text);

-- name: DeleteFolder :exec
-- audience: system
-- NO KEY UPDATE of the row: it waits for the FOR SHARE of a board write into the folder, and lets the
-- foreign key check of a rule through.
UPDATE folders SET deleted_at = now() WHERE org_id = $1 AND id = $2;

-- name: ReparentFolders :exec
-- audience: system
-- The children of a folder just deleted, deleted ones too, so that no parent is ever a deleted row.
UPDATE folders SET parent_id = sqlc.arg(new_parent)::uuid WHERE org_id = sqlc.arg(org_id) AND parent_id = sqlc.arg(old_parent)::uuid;

-- name: ReparentBoards :many
-- audience: system
-- The boards of a folder just deleted, deleted ones too. Neither version nor ETag changes.
UPDATE boards SET folder_id = sqlc.arg(new_folder)::uuid WHERE org_id = sqlc.arg(org_id) AND folder_id = sqlc.arg(old_folder)::uuid
RETURNING id, uid, (deleted_at IS NULL)::boolean AS live;

-- name: ShareFolder :one
-- audience: viewer
-- A live folder the viewer may see, held FOR SHARE to COMMIT, so that it is neither deleted nor moved under
-- a board put into it. The root of a Personal area is none: its uid is in no answer.
SELECT id, (owner_id IS NOT NULL)::boolean AS personal FROM folders
WHERE org_id = sqlc.arg(org_id) AND uid = sqlc.arg(uid) AND deleted_at IS NULL AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid)
  AND NOT (parent_id IS NULL AND owner_id IS NOT NULL) FOR SHARE;

-- name: EnsurePersonalRoot :exec
-- audience: system
-- The root of the owner's Personal area; nothing when it has one, or when the uid is taken.
INSERT INTO folders (org_id, id, uid, title, path, managed_by, owner_id)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(uid)::text, 'Personal', '/' || sqlc.arg(uid)::text || '/', 'system', sqlc.arg(owner)::uuid)
ON CONFLICT DO NOTHING;

-- name: FolderIsPersonal :one
-- audience: viewer
-- ShareFolder's look before the lock: an area that is shared as a whole (#60) takes each of its folders.
SELECT (owner_id IS NOT NULL)::boolean AS personal FROM folders
WHERE org_id = sqlc.arg(org_id) AND uid = sqlc.arg(uid) AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid);

-- name: HoldPersonalRoot :one
-- audience: viewer
-- Held FOR SHARE to COMMIT: only the sharing of the whole area (#60) waits for it, and it for that.
SELECT id FROM folders WHERE org_id = sqlc.arg(org_id) AND owner_id = sqlc.arg(viewer)::uuid AND parent_id IS NULL FOR SHARE;

-- name: PersonalRootID :one
-- audience: viewer
SELECT id FROM folders WHERE org_id = sqlc.arg(org_id) AND owner_id = sqlc.arg(viewer)::uuid AND parent_id IS NULL;

-- name: BoardFolder :one
-- audience: viewer
-- The folder of a board the viewer may see.
SELECT b.folder_id, (f.owner_id IS NOT NULL)::boolean AS personal,
       (CASE WHEN f.owner_id IS NOT NULL AND f.parent_id IS NULL THEN 'personal' ELSE f.uid END)::text AS uid
FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
WHERE b.org_id = sqlc.arg(org_id) AND b.id = sqlc.arg(id) AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid);

-- name: SetBoardFolder :exec
-- audience: system
UPDATE boards SET folder_id = $3 WHERE org_id = $1 AND id = $2;

-- name: SubtreeFolders :many
-- audience: system
-- The folders at and below a path, deleted ones too.
SELECT id FROM folders WHERE org_id = sqlc.arg(org_id) AND uid <> 'root' AND starts_with(path, sqlc.arg(path)::text);

-- name: BoardsForMove :many
-- audience: system
-- The boards of folders on their way to the other area, deleted ones too, locked in the order of their uids.
SELECT id, uid, folder_id, (deleted_at IS NULL)::boolean AS live FROM boards
WHERE org_id = sqlc.arg(org_id) AND folder_id = ANY(sqlc.arg(folders)::uuid[]) ORDER BY uid COLLATE "C" FOR UPDATE;

-- name: ShareBoards :exec
-- audience: system
-- Boards just moved to Shared: the versions before their head were written in private (IA-006).
UPDATE boards SET shared_version = head_version WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- name: RulesForMove :many
-- The rules filed in folders on their way to Personal, deleted ones too, locked in the order of their uids.
SELECT r.id, r.uid, (r.deleted_at IS NOT NULL)::boolean AS deleted,
       coalesce((SELECT v.spec->>'ownerTeam' FROM alert_rule_versions v
                 WHERE v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version), '')::text AS owner_team
FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.folder_id = ANY(sqlc.arg(folders)::uuid[])
ORDER BY r.uid COLLATE "C" FOR NO KEY UPDATE OF r;

-- name: RefileRules :exec
-- Rules are in shared folders only (ALR-101). No new version, no new ETag: nothing of the rule changes.
UPDATE alert_rules SET folder_id = sqlc.arg(folder)::uuid WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- name: LinkedRules :many
-- The live rules with a link that holds to one of the boards.
SELECT r.id, r.uid, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL AND EXISTS (SELECT 1 FROM alert_rule_links l
  WHERE l.org_id = r.org_id AND l.rule_id = r.id AND l.board_uid = ANY(sqlc.arg(boards)::text[]) AND l.link_state <> 'unlinked')
ORDER BY r.uid COLLATE "C";

-- name: LinkedBoards :many
-- Those of the boards that have a link row.
SELECT DISTINCT board_uid::text AS board_uid FROM alert_rule_links
WHERE org_id = sqlc.arg(org_id) AND board_uid = ANY(sqlc.arg(boards)::text[]) ORDER BY 1;

-- name: TreeFolders :many
-- audience: viewer
-- The folders the viewer may see but the roots.
SELECT f.uid, f.title, (CASE WHEN p.uid IS NOT NULL AND NOT (p.parent_id IS NULL AND p.owner_id IS NOT NULL) THEN p.uid WHEN f.owner_id IS NOT NULL THEN 'personal' ELSE 'root' END)::text AS parent
FROM folders f LEFT JOIN folders p ON p.org_id = f.org_id AND p.id = f.parent_id AND p.deleted_at IS NULL
WHERE f.org_id = sqlc.arg(org_id) AND f.deleted_at IS NULL AND f.uid <> 'root' AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid)
  AND NOT (f.parent_id IS NULL AND f.owner_id IS NOT NULL)
ORDER BY lower(f.title), f.uid;

-- name: TreeBoards :many
-- audience: viewer
-- At most n boards of each area. A board whose folder is deleted is at the top level of its area, never
-- dropped.
SELECT t.uid, t.title, t.folder::text AS folder, t.personal::boolean AS personal
FROM (SELECT b.uid, b.title, (f.owner_id IS NOT NULL) AS personal,
             CASE WHEN f.owner_id IS NOT NULL AND (f.parent_id IS NULL OR f.deleted_at IS NOT NULL) THEN 'personal'
                  WHEN f.deleted_at IS NOT NULL THEN 'root' ELSE f.uid END AS folder,
             row_number() OVER (PARTITION BY f.owner_id IS NOT NULL ORDER BY lower(b.title), b.uid) AS k
      FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
      WHERE b.org_id = sqlc.arg(org_id) AND b.deleted_at IS NULL AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid)) t
WHERE t.k <= sqlc.arg(n)::bigint ORDER BY lower(t.title), t.uid;

-- name: DeletedFolder :one
-- audience: viewer
-- A deleted folder with the uid, if the viewer may see it. The caller holds the tree lock.
SELECT id, path, (owner_id IS NOT NULL)::boolean AS personal FROM folders
WHERE org_id = sqlc.arg(org_id) AND uid = sqlc.arg(uid) AND deleted_at IS NOT NULL AND parent_id IS NOT NULL
  AND (owner_id IS NULL OR owner_id = sqlc.arg(viewer)::uuid);

-- name: SetFolderUID :exec
-- audience: system
UPDATE folders SET uid = sqlc.arg(uid) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND deleted_at IS NOT NULL;

-- name: HoldFolder :exec
-- audience: system
-- FOR UPDATE: it waits for a board or a rule that is being put into the folder, and they for it.
SELECT 1 FROM folders WHERE org_id = $1 AND id = $2 FOR UPDATE;

-- name: FolderInUse :one
-- audience: system
-- Whether a live board or a live rule is in the folder. The caller holds its row.
SELECT (EXISTS (SELECT 1 FROM boards b WHERE b.org_id = sqlc.arg(org_id) AND b.folder_id = sqlc.arg(id) AND b.deleted_at IS NULL)
  OR EXISTS (SELECT 1 FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.folder_id = sqlc.arg(id) AND r.deleted_at IS NULL))::boolean AS used;
