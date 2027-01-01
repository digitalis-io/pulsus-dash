-- Alert rules, their versions and link rows (#524 Part A, T11 §4.6). Every query names
-- org_id = $1 explicitly (T11-002) in addition to the row-level security policies.
-- Alert rules reach everyone, so here a personal board is a missing board and a personal folder an unknown
-- one, for their owner too (#879, ALR-101); a rule that is in one all the same reads as one in the root.

-- name: InsertRule :one
-- The head at version 1, ETag 1, paused or not (#682: an import's new rule starts paused); nothing
-- is written when the uid is taken in the organisation.
INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard, paused)
VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 1, $8, sqlc.arg(paused)::boolean) ON CONFLICT (org_id, uid) DO NOTHING RETURNING id;

-- name: InsertRuleVersion :exec
-- author_name is the author's display name then (#530 §3.7); '' (the local principal, the
-- server) is NULL. source is the writer ('' is 'ui'; #682: 'import').
INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, author_id, author_name, source)
VALUES ($1, $2, $3, $4, $5, $6, $7, sqlc.narg(author_id), nullif(sqlc.arg(author_name)::text, ''),
  coalesce(nullif(sqlc.arg(source)::text, ''), 'ui'));

-- name: LockRule :one
SELECT id, etag, coalesce(managed_by, '')::text AS managed_by FROM alert_rules WHERE org_id = $1 AND uid = $2 AND deleted_at IS NULL FOR UPDATE;

-- name: RuleAuthzRefByUID :one
-- #530 §3.3: what the authoriser is asked about a rule, deleted or not: its head spec's owner team.
SELECT r.id, r.uid, (r.deleted_at IS NOT NULL)::boolean AS deleted,
       coalesce(v.spec->>'ownerTeam', '')::text AS owner_team
FROM alert_rules r JOIN alert_rule_versions v
  ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = $1 AND r.uid = $2;

-- name: RuleIDByUID :one
SELECT id FROM alert_rules WHERE org_id = $1 AND uid = $2 AND deleted_at IS NULL;

