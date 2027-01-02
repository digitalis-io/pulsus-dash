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

-- Who sees what (T11-031). A version is everybody's if it wasn't written in private, and a person's own if they wrote it. "Not in private" is said by
-- private; for a version without it, from before migration 55 or by an older server, by the author, if that is the local principal, or by the
-- versions that the board had in Shared: all of a board that never came from Personal (shared_version null), those above shared_version, and those that could be read when the
-- board left Shared, which the event of that move tells. The same words stand in KeepPrivateDeleted, HistoryBoard, BoardVersions and DeletedBoards.

-- name: HistoryBoard :one
-- audience: viewer
-- The board whose history is asked for: a live one that the viewer may see, or a deleted one for those who may edit boards, when its deletion shows. Of a deletion without an
-- event the head decides: it must be everybody's or the viewer's own, by more than having been live.
-- folder is where it is, or comes back to: the top of its area when its folder is deleted. private: it is deleted and in Shared, but its deletion isn't everybody's: d tells
-- that from the viewer's own. link_taken: it got another uid since it was deleted. The uid
-- it had is that of the last event of the live board, which is its deletion if that has one; without any event the audit entry of the uid that it gave up tells.
SELECT b.id, b.uid, b.title, b.head_version, b.etag, b.folder_id, (b.deleted_at IS NOT NULL)::boolean AS deleted, (f.owner_id IS NOT NULL)::boolean AS personal,
  (CASE WHEN f.owner_id IS NOT NULL AND (f.parent_id IS NULL OR f.deleted_at IS NOT NULL) THEN 'personal' WHEN f.deleted_at IS NOT NULL THEN 'root' ELSE f.uid END)::text AS folder,
  (b.deleted_at IS NOT NULL AND f.owner_id IS NULL AND NOT d.everybodys)::boolean AS private,
  (b.deleted_at IS NOT NULL AND b.uid <> coalesce(
    (SELECT e.uid FROM board_events e WHERE e.org_id = b.org_id AND e.board_id = b.id AND e.live ORDER BY e.version DESC, e.at DESC, e.id DESC LIMIT 1),
    (SELECT a.resource_id FROM audit_events a WHERE a.org_id = sqlc.arg(org_id) AND a.resource_kind = 'board' AND a.action = 'board.uid.free'
      AND a.diff @> jsonb_build_array(jsonb_build_object('op', 'replace', 'path', '/uid', 'value', b.uid)) ORDER BY a.at DESC LIMIT 1), b.uid))::boolean AS link_taken
FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
CROSS JOIN LATERAL (SELECT
  CASE WHEN b.delete_event IS NOT NULL THEN
      EXISTS (SELECT 1 FROM board_events e WHERE e.org_id = b.org_id AND e.board_id = b.id AND e.id = b.delete_event AND (NOT e.private OR e.author_kind = 'local'))
    ELSE b.shared_version IS NULL OR b.shared_version < b.head_version
      OR EXISTS (SELECT 1 FROM board_versions v WHERE v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version
        AND (v.author_kind = 'local' OR v.private IS FALSE OR v.private IS NULL AND EXISTS (
          SELECT 1 FROM board_events m WHERE m.org_id = b.org_id AND m.board_id = b.id AND m.kind = 'move' AND m.from_area = 'shared' AND m.to_area = 'personal'
            AND m.version >= v.version AND (m.shared_version IS NULL OR m.shared_version < v.version)))) END AS everybodys,
  CASE WHEN b.delete_event IS NOT NULL THEN
      EXISTS (SELECT 1 FROM board_events e WHERE e.org_id = b.org_id AND e.board_id = b.id AND e.id = b.delete_event AND e.author_id = sqlc.arg(viewer)::uuid)
    ELSE EXISTS (SELECT 1 FROM board_versions v WHERE v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version AND v.author_id = sqlc.arg(viewer)::uuid) END AS mine) d
WHERE b.org_id = sqlc.arg(org_id) AND b.uid = sqlc.arg(uid) AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid)
  AND (b.deleted_at IS NULL OR sqlc.arg(edits)::boolean AND (d.everybodys OR d.mine));

