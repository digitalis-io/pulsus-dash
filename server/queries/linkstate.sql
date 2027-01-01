-- The link states of the alert rule links (#579, T16-032, T11 §4.6). Every statement names
-- org_id explicitly (T11-002) in addition to the row-level security policies.

-- name: LockLinkBoard :exec
-- A board's link lock: a transaction-scoped advisory lock on (organisation, board uid), taken by
-- every writer of the board's link rows (the rule writes, the board save, delete and create, the
-- sweeper) in byte order of the uids, once per transaction. It also serialises a board's creation
-- against a link to its uid: no board row is there to lock yet.
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.boardlinks:' || sqlc.arg(org_id)::uuid::text || ':' || sqlc.arg(uid)::text, 0));

-- name: LinkBoard :many
-- audience: shared
-- A board's head as a link sees it: its head version, deleted or not, and the head spec with its
-- schema version. No row: no shared board of the organisation has the uid (uids are unique, deleted
-- boards included; a personal board is a missing one, #879).
SELECT b.title, b.head_version, (b.deleted_at IS NOT NULL)::boolean AS deleted, v.spec, v.schema_version
FROM boards b JOIN board_versions v ON v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version
JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
WHERE b.org_id = sqlc.arg(org_id) AND b.uid = sqlc.arg(uid)::text AND f.owner_id IS NULL;

-- name: BoardLinkRows :many
-- The link rows of a board, by rule and panel.
SELECT rule_id, panel_id, refs, source_query_hash, rule_query_hash, board_gone FROM alert_rule_links
WHERE org_id = $1 AND board_uid = $2 ORDER BY rule_id, panel_id;

-- name: BoardRuleLinks :many
-- The links that live rules have to a board, each with its rule and the state that the rule list shows for it, by rule and panel.
SELECT r.id, r.uid, r.title, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team, l.panel_id, l.refs, l.source_query_hash, l.rule_query_hash, l.board_gone,
  (CASE WHEN r.paused THEN 'paused' ELSE coalesce((SELECT i.state FROM alert_instances i WHERE i.org_id = r.org_id AND i.rule_id = r.id AND i.state <> 'normal' AND i.state <> 'paused'
    ORDER BY array_position(ARRAY['firing', 'error', 'nodata', 'pending', 'resolved'], i.state) LIMIT 1), 'normal') END)::text AS state
FROM alert_rule_links l JOIN alert_rules r ON r.org_id = l.org_id AND r.id = l.rule_id AND r.deleted_at IS NULL
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE l.org_id = sqlc.arg(org_id) AND l.board_uid = sqlc.arg(uid)::text ORDER BY lower(r.title), r.uid COLLATE "C", l.panel_id COLLATE "C";

-- name: MarkGoneLinks :exec
-- The board of the uid is deleted: the links there are were made for it, which is board unless nobody knows. The caller holds the uid's link
-- lock, so a link that is made afterwards sees the deletion, and is meant for a board to come.
UPDATE alert_rule_links SET board_gone = true, board_gone_id = sqlc.narg(board)::uuid WHERE org_id = sqlc.arg(org_id) AND board_uid = sqlc.arg(uid)::text AND NOT board_gone;

-- name: UnmarkGoneLinks :exec
-- The board of the uid came back: the links that were made for it are links to it again, those of another board that had the uid before stay as they are. Of one
-- marked before migration 55, or by an older server, nobody knows whose it was, so it counts only if no board ever gave the uid up. The caller holds the uid's link lock.
UPDATE alert_rule_links l SET board_gone = false, board_gone_id = NULL WHERE l.org_id = sqlc.arg(org_id) AND l.board_uid = sqlc.arg(uid)::text AND l.board_gone
  AND (l.board_gone_id = sqlc.arg(board)::uuid OR l.board_gone_id IS NULL AND NOT EXISTS (SELECT 1 FROM audit_events a
    WHERE a.org_id = sqlc.arg(org_id) AND a.resource_kind = 'board' AND a.resource_id = sqlc.arg(uid)::text AND a.action = 'board.uid.free'));

-- name: GoneLinks :many
-- The links of a rule that are marked, with the source each was made with, and the board it was made for, null when nobody knows.
SELECT board_uid, panel_id, source_board_version, source_query_hash, board_gone_id FROM alert_rule_links WHERE org_id = $1 AND rule_id = $2 AND board_gone;

-- name: SetLinkStates :exec
-- The computed states of a board's rows, one statement; checked_at is now() (display only), and an
-- unverified row keeps no checked_at and no checked head.
UPDATE alert_rule_links l SET link_state = u.state, drift = nullif(u.drift, ''), unlinked_reason = nullif(u.reason, ''),
  panel_query_hash = u.panel_hash, checked_at = CASE WHEN u.state = 'unverified' THEN NULL ELSE now() END,
  checked_board_version = CASE WHEN u.state = 'unverified' THEN NULL ELSE u.cv END,
  checked_board_deleted = CASE WHEN u.state = 'unverified' THEN NULL ELSE u.cd END
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(panel_ids)::text[]), unnest(sqlc.arg(states)::text[]),
       unnest(sqlc.arg(drifts)::text[]), unnest(sqlc.arg(reasons)::text[]), unnest(sqlc.arg(panel_hashes)::bytea[]),
       unnest(sqlc.arg(cvs)::bigint[]), unnest(sqlc.arg(cds)::boolean[]))
     AS u(rule_id, panel_id, state, drift, reason, panel_hash, cv, cd)
WHERE l.org_id = sqlc.arg(org_id) AND l.board_uid = sqlc.arg(uid)::text AND l.rule_id = u.rule_id AND l.panel_id = u.panel_id;

-- name: StaleLinkBoards :many
-- audience: shared
-- The boards, after the cursor, with a link row whose checked head is not the board's committed
-- head (no timestamps: NULL is stale), in uid order. A personal board is no board (#879).
SELECT DISTINCT l.board_uid::text AS board_uid FROM alert_rule_links l
LEFT JOIN boards b ON b.org_id = l.org_id AND b.uid = l.board_uid AND EXISTS (SELECT 1 FROM folders f WHERE f.org_id = b.org_id AND f.id = b.folder_id AND f.owner_id IS NULL)
WHERE l.org_id = sqlc.arg(org_id) AND l.board_uid > sqlc.arg(after)::text
  AND (l.checked_board_version IS DISTINCT FROM coalesce(b.head_version, 0)
       OR l.checked_board_deleted IS DISTINCT FROM (b.deleted_at IS NOT NULL))
ORDER BY 1 LIMIT sqlc.arg(lim);