-- name: GetRuleHead :one
-- audience: shared
-- #672: with its managing source ('' when none) and its folder's uid. A personal folder reads as root, here and
-- below; row security may hide it altogether (#60), so no rule is joined to its folder but by LEFT JOIN.
SELECT r.id, r.uid, r.title, r.kind, r.head_version, r.etag, r.paused, v.spec, v.schema_version, v.content_hash, v.created_at,
       v.author_kind, v.author_id, v.author_name,
       (SELECT count(*) FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id)::bigint AS links,
       coalesce(r.managed_by, '')::text AS managed_by,
       coalesce((SELECT f.uid FROM folders f WHERE f.org_id = r.org_id AND f.id = r.folder_id AND f.owner_id IS NULL), 'root')::text AS folder_uid,
       r.last_eval_at, coalesce(r.last_eval_status, '')::text AS last_eval_status, ds.n AS stopped, ds.since AS stopped_since
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
CROSS JOIN LATERAL (SELECT count(*)::bigint AS n, coalesce(min((i.eval_state->>'noDataSince')::bigint), 0)::bigint AS since FROM alert_instances i
  WHERE i.org_id = r.org_id AND i.rule_id = r.id AND i.state IN ('firing', 'error') AND i.eval_state->>'missed' = '3' AND (i.state = 'firing' OR coalesce(i.eval_state->>'openSince', '0') <> '0')) ds
WHERE r.org_id = $1 AND r.uid = $2 AND r.deleted_at IS NULL;

-- name: MoveRuleHead :exec
UPDATE alert_rules SET head_version = $3, etag = etag + 1, title = $4, kind = $5 WHERE org_id = $1 AND id = $2;

-- name: RulePausedForMark :many
-- #616: the delivery worker's read of a notification's rule inside its mark transaction. FOR KEY
-- SHARE conflicts with SetPaused's FOR UPDATE (LockRule), so a pause and a mark serialise: a pause
-- waits for an in-flight mark to commit, and a mark waits for an in-flight pause and then reads it.
-- It does not conflict with the evaluator's updates of the rule's marks. No row: a deleted rule.
SELECT paused FROM alert_rules WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL FOR KEY SHARE;

-- name: SetRulePaused :exec
-- #616: no new version; the ETag moves, so a client holding the old one must read again.
UPDATE alert_rules SET paused = $3, etag = etag + 1 WHERE org_id = $1 AND id = $2;

-- name: OpenPauseSpan :exec
-- #616: a pause opens the rule's span (in SetPaused's transaction, under its FOR UPDATE).
INSERT INTO rule_pause_spans (org_id, rule_id, span_id, paused_at) VALUES ($1, $2, $3, now());

-- name: ClosePauseSpan :exec
-- #616: a resume records resumed_at on the open span; the evaluator settles it later.
UPDATE rule_pause_spans SET resumed_at = now() WHERE org_id = $1 AND rule_id = $2 AND resumed_at IS NULL;

-- name: EndPauseSpans :exec
-- #616: a deleted rule's unsettled spans end at its deletion (in the delete's transaction, after
-- SoftDeleteRule): deadlines before it stay held, later ones are closeDeleted's. The deletion is
-- the row's deleted_at, which migration 39's trigger stamps after the row lock (#635).
UPDATE rule_pause_spans s SET resumed_at = coalesce(s.resumed_at, d.at), settled_at = d.at
FROM (SELECT coalesce((SELECT a.deleted_at FROM alert_rules a WHERE a.org_id = $1 AND a.id = $2), now()) AS at) d
WHERE s.org_id = $1 AND s.rule_id = $2 AND s.settled_at IS NULL;

-- name: WakeHeldJobs :execrows
-- #616: a resume makes the rule's held notification jobs due now, so a job deferred to its
-- expires_at is sent before it. The worker defers a job in the transaction that read the rule FOR
-- KEY SHARE, which this resume's FOR UPDATE waited for: no deferral can land after this.
-- Every unexpired held pending job counts, also one already due, so the resume's wake-up reaches
-- an idle worker that would otherwise sleep to its next poll past the job's expiry.
UPDATE delivery_jobs SET due_at = least(due_at, now())
WHERE org_id = sqlc.arg(org_id) AND done_at IS NULL AND last_error = sqlc.arg(held)::text AND expires_at > now()
  AND digest_due_at IS NULL
  AND payload->'alerts' @> jsonb_build_array(jsonb_build_object('ruleId', sqlc.arg(rule_id)::uuid::text));

-- name: WakeHeldDigestJobs :execrows
-- #633 §4.7: a resume wakes the held digest jobs that carry the rule among their members' pause
-- rules (payload.pauseCheckRules, the union); their due_at stays 'infinity'.
UPDATE delivery_jobs SET digest_due_at = least(digest_due_at, now())
WHERE org_id = sqlc.arg(org_id) AND done_at IS NULL AND digest_due_at IS NOT NULL AND last_error = sqlc.arg(held)::text
  AND expires_at > now() AND payload->'pauseCheckRules' @> to_jsonb(sqlc.arg(rule_id)::uuid::text);

-- name: WakeHeldGatedJobs :execrows
-- #703: a resume wakes the held gated rows (owner jobs and digest jobs with an owner member) that
-- carry the rule: their gate_due_at now (an older binary's wake misses a gated digest; its hold
-- polls).
UPDATE delivery_jobs SET gate_due_at = least(gate_due_at, now())
WHERE org_id = sqlc.arg(org_id) AND done_at IS NULL AND gate_due_at IS NOT NULL AND last_error = sqlc.arg(held)::text
  AND least(expires_at, gate_expires_at) > now()
  AND (payload->'pauseCheckRules' @> to_jsonb(sqlc.arg(rule_id)::uuid::text)
       OR payload->'alerts' @> jsonb_build_array(jsonb_build_object('ruleId', sqlc.arg(rule_id)::uuid::text)));

-- name: SoftDeleteRule :exec
UPDATE alert_rules SET deleted_at = now(), etag = etag + 1 WHERE org_id = $1 AND id = $2;

-- name: DeleteRuleLinks :exec
DELETE FROM alert_rule_links WHERE org_id = $1 AND rule_id = $2;

-- name: InsertRuleLink :exec
-- A link row with the state the save computed (#579): checked_at now() unless unverified, and the
-- checked head (NULL while unverified).
INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash,
  link_state, drift, unlinked_reason, panel_query_hash, checked_at, checked_board_version, checked_board_deleted, board_gone, board_gone_id)
VALUES ($1, $2, $3, $4, sqlc.arg(refs)::text[], $5, $6, $7, $8, sqlc.arg(state)::text, nullif(sqlc.arg(drift)::text, ''),
  nullif(sqlc.arg(reason)::text, ''), sqlc.narg(panel_hash)::bytea,
  CASE WHEN sqlc.arg(state)::text = 'unverified' THEN NULL ELSE now() END, sqlc.narg(cv)::bigint, sqlc.narg(cd)::boolean, sqlc.arg(gone)::boolean, sqlc.narg(gone_id)::uuid);

-- name: ListRuleLinks :many
-- audience: shared
-- The rule's stored link rows, with the title of a live board of the organisation that has the uid (not of the successor of a deleted one).
SELECT l.board_uid, l.panel_id, l.link_state, l.drift, l.unlinked_reason, b.title AS board_title
FROM alert_rule_links l LEFT JOIN boards b ON b.org_id = l.org_id AND b.uid = l.board_uid AND b.deleted_at IS NULL AND NOT l.board_gone
  AND EXISTS (SELECT 1 FROM folders f WHERE f.org_id = b.org_id AND f.id = b.folder_id AND f.owner_id IS NULL)
WHERE l.org_id = $1 AND l.rule_id = $2 ORDER BY l.board_uid, l.panel_id;

-- name: ListRules :many
-- audience: shared
-- Live rules matching q (a substring, folded ASCII-only, of the title, a query text, a label key
-- or a label value; strpos: % and _ are literal), board (a link row with the uid, of a live board
-- of the organisation), team (the head spec's ownerTeam), folder (the uid of the rule's folder),
-- kinds and severities (empty keeps every rule, #529), link (linked: at least one stored row;
-- standalone: none; unlinked or drifted: at least one row in that state, #579) and states (the rule state, #576 §4.6; empty keeps every rule); "" is absent.
-- Each row carries its non-normal instance counts, its state (paused, else the worst instance
-- state firing > error > nodata > pending > resolved, else normal; nodata too when the last evaluation found no data, unless
-- that is what the rule looks for: a rule without data is never shown as healthy, T16-003), how many of its alerts that fire have no data
-- any more (after three checks, those that went into Error included) and since when the first, and its link rows, distinct
-- boards, drifted and unlinked rows and the reason of its first unlinked row by (board, panel) (lk). Keyset: newest head first, then uid ascending, strictly after the cursor. Only the
-- rules the caller may read are listed (T11-024, #530): read_all, or a (read_ids[i],
-- read_teams[i]) pair matching the rule's id and its head's owner team in this snapshot.
SELECT r.id, r.uid, r.title, r.kind, coalesce(v.spec->>'severity', '')::text AS severity, r.head_version, r.paused, v.created_at,
       v.author_kind, v.author_id, v.author_name, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team,
       lk.links, lk.boards, lk.drifted, lk.unlinked, lk.reason,
       st.state::text AS state, c.pending, c.firing, c.resolved, c.nodata, c.error, c.paused AS paused_instances,
       r.last_eval_at, coalesce(r.last_eval_status, '')::text AS last_eval_status, coalesce(r.managed_by, '')::text AS managed_by, r.etag,
       c.stopped, c.stopped_since
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
CROSS JOIN LATERAL (
  SELECT count(*)::bigint AS links, count(DISTINCT l.board_uid)::bigint AS boards,
         count(*) FILTER (WHERE l.link_state = 'drifted')::bigint AS drifted,
         count(*) FILTER (WHERE l.link_state = 'unlinked')::bigint AS unlinked,
         coalesce((array_agg(l.unlinked_reason ORDER BY l.board_uid, l.panel_id) FILTER (WHERE l.link_state = 'unlinked'))[1], '')::text AS reason
  FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id) lk
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE i.state = 'pending')::bigint AS pending, count(*) FILTER (WHERE i.state = 'firing')::bigint AS firing,
         count(*) FILTER (WHERE i.state = 'resolved')::bigint AS resolved, count(*) FILTER (WHERE i.state = 'nodata')::bigint AS nodata,
         count(*) FILTER (WHERE i.state = 'error')::bigint AS error, count(*) FILTER (WHERE i.state = 'paused')::bigint AS paused,
         count(*) FILTER (WHERE i.state IN ('firing', 'error') AND i.eval_state->>'missed' = '3' AND (i.state = 'firing' OR coalesce(i.eval_state->>'openSince', '0') <> '0'))::bigint AS stopped,
         coalesce(min((i.eval_state->>'noDataSince')::bigint)
           FILTER (WHERE i.state IN ('firing', 'error') AND i.eval_state->>'missed' = '3' AND (i.state = 'firing' OR coalesce(i.eval_state->>'openSince', '0') <> '0')), 0)::bigint AS stopped_since
  FROM alert_instances i WHERE i.org_id = r.org_id AND i.rule_id = r.id AND i.state <> 'normal') c
