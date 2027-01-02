-- What the entries of the audit log are about, as it is now (ENT-018, T11-017).

-- name: AuditThings :many
-- audience: system
-- What entries are about, by id or by uid, in whichever area and deleted or not: administrators see every action in full (ADR-0106). owner_id is there only for what is in a Personal area.
-- A deleted saved query leaves no row; its title and its area are in the entry of its deletion, but for one in a Personal area from before the log told that. Whoever deleted it there is its owner: nobody else can.
SELECT 'board'::text AS kind, b.id, b.uid, b.title AS name, (b.deleted_at IS NOT NULL)::boolean AS deleted, f.owner_id FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
 WHERE b.org_id = sqlc.arg(org_id) AND (b.id = ANY (sqlc.arg(ids)::uuid[]) OR b.uid = ANY (sqlc.arg(uids)::text[]))
UNION ALL SELECT 'folder', f.id, f.uid, f.title, f.deleted_at IS NOT NULL, f.owner_id FROM folders f
 WHERE f.org_id = sqlc.arg(org_id) AND (f.id = ANY (sqlc.arg(ids)::uuid[]) OR f.uid = ANY (sqlc.arg(uids)::text[]))
UNION ALL SELECT 'saved_query', q.id, q.uid, q.title, false, q.owner_id FROM saved_queries q
 WHERE q.org_id = sqlc.arg(org_id) AND (q.id = ANY (sqlc.arg(ids)::uuid[]) OR q.uid = ANY (sqlc.arg(uids)::text[]))
UNION ALL SELECT 'saved_query', a.subject_id, a.resource_id, coalesce(a.diff->0->'value'->>'title', ''), true, CASE WHEN a.diff->0->'value'->>'area' = 'personal' THEN a.actor_id END FROM audit_events a
 WHERE a.org_id = sqlc.arg(org_id) AND a.rclass = 13 AND a.subject_id = ANY (sqlc.arg(ids)::uuid[]) AND a.action = 'saved_query.delete' AND a.diff IS NOT NULL
UNION ALL SELECT 'contact_point', c.id, c.uid, c.name, c.deleted_at IS NOT NULL, NULL FROM contact_points c
 WHERE c.org_id = sqlc.arg(org_id) AND (c.id = ANY (sqlc.arg(ids)::uuid[]) OR c.uid = ANY (sqlc.arg(uids)::text[]))
UNION ALL SELECT 'alert_rule', r.id, r.uid, r.title, r.deleted_at IS NOT NULL, NULL FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.uid = ANY (sqlc.arg(uids)::text[])
UNION ALL SELECT 'silence', s.id, s.uid, '', false, NULL FROM silences s WHERE s.org_id = sqlc.arg(org_id) AND s.uid = ANY (sqlc.arg(uids)::text[])
UNION ALL SELECT 'incident', i.id, 'INC-' || i.number, i.title, false, NULL FROM incidents i WHERE i.org_id = sqlc.arg(org_id) AND i.number = ANY (sqlc.arg(incidents)::bigint[])
UNION ALL SELECT 'notification_template', n.id, n.name, n.name, false, NULL FROM notification_templates n WHERE n.org_id = sqlc.arg(org_id) AND n.name = ANY (sqlc.arg(uids)::text[]);

-- name: AuditFacts :many
-- What versions of boards changed, those written in private too: ids and versions are pairs.
SELECT v.board_id, v.version, v.changes FROM (SELECT unnest(sqlc.arg(ids)::uuid[]) AS board_id, unnest(sqlc.arg(versions)::bigint[]) AS version) k
 JOIN board_versions v ON v.board_id = k.board_id AND v.version = k.version WHERE v.org_id = sqlc.arg(org_id) AND v.changes IS NOT NULL;