-- name: BoardVersions :many
-- audience: viewer
-- The versions of a board that show to the viewer, newest first, without their specs: those older than before, or those of numbers. was_live is one that was
-- live when the board came to Shared, by the number that the board keeps of the last time, by the event of that move or by the number in that of a later move of the live board to Personal (a deleted
-- one may never have been live with the number that the board has), or that is live now. The board's number doesn't count while it lies in Shared and was deleted in private, or without an event that
-- says otherwise: it came there deleted, with the area of somebody who left. That is asked once, not for each version. was_live: it
-- shows to whoever may see the board. others says that somebody else who may see the board sees the version. after_shown says that the version before shows too, so that what changed may be told. It and the event are looked up for each row: by "LIMIT 1" and not EXISTS, which
-- PostgreSQL may turn into a read of all versions and of all events; and by a column of a page that is made first, since under row security an index isn't asked for "version - 1".
WITH s AS NOT MATERIALIZED (
  SELECT v.version, v.schema_version, v.created_at, v.author_kind, v.author_id, v.source, v.message, v.restored_from, v.changes,
    coalesce(v.author_id = sqlc.arg(viewer)::uuid, false) AS mine, (f.owner_id IS NULL OR f.owner_id = '00000000-0000-0000-0000-000000000001') AS for_all,
    (v.author_kind = 'local' OR v.private IS FALSE OR v.private IS NULL AND (b.shared_version IS NULL OR v.version > b.shared_version OR EXISTS (
      SELECT 1 FROM board_events m WHERE m.org_id = b.org_id AND m.board_id = b.id AND m.kind = 'move' AND m.from_area = 'shared' AND m.to_area = 'personal'
        AND m.version >= v.version AND (m.shared_version IS NULL OR m.shared_version < v.version)))) AS everybodys,
    (coalesce(v.version = (SELECT c.shared_version FROM boards c JOIN folders a ON a.org_id = c.org_id AND a.id = c.folder_id WHERE c.org_id = sqlc.arg(org_id) AND c.id = sqlc.arg(board)
        AND (c.deleted_at IS NULL OR a.owner_id IS NOT NULL OR c.shared_version < c.head_version
          OR EXISTS (SELECT 1 FROM board_events d WHERE d.org_id = c.org_id AND d.board_id = c.id AND d.id = c.delete_event AND NOT d.private))), false) OR b.deleted_at IS NULL AND v.version = b.head_version OR coalesce((
      SELECT true FROM board_events m WHERE m.org_id = b.org_id AND m.board_id = b.id AND m.kind = 'move' AND m.from_area = 'personal' AND m.to_area = 'shared'
        AND m.version = v.version LIMIT 1), (
      SELECT true FROM board_events m WHERE m.org_id = b.org_id AND m.board_id = b.id AND m.kind = 'move' AND m.from_area = 'shared' AND m.to_area = 'personal'
        AND m.live AND m.version >= v.version AND m.shared_version = v.version LIMIT 1), false)) AS was_live
  FROM board_versions v JOIN boards b ON b.org_id = v.org_id AND b.id = v.board_id JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
  WHERE v.org_id = sqlc.arg(org_id) AND v.board_id = sqlc.arg(board) AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid)),
page AS MATERIALIZED (
  SELECT s.*, s.version - 1 AS before_it FROM s
  WHERE (s.mine OR s.everybodys OR s.was_live)
    AND (sqlc.narg(before)::bigint IS NULL OR s.version < sqlc.narg(before)::bigint)
    AND (sqlc.narg(numbers)::bigint[] IS NULL OR s.version = ANY(sqlc.narg(numbers)::bigint[]))
  ORDER BY s.version DESC LIMIT sqlc.arg(lim)::int)
SELECT g.version, g.schema_version, g.created_at, g.author_kind, g.author_id, g.source, g.message, g.restored_from, g.changes, i.source_name AS import_name,
  (g.mine OR g.everybodys)::boolean AS whole, (NOT g.everybodys)::boolean AS private, g.was_live::boolean AS was_live, (g.for_all AND (g.everybodys OR g.was_live))::boolean AS others,
  coalesce((SELECT true FROM s p WHERE p.version = g.before_it AND (p.mine OR p.everybodys OR p.was_live) LIMIT 1), false)::boolean AS after_shown
FROM page g LEFT JOIN board_imports i ON i.org_id = sqlc.arg(org_id) AND i.board_id = sqlc.arg(board) AND i.version = g.version ORDER BY g.version DESC;

-- name: BoardEvents :many
-- After HistoryBoard. What happened from version from_version on and before the version before, newest first, each if it isn't private or the viewer did it.
SELECT e.kind, e.version, e.at, e.author_kind, e.author_id, e.private, e.from_area, e.to_area, e.from_titles, e.to_titles FROM board_events e
WHERE e.org_id = sqlc.arg(org_id) AND e.board_id = sqlc.arg(board) AND (NOT e.private OR e.author_kind = 'local' OR e.author_id = sqlc.arg(viewer)::uuid)
  AND e.version >= sqlc.arg(from_version)::bigint AND (sqlc.narg(before)::bigint IS NULL OR e.version < sqlc.narg(before)::bigint)