CROSS JOIN LATERAL (
  SELECT CASE WHEN r.paused THEN 'paused' WHEN c.firing > 0 THEN 'firing' WHEN c.error > 0 THEN 'error'
              WHEN c.nodata > 0 OR (r.last_eval_status = 'noData' AND r.kind <> 'absence') THEN 'nodata'
              WHEN r.last_eval_status = 'noLines' AND r.kind <> 'absence' THEN 'nolines'
              WHEN c.pending > 0 THEN 'pending' WHEN c.resolved > 0 THEN 'resolved' ELSE 'normal' END AS state) st
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (coalesce(cardinality(sqlc.arg(states)::text[]), 0) = 0 OR st.state = ANY(sqlc.arg(states)::text[]))
  AND (sqlc.arg(q)::text = ''
       OR strpos(lower(r.title COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v.spec->'queries') qq
                  WHERE strpos(lower((qq->>'text') COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0)
       OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(v.spec->'labels', '{}'::jsonb)) lb
                  WHERE strpos(lower(lb.key COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
                     OR strpos(lower(lb.value COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0))
  AND (sqlc.arg(board)::text = '' OR (EXISTS (SELECT 1 FROM alert_rule_links l
                                              WHERE l.org_id = r.org_id AND l.rule_id = r.id AND l.board_uid = sqlc.arg(board)::text AND NOT l.board_gone)
                                      AND EXISTS (SELECT 1 FROM boards b
                                                  WHERE b.org_id = r.org_id AND b.uid = sqlc.arg(board)::text AND b.deleted_at IS NULL
                                                    AND EXISTS (SELECT 1 FROM folders f WHERE f.org_id = b.org_id AND f.id = b.folder_id AND f.owner_id IS NULL))))
  AND (sqlc.arg(team)::text = '' OR coalesce(v.spec->>'ownerTeam', '') = sqlc.arg(team)::text)
  AND (sqlc.arg(folder)::text = '' OR coalesce((SELECT f.uid FROM folders f
        WHERE f.org_id = r.org_id AND f.id = r.folder_id AND f.owner_id IS NULL), 'root') = sqlc.arg(folder)::text)
  AND (coalesce(cardinality(sqlc.arg(kinds)::text[]), 0) = 0 OR r.kind = ANY(sqlc.arg(kinds)::text[]))
  AND (coalesce(cardinality(sqlc.arg(severities)::text[]), 0) = 0
       OR coalesce(v.spec->>'severity', '') = ANY(sqlc.arg(severities)::text[]))
  AND CASE sqlc.arg(link)::text WHEN '' THEN true WHEN 'linked' THEN lk.links > 0 WHEN 'standalone' THEN lk.links = 0
        WHEN 'unlinked' THEN lk.unlinked > 0 WHEN 'drifted' THEN lk.drifted > 0 ELSE false END
  AND (sqlc.narg(after_at)::timestamptz IS NULL OR v.created_at < sqlc.narg(after_at)::timestamptz
       OR (v.created_at = sqlc.narg(after_at)::timestamptz AND r.uid > sqlc.arg(after_uid)::text))
ORDER BY v.created_at DESC, r.uid
LIMIT sqlc.arg(lim);

-- name: ExportRuleHeads :many
-- audience: shared
-- #672: live rules of ids with their folder uid and head spec, by uid in byte order.
SELECT r.id, r.uid, coalesce(f.uid, 'root')::text AS folder_uid, v.spec, v.schema_version
FROM alert_rules r
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
LEFT JOIN folders f ON f.org_id = r.org_id AND f.id = r.folder_id AND f.owner_id IS NULL
WHERE r.org_id = sqlc.arg(org_id) AND r.id = ANY(sqlc.arg(ids)::uuid[]) AND r.deleted_at IS NULL
ORDER BY r.uid COLLATE "C";

-- name: ImportTargets :many
-- audience: shared
-- #682: the rules of the organisation with the uids, live or deleted, with their head (and its
-- owner team, which the import's read check is asked about), managing source and folder uid.
SELECT r.id, r.uid, (r.deleted_at IS NOT NULL)::boolean AS deleted, r.etag, r.head_version,
       coalesce(r.managed_by, '')::text AS managed_by, coalesce(f.uid, 'root')::text AS folder_uid,
       v.spec, v.schema_version, v.content_hash, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team
FROM alert_rules r
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
LEFT JOIN folders f ON f.org_id = r.org_id AND f.id = r.folder_id AND f.owner_id IS NULL
WHERE r.org_id = sqlc.arg(org_id) AND r.uid = ANY(sqlc.arg(uids)::text[])
ORDER BY r.uid COLLATE "C";

-- name: LockImportTargets :many
-- audience: shared
-- #682: ImportTargets under the rows' locks. SKIP LOCKED never waits on a row another transaction
-- holds: a skipped row is left out, and the import treats it as changed.
SELECT r.id, r.uid, (r.deleted_at IS NOT NULL)::boolean AS deleted, r.etag, r.head_version,
       coalesce(r.managed_by, '')::text AS managed_by, coalesce(f.uid, 'root')::text AS folder_uid,
       v.spec, v.schema_version, v.content_hash, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team
FROM alert_rules r
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
LEFT JOIN folders f ON f.org_id = r.org_id AND f.id = r.folder_id AND f.owner_id IS NULL
WHERE r.org_id = sqlc.arg(org_id) AND r.uid = ANY(sqlc.arg(uids)::text[])
ORDER BY r.uid COLLATE "C"
FOR UPDATE OF r SKIP LOCKED;

-- name: LockImportUID :exec
-- #682: a transaction-scoped advisory lock on (organisation, rule uid), taken by an import commit
-- for each uid of its documents in byte order before it reads them: two imports of the same new
-- uids serialise (no row exists yet to lock).
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.ruleuid:' || sqlc.arg(org_id)::uuid::text || ':' || sqlc.arg(uid)::text, 0));

-- name: RecordRuleDeletion :exec
-- #666: before a restore, the rule's deletion as an interval [deleted_at, now), so that the state
-- at a past time does not see the rule while it was deleted.
INSERT INTO alert_rule_deletions (org_id, rule_id, deleted_at, restored_at)
SELECT r.org_id, r.id, r.deleted_at, greatest(r.deleted_at, now()) FROM alert_rules r
WHERE r.org_id = $1 AND r.id = $2 AND r.deleted_at IS NOT NULL
ON CONFLICT DO NOTHING;

-- name: RestoreRule :execrows
-- #682: a deleted rule back under its id at version head_version, paused or not, its ETag and its
-- evaluation epoch moved (a tick that read the old epoch commits nothing).
UPDATE alert_rules SET deleted_at = NULL, paused = sqlc.arg(paused)::boolean, head_version = $3, title = $4, kind = $5, etag = etag + 1,
  eval_epoch = eval_epoch + 1, starts_fresh = true
WHERE org_id = $1 AND id = $2 AND deleted_at IS NOT NULL;

-- name: ResetInstances :exec
-- What is shown of a rule just brought back, until its next tick: nothing is firing, and no acknowledgement holds (its episode is over).
-- eval_state stays: from it the tick knows what the dispatcher was last told.
UPDATE alert_instances SET state = 'normal', state_since = now(), active_at = NULL, fired_at = NULL, resolved_at = NULL, incident_id = NULL,
  acked_by = NULL, acked_at = NULL, flags = 0
WHERE org_id = $1 AND rule_id = $2;

-- name: FolderIDByUID :one
-- audience: shared
-- A deleted folder (#877) too: the rules in it stay.
SELECT id, (deleted_at IS NOT NULL)::boolean AS deleted FROM folders WHERE org_id = $1 AND uid = $2 AND owner_id IS NULL;

-- name: RuleFacets :one
-- audience: shared
-- The link facets over the readable rules matching every filter of ListRules but link, states and
-- the cursor (#529); unlinked and drifted count the rules with a row in that state (#579).
SELECT count(*) FILTER (WHERE lk.links > 0)::bigint AS linked, count(*) FILTER (WHERE lk.links = 0)::bigint AS standalone,
       count(*) FILTER (WHERE lk.unlinked > 0)::bigint AS unlinked, count(*) FILTER (WHERE lk.drifted > 0)::bigint AS drifted
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
CROSS JOIN LATERAL (
  SELECT count(*)::bigint AS links, count(DISTINCT l.board_uid)::bigint AS boards,
         count(*) FILTER (WHERE l.link_state = 'drifted')::bigint AS drifted,
         count(*) FILTER (WHERE l.link_state = 'unlinked')::bigint AS unlinked,
         coalesce((array_agg(l.unlinked_reason ORDER BY l.board_uid, l.panel_id) FILTER (WHERE l.link_state = 'unlinked'))[1], '')::text AS reason
  FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id) lk
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (sqlc.arg(q)::text = ''
       OR strpos(lower(r.title COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v.spec->'queries') qq
                  WHERE strpos(lower((qq->>'text') COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0)
       OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(v.spec->'labels', '{}'::jsonb)) lb
                  WHERE strpos(lower(lb.key COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
                     OR strpos(lower(lb.value COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0))
  AND (sqlc.arg(board)::text = '' OR (EXISTS (SELECT 1 FROM alert_rule_links l
                                              WHERE l.org_id = r.org_id AND l.rule_id = r.id AND l.board_uid = sqlc.arg(board)::text AND NOT l.board_gone)
                                      AND EXISTS (SELECT 1 FROM boards b
                                                  WHERE b.org_id = r.org_id AND b.uid = sqlc.arg(board)::text AND b.deleted_at IS NULL
                                                    AND EXISTS (SELECT 1 FROM folders f WHERE f.org_id = b.org_id AND f.id = b.folder_id AND f.owner_id IS NULL))))
  AND (sqlc.arg(team)::text = '' OR coalesce(v.spec->>'ownerTeam', '') = sqlc.arg(team)::text)
  AND (sqlc.arg(folder)::text = '' OR coalesce((SELECT f.uid FROM folders f
        WHERE f.org_id = r.org_id AND f.id = r.folder_id AND f.owner_id IS NULL), 'root') = sqlc.arg(folder)::text)
  AND (coalesce(cardinality(sqlc.arg(kinds)::text[]), 0) = 0 OR r.kind = ANY(sqlc.arg(kinds)::text[]))
  AND (coalesce(cardinality(sqlc.arg(severities)::text[]), 0) = 0
       OR coalesce(v.spec->>'severity', '') = ANY(sqlc.arg(severities)::text[]));

-- name: BoardLive :one
-- audience: shared
-- Whether a live board of the organisation has the uid (#529: the list's board filter).
SELECT EXISTS (SELECT 1 FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
  WHERE b.org_id = sqlc.arg(org_id) AND b.uid = sqlc.arg(uid)::text AND b.deleted_at IS NULL AND f.owner_id IS NULL);

-- The filter options (#529): the owner teams, folders or live linked boards of the readable live
-- rules whose label or value contains q (folded ASCII-only; "" all), in keyset pages strictly after
-- (after_sort, after_value) ("" = the first page), byte order ("C"). Each carries its first three
-- contributing rules by id (id, uid, head owner team), which the service re-checks.

-- name: RuleTeamOptions :many
SELECT t.team::text AS value, (array_agg(r.id ORDER BY r.id))[1:3]::uuid[] AS ref_ids,
       (array_agg(r.uid ORDER BY r.id))[1:3]::text[] AS ref_uids,
       (array_agg(t.team::text ORDER BY r.id))[1:3]::text[] AS ref_teams
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
CROSS JOIN LATERAL (SELECT coalesce(v.spec->>'ownerTeam', '')::text COLLATE "C" AS team) t
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (sqlc.arg(q)::text = '' OR strpos(lower(t.team), lower(sqlc.arg(q)::text COLLATE "C")) > 0)
  AND (sqlc.arg(after_value)::text = '' OR t.team > (sqlc.arg(after_value)::text COLLATE "C"))
GROUP BY t.team
ORDER BY t.team
LIMIT sqlc.arg(lim);

-- name: RuleFolderOptions :many
-- audience: shared
SELECT f.uid::text AS value, f.title::text AS title, (array_agg(r.id ORDER BY r.id))[1:3]::uuid[] AS ref_ids,
       (array_agg(r.uid ORDER BY r.id))[1:3]::text[] AS ref_uids,
       (array_agg(coalesce(v.spec->>'ownerTeam', '') ORDER BY r.id))[1:3]::text[] AS ref_teams
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
LEFT JOIN folders fr ON fr.org_id = r.org_id AND fr.id = r.folder_id AND fr.owner_id IS NULL
JOIN folders f ON f.org_id = r.org_id AND f.id = coalesce(fr.id,
  (SELECT rt.id FROM folders rt WHERE rt.org_id = r.org_id AND rt.uid = 'root'))
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (sqlc.arg(q)::text = '' OR strpos(lower(f.title COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
       OR strpos(lower(f.uid COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0)
  AND (sqlc.arg(after_value)::text = ''
       OR (f.title COLLATE "C", f.uid COLLATE "C") > (sqlc.arg(after_sort)::text COLLATE "C", sqlc.arg(after_value)::text COLLATE "C"))
GROUP BY f.uid, f.title
ORDER BY f.title COLLATE "C", f.uid COLLATE "C"
LIMIT sqlc.arg(lim);

-- name: RuleBoardOptions :many
-- audience: shared
SELECT l.board_uid::text AS value, b.title::text AS title, coalesce(fb.title, '')::text AS folder_title,
       (array_agg(r.id ORDER BY r.id))[1:3]::uuid[] AS ref_ids,
       (array_agg(r.uid ORDER BY r.id))[1:3]::text[] AS ref_uids,
       (array_agg(coalesce(v.spec->>'ownerTeam', '') ORDER BY r.id))[1:3]::text[] AS ref_teams
FROM alert_rule_links l JOIN alert_rules r ON r.org_id = l.org_id AND r.id = l.rule_id
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
JOIN boards b ON b.org_id = l.org_id AND b.uid = l.board_uid AND b.deleted_at IS NULL AND NOT l.board_gone
JOIN folders fb ON fb.org_id = b.org_id AND fb.id = b.folder_id AND fb.owner_id IS NULL
WHERE l.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (sqlc.arg(q)::text = '' OR strpos(lower(b.title COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
       OR strpos(lower(l.board_uid COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0)
  AND (sqlc.arg(after_value)::text = ''
       OR (b.title COLLATE "C", l.board_uid COLLATE "C") > (sqlc.arg(after_sort)::text COLLATE "C", sqlc.arg(after_value)::text COLLATE "C"))
GROUP BY l.board_uid, b.title, fb.title
ORDER BY b.title COLLATE "C", l.board_uid COLLATE "C"
LIMIT sqlc.arg(lim);

-- name: OptionContributors :many
-- audience: shared
-- The readable live rules carrying an option value (field: team, folder or board; a board live),
-- by id after after_id, at most lim: the service re-checks them when an option's first three refs
-- all fail (#529).
SELECT r.id, r.uid, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL AND r.id > sqlc.arg(after_id)::uuid
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND CASE sqlc.arg(field)::text
        WHEN 'team' THEN coalesce(v.spec->>'ownerTeam', '') = sqlc.arg(value)::text
        WHEN 'folder' THEN coalesce((SELECT f.uid FROM folders f WHERE f.org_id = r.org_id AND f.id = r.folder_id
               AND f.owner_id IS NULL), 'root') = sqlc.arg(value)::text
        WHEN 'board' THEN EXISTS (SELECT 1 FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id AND l.board_uid = sqlc.arg(value)::text AND NOT l.board_gone)
                     AND EXISTS (SELECT 1 FROM boards b WHERE b.org_id = r.org_id AND b.uid = sqlc.arg(value)::text AND b.deleted_at IS NULL
                                  AND EXISTS (SELECT 1 FROM folders f WHERE f.org_id = b.org_id AND f.id = b.folder_id AND f.owner_id IS NULL))
        ELSE false END
ORDER BY r.id
LIMIT sqlc.arg(lim);

-- name: ListRuleVersions :many
-- Newest first, older than before (0: from the head).
SELECT version, created_at, author_kind, author_id, author_name, source FROM alert_rule_versions
WHERE org_id = $1 AND rule_id = $2 AND (sqlc.arg(before)::bigint = 0 OR version < sqlc.arg(before)::bigint)
ORDER BY version DESC LIMIT sqlc.arg(lim);

-- name: GetRuleVersion :one
SELECT version, created_at, author_kind, author_id, author_name, source, schema_version, spec FROM alert_rule_versions
WHERE org_id = $1 AND rule_id = $2 AND version = $3;

-- name: TenantBindingExists :one
SELECT EXISTS (SELECT 1 FROM tenant_bindings WHERE org_id = $1 AND slug = $2);

-- name: NotifyRules :exec
-- ADR-0073: the alerting leader reloads the rule; delivered at commit only.
SELECT pg_notify('dash_alerting_rules', sqlc.arg(org_id)::uuid::text || ':' || sqlc.arg(rule_id)::uuid::text);

-- name: ClaimRuleIdempotencyKey :one
-- #629: claims an Idempotency-Key for the rule about to be created. A live row of the key (under
-- 24 hours old) is kept and nothing is returned; an expired one is replaced (its answer cleared).
-- A concurrent create with the same key waits here for the other's COMMIT or ROLLBACK.
INSERT INTO alert_rule_idempotency (org_id, idem_key, request_hash, rule_id, created_at)
VALUES ($1, $2, $3, $4, now())
ON CONFLICT (org_id, idem_key) DO UPDATE
  SET request_hash = EXCLUDED.request_hash, rule_id = EXCLUDED.rule_id, created_at = EXCLUDED.created_at,
      rule_uid = NULL, etag = NULL, response = NULL
  WHERE alert_rule_idempotency.created_at <= now() - interval '24 hours'
RETURNING rule_id;

-- name: SetRuleIdempotencyResponse :exec
-- #629: the create's 201 answer, written in the create's transaction after the rule.
UPDATE alert_rule_idempotency SET rule_uid = $3, etag = $4, response = $5 WHERE org_id = $1 AND idem_key = $2;

-- name: GetRuleIdempotencyKey :one
-- #629: the live row of a key with the answer of the create that claimed it.
SELECT request_hash, rule_uid, etag, response FROM alert_rule_idempotency
WHERE org_id = $1 AND idem_key = $2 AND created_at > now() - interval '24 hours';

-- name: PruneRuleIdempotencyKeys :execrows
-- #629: deletes up to 100 of the organisation's expired keys, oldest first.
DELETE FROM alert_rule_idempotency d WHERE d.org_id = @org_id AND d.idem_key IN (
  SELECT e.idem_key FROM alert_rule_idempotency e
  WHERE e.org_id = @org_id AND e.created_at <= now() - interval '24 hours'
  ORDER BY e.created_at LIMIT 100);


-- name: LockIdempotencyKey :exec
-- #527: serialises, until COMMIT or ROLLBACK, every keyed create and batch of one organisation's
-- key, whichever table holds it: both take this lock before they read either table, so the
-- cross-table check cannot race.
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(org_id)::uuid::text || ':' || sqlc.arg(idem_key)::text, 0));

-- name: RuleIdempotencyKeyLive :one
-- #527: whether a single create holds the key live (answered or not).
SELECT EXISTS (SELECT 1 FROM alert_rule_idempotency
  WHERE org_id = $1 AND idem_key = $2 AND created_at > now() - interval '24 hours');

-- name: BatchIdempotencyKeyLive :one
-- #527: whether a batch holds the key live (answered or not).
SELECT EXISTS (SELECT 1 FROM alert_rule_batch_idempotency
  WHERE org_id = $1 AND idem_key = $2 AND created_at > now() - interval '24 hours');

-- name: ClaimBatchIdempotencyKey :one
-- #527: claims an Idempotency-Key for the batch about to be created, as ClaimRuleIdempotencyKey
-- does for a create: a live row is kept and nothing is returned; an expired one is replaced (its
-- answer cleared).
INSERT INTO alert_rule_batch_idempotency (org_id, idem_key, request_hash, created_at)
VALUES ($1, $2, $3, now())
ON CONFLICT (org_id, idem_key) DO UPDATE
  SET request_hash = EXCLUDED.request_hash, created_at = EXCLUDED.created_at, rule_uids = NULL, response = NULL
  WHERE alert_rule_batch_idempotency.created_at <= now() - interval '24 hours'
RETURNING idem_key;

-- name: SetBatchIdempotencyResponse :exec
-- #527: the batch's 201 answer and its rules, written in the batch's transaction after the rules.
UPDATE alert_rule_batch_idempotency SET rule_uids = $3, response = $4 WHERE org_id = $1 AND idem_key = $2;

-- name: GetBatchIdempotencyKey :one
-- #527: the live row of a batch key with its answer.
SELECT request_hash, rule_uids, response FROM alert_rule_batch_idempotency
WHERE org_id = $1 AND idem_key = $2 AND created_at > now() - interval '24 hours';

-- name: PruneBatchIdempotencyKeys :execrows
-- #527: deletes up to 100 of the organisation's expired batch keys, oldest first.
DELETE FROM alert_rule_batch_idempotency d WHERE d.org_id = @org_id AND d.idem_key IN (
  SELECT e.idem_key FROM alert_rule_batch_idempotency e
  WHERE e.org_id = @org_id AND e.created_at <= now() - interval '24 hours'
  ORDER BY e.created_at LIMIT 100);

-- OpenOutside: of each of the rules that has any, the alerts that ended unseen (T16-003) and whose group's message was delivered to an integration
-- which keeps an incident or a ticket open until they are seen fine: how many, of what kinds, and since when the first has no data. since is null when
-- that isn't known of one of them, as after a pause. A rule's alerts are found by their key, which begins with its id. The members of a group's latest
-- message are unpacked once (told), however many of the alerts are in it. The deliveries are read once for all groups (sent), since no index
-- finds those of one group. kinds are those that the group's messages reached since the first of its
-- alerts began (the hour allows for the skew of the clocks, as in ToldAlerts), and that the contact point still has: one added later was never told.
-- name: OpenOutside :many
WITH groups AS MATERIALIZED (SELECT a.group_hash, min(a.starts_at) AS since FROM unnest(sqlc.arg(rule_ids)::uuid[]) AS r(id)
    JOIN notify_alerts a ON a.org_id = sqlc.arg(org_id) AND a.alert_key >= uuid_send(r.id) AND a.alert_key < uuid_send(r.id) || '\xffffffffffffffffff'::bytea
      AND a.unseen = 'open' GROUP BY a.group_hash),
  heads AS MATERIALIZED (SELECT l.id, g.group_hash, g.since, s.firing || s.carried AS members, l.receiver, sha256(convert_to(s.group_key, 'UTF8')) AS group_key, p.integrations
    FROM groups g JOIN nflog_lineages l ON l.org_id = sqlc.arg(org_id) AND l.group_hash = g.group_hash AND l.closed_at IS NULL
    JOIN nflog s ON s.org_id = l.org_id AND s.lineage_id = l.id AND s.seq = l.last_seq
    JOIN contact_points p ON p.org_id = l.org_id AND p.id = l.receiver),
  sent AS MATERIALIZED (SELECT d.contact_point_id, d.group_key, d.integration_kind AS kind, max(d.at) AS at FROM notification_deliveries d
    WHERE d.org_id = sqlc.arg(org_id) AND d.contact_point_id = ANY(ARRAY(SELECT DISTINCT h.receiver FROM heads h))
      AND d.at >= (SELECT min(h.since) FROM heads h) - interval '1 hour'
      AND d.status = 'delivered' AND d.integration_kind IN ('pagerduty', 'incidentio', 'jira') GROUP BY d.contact_point_id, d.group_key, d.integration_kind),
  reached AS MATERIALIZED (SELECT h.id, array_agg(x.kind) AS kinds
    FROM heads h JOIN sent x ON x.contact_point_id = h.receiver AND x.group_key = h.group_key AND x.at >= h.since - interval '1 hour'
    WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(h.integrations) e WHERE e->>'kind' = x.kind AND e->'disabled' IS DISTINCT FROM 'true'::jsonb) GROUP BY h.id),
  lineages AS MATERIALIZED (SELECT h.group_hash, h.members, r.kinds FROM heads h JOIN reached r ON r.id = h.id),
  told AS MATERIALIZED (SELECT DISTINCT l.group_hash, l.kinds, decode(m->>'k', 'hex') AS alert_key FROM lineages l, jsonb_array_elements(l.members) m),
  alerts AS MATERIALIZED (SELECT a.rule_id, a.alert_key, t.kinds, i.since FROM told t
    JOIN notify_alerts a ON a.org_id = sqlc.arg(org_id) AND a.group_hash = t.group_hash AND a.alert_key = t.alert_key
      AND a.unseen = 'open' AND a.rule_id = ANY(sqlc.arg(rule_ids)::uuid[])
    LEFT JOIN LATERAL (SELECT to_timestamp(nullif(x.eval_state->>'noDataSince', '0')::bigint / 1000.0) AS since FROM alert_instances x
      WHERE x.org_id = a.org_id AND x.rule_id = a.rule_id AND x.labels_hash = substr(a.alert_key, 17)) i ON i.since < a.ends_at)
SELECT a.rule_id, count(DISTINCT a.alert_key)::bigint AS n, array_agg(DISTINCT k.kind ORDER BY k.kind)::text[] AS kinds,
       (CASE WHEN bool_and(a.since IS NOT NULL) THEN min(a.since) END)::timestamptz AS since
FROM alerts a CROSS JOIN LATERAL unnest(a.kinds) AS k(kind) GROUP BY a.rule_id;
