-- What the entries of the audit log are about, as it is now (ENT-018, T11-017).

-- name: AuditThings :many
-- audience: shared
-- The names of what entries are about, by id or by uid, of what an entry may tell: everybody who reads the log gets the same, the owner of a Personal area too. So what has no
-- row here is either gone or not for everybody to know. Of what is deleted being in Shared isn't enough, as the area of somebody who left takes along what was deleted
-- in it: a board must have been deleted where everybody saw it (as everybodys in HistoryBoard, T11-031), and a folder's deletion have a diff, which it has in Shared alone. One without
-- a subject may be that of another folder with the uid, so it doesn't count.
SELECT 'board'::text AS kind, b.id, b.uid, b.title AS name, (b.deleted_at IS NOT NULL)::boolean AS deleted FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
 WHERE b.org_id = sqlc.arg(org_id) AND (b.id = ANY (sqlc.arg(ids)::uuid[]) OR b.uid = ANY (sqlc.arg(uids)::text[])) AND f.owner_id IS NULL AND CASE
   WHEN b.deleted_at IS NULL THEN true
   WHEN b.delete_event IS NOT NULL THEN EXISTS (SELECT 1 FROM board_events e WHERE e.org_id = b.org_id AND e.board_id = b.id AND e.id = b.delete_event AND (NOT e.private OR e.author_kind = 'local'))
   ELSE b.shared_version IS NULL OR b.shared_version < b.head_version
     OR EXISTS (SELECT 1 FROM board_versions v WHERE v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version
       AND (v.author_kind = 'local' OR v.private IS FALSE OR v.private IS NULL AND EXISTS (
         SELECT 1 FROM board_events m WHERE m.org_id = b.org_id AND m.board_id = b.id AND m.kind = 'move' AND m.from_area = 'shared' AND m.to_area = 'personal'
           AND m.version >= v.version AND (m.shared_version IS NULL OR m.shared_version < v.version)))) END
UNION ALL SELECT 'folder', f.id, f.uid, f.title, f.deleted_at IS NOT NULL FROM folders f
 WHERE f.org_id = sqlc.arg(org_id) AND (f.id = ANY (sqlc.arg(ids)::uuid[]) OR f.uid = ANY (sqlc.arg(uids)::text[])) AND f.owner_id IS NULL AND (f.deleted_at IS NULL
   OR EXISTS (SELECT 1 FROM audit_events a WHERE a.org_id = f.org_id AND a.rclass = 13 AND a.subject_id = f.id AND a.action = 'folder.delete' AND a.diff IS NOT NULL))
UNION ALL SELECT 'saved_query', q.id, q.uid, q.title, false FROM saved_queries q
 WHERE q.org_id = sqlc.arg(org_id) AND (q.id = ANY (sqlc.arg(ids)::uuid[]) OR q.uid = ANY (sqlc.arg(uids)::text[])) AND q.owner_id IS NULL
UNION ALL SELECT 'contact_point', c.id, c.uid, c.name, c.deleted_at IS NOT NULL FROM contact_points c
 WHERE c.org_id = sqlc.arg(org_id) AND (c.id = ANY (sqlc.arg(ids)::uuid[]) OR c.uid = ANY (sqlc.arg(uids)::text[]))
UNION ALL SELECT 'alert_rule', r.id, r.uid, r.title, r.deleted_at IS NOT NULL FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.uid = ANY (sqlc.arg(uids)::text[])
UNION ALL SELECT 'silence', s.id, s.uid, '', false FROM silences s WHERE s.org_id = sqlc.arg(org_id) AND s.uid = ANY (sqlc.arg(uids)::text[])
UNION ALL SELECT 'incident', i.id, 'INC-' || i.number, i.title, false FROM incidents i WHERE i.org_id = sqlc.arg(org_id) AND i.number = ANY (sqlc.arg(incidents)::bigint[])
UNION ALL SELECT 'notification_template', n.id, n.name, n.name, false FROM notification_templates n WHERE n.org_id = sqlc.arg(org_id) AND n.name = ANY (sqlc.arg(uids)::text[]);

-- name: AuditFacts :many
-- What versions of boards changed: ids and versions are pairs. None of a version that was written in private or of which nobody said, nor of the one after it: that would tell
-- what was there before.
SELECT v.board_id, v.version, v.changes FROM (SELECT unnest(sqlc.arg(ids)::uuid[]) AS board_id, unnest(sqlc.arg(versions)::bigint[]) AS version) k
 JOIN board_versions v ON v.board_id = k.board_id AND v.version = k.version
 WHERE v.org_id = sqlc.arg(org_id) AND v.private IS FALSE AND v.changes IS NOT NULL
   AND EXISTS (SELECT 1 FROM board_versions p WHERE p.org_id = v.org_id AND p.board_id = v.board_id AND p.version = v.version - 1 AND p.private IS FALSE);