ORDER BY e.version DESC, e.at DESC, e.id DESC LIMIT sqlc.arg(lim)::int;

-- name: BoardVersionSpecs :many
-- audience: viewer
-- The specs of versions that showed to the viewer.
SELECT v.version, v.spec, v.schema_version FROM board_versions v JOIN boards b ON b.org_id = v.org_id AND b.id = v.board_id JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
WHERE v.org_id = sqlc.arg(org_id) AND v.board_id = sqlc.arg(board) AND v.version = ANY(sqlc.arg(versions)::bigint[]) AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid);

-- name: DeletedBoards :many
-- audience: viewer
-- The deleted boards that show to the viewer, who may edit boards, the last deleted first, after a cursor; q is a part of the title, as in ListBoards. place is the way to
-- the folder that a board would come back into, folder_gone the one to the folder it was deleted in, when that is deleted too, and opens the live board that has the
-- uid it had, if the viewer may see that one. private and the uid it had are as in HistoryBoard. Whatever a row needs beside itself is looked up for a page that is made first.
WITH page AS MATERIALIZED (
  SELECT b.id, b.uid, b.title, b.deleted_at, b.delete_event, f.path, (f.owner_id IS NOT NULL) AS personal, (f.deleted_at IS NOT NULL) AS homeless, (f.owner_id IS NULL AND NOT d.everybodys) AS private,
    CASE WHEN f.owner_id IS NOT NULL AND (f.parent_id IS NULL OR f.deleted_at IS NOT NULL) THEN 'personal' WHEN f.deleted_at IS NOT NULL THEN 'root' ELSE f.uid END AS folder
  FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
  CROSS JOIN LATERAL (SELECT
    CASE WHEN b.delete_event IS NOT NULL THEN
        EXISTS (SELECT 1 FROM board_events e WHERE e.org_id = b.org_id AND e.board_id = b.id AND e.id = b.delete_event AND (NOT e.private OR e.author_kind = 'local'))
      ELSE b.shared_version IS NULL OR b.shared_version < b.head_version
        OR EXISTS (SELECT 1 FROM board_versions v WHERE v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version
          AND (v.author_kind = 'local' OR v.private IS FALSE OR v.private IS NULL AND EXISTS (
            SELECT 1 FROM board_events m WHERE m.org_id = b.org_id AND m.board_id = b.id AND m.kind = 'move' AND m.from_area = 'shared' AND m.to_area = 'personal'
              AND m.version >= v.version AND (m.shared_version IS NULL OR m.shared_version < v.version)))) END AS everybodys,
    CASE WHEN b.delete_event IS NOT NULL THEN
        EXISTS (SELECT 1 FROM board_events e WHERE e.org_id = b.org_id AND e.board_id = b.id AND e.id = b.delete_event AND e.author_id = sqlc.arg(viewer)::uuid)
      ELSE EXISTS (SELECT 1 FROM board_versions v WHERE v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version AND v.author_id = sqlc.arg(viewer)::uuid) END AS mine) d
  WHERE b.org_id = sqlc.arg(org_id) AND b.deleted_at IS NOT NULL AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid)
    AND (d.everybodys OR d.mine)
    AND (sqlc.arg(q)::text = '' OR strpos(lower(b.title COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0)
    AND (sqlc.narg(after_at)::timestamptz IS NULL OR b.deleted_at < sqlc.narg(after_at)::timestamptz OR b.deleted_at = sqlc.narg(after_at)::timestamptz AND b.id > sqlc.arg(after_id)::uuid)
  ORDER BY b.deleted_at DESC, b.id LIMIT sqlc.arg(lim)::int),
named AS (SELECT p.*, coalesce(
    (SELECT h.uid FROM board_events h WHERE h.org_id = sqlc.arg(org_id) AND h.board_id = p.id AND h.live ORDER BY h.version DESC, h.at DESC, h.id DESC LIMIT 1),
    (SELECT a.resource_id FROM audit_events a WHERE a.org_id = sqlc.arg(org_id) AND a.resource_kind = 'board' AND a.action = 'board.uid.free'
      AND a.diff @> jsonb_build_array(jsonb_build_object('op', 'replace', 'path', '/uid', 'value', p.uid)) ORDER BY a.at DESC LIMIT 1), p.uid) AS had FROM page p)
SELECT g.id, g.uid, g.title, g.deleted_at, g.personal::boolean AS personal, g.folder::text AS folder, g.private::boolean AS private,
  (CASE WHEN g.homeless THEN '{}' ELSE coalesce((SELECT array_agg(a.title ORDER BY char_length(a.path)) FROM folders a WHERE a.org_id = sqlc.arg(org_id) AND starts_with(g.path, a.path)
    AND a.deleted_at IS NULL AND a.uid <> 'root' AND NOT (a.parent_id IS NULL AND a.owner_id IS NOT NULL) AND (a.owner_id IS NULL OR a.owner_id = sqlc.arg(viewer)::uuid)), '{}') END)::text[] AS place,
  (CASE WHEN EXISTS (SELECT 1 FROM folders x WHERE x.org_id = sqlc.arg(org_id) AND x.id = e.from_folder AND x.deleted_at IS NOT NULL
    AND (x.owner_id IS NULL OR x.owner_id = sqlc.arg(viewer)::uuid)) THEN e.from_titles END)::text[] AS folder_gone,
  (g.had <> g.uid)::boolean AS link_taken, coalesce(o.uid, '')::text AS opens_uid, coalesce(o.title, '')::text AS opens_title, e.author_kind, e.author_id
FROM named g LEFT JOIN board_events e ON e.org_id = sqlc.arg(org_id) AND e.board_id = g.id AND e.id = g.delete_event
LEFT JOIN LATERAL (SELECT n.uid, n.title FROM boards n JOIN folders h ON h.org_id = n.org_id AND h.id = n.folder_id
  WHERE n.org_id = sqlc.arg(org_id) AND n.uid = g.had AND n.id <> g.id AND n.deleted_at IS NULL AND (h.owner_id IS NULL OR h.owner_id = sqlc.arg(viewer)::uuid)) o ON true
ORDER BY g.deleted_at DESC, g.id;

-- name: FolderTitles :one
-- audience: viewer
-- The titles on the way to a folder that the viewer may see, from the top, {} for the top of an area.
SELECT coalesce((SELECT array_agg(a.title ORDER BY char_length(a.path)) FROM folders a WHERE a.org_id = f.org_id AND starts_with(f.path, a.path)
  AND a.deleted_at IS NULL AND a.uid <> 'root' AND NOT (a.parent_id IS NULL AND a.owner_id IS NOT NULL) AND (a.owner_id IS NULL OR a.owner_id = sqlc.arg(viewer)::uuid)), '{}')::text[] AS titles
FROM folders f WHERE f.org_id = sqlc.arg(org_id) AND f.id = sqlc.arg(id) AND (f.owner_id IS NULL OR f.owner_id = sqlc.arg(viewer)::uuid);

-- name: LastReturn :one
-- After HistoryBoard, of a live board: whether coming back was the last that happened to it, as far as the viewer may know, and whether it has another uid than
-- at its last deletion: the last event of the live board before its return tells, as in HistoryBoard.
SELECT coalesce((SELECT e.kind = 'undelete' AND (NOT e.private OR e.author_kind = 'local' OR e.author_id = sqlc.arg(viewer)::uuid) FROM board_events e
    WHERE e.org_id = sqlc.arg(org_id) AND e.board_id = sqlc.arg(board) ORDER BY e.version DESC, e.at DESC, e.id DESC LIMIT 1), false)::boolean AS returned,
  (sqlc.arg(uid)::text <> coalesce(
    (SELECT e.uid FROM board_events e WHERE e.org_id = sqlc.arg(org_id) AND e.board_id = sqlc.arg(board) AND e.live ORDER BY e.version DESC, e.at DESC, e.id DESC LIMIT 1 OFFSET 1),
    (SELECT a.resource_id FROM audit_events a WHERE a.org_id = sqlc.arg(org_id) AND a.resource_kind = 'board' AND a.action = 'board.uid.free'
      AND a.diff @> jsonb_build_array(jsonb_build_object('op', 'replace', 'path', '/uid', 'value', sqlc.arg(uid)::text)) ORDER BY a.at DESC LIMIT 1), sqlc.arg(uid)::text))::boolean AS link_taken;

-- name: LockDeletedBoard :one
-- audience: system
-- After HistoryBoard, and before it is asked again: the board may have got another uid or folder, or have come back, while this waited.
SELECT id FROM boards WHERE org_id = $1 AND id = $2 AND deleted_at IS NOT NULL FOR UPDATE;

-- name: ReturnBoard :one
-- audience: system
-- The deleted board, whose row the transaction holds, is live again in a folder that it holds too. The caller unmarks its links (UnmarkGoneLinks) and writes the event.
UPDATE boards SET deleted_at = NULL, delete_event = NULL, links_gone = false, etag = etag + 1, folder_id = sqlc.arg(folder)
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) RETURNING etag;
