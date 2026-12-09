-- Alert rules, their versions and link rows (#524 Part A, T11 §4.6). Every query names
-- org_id = $1 explicitly (T11-002) in addition to the row-level security policies.

-- name: InsertRule :one
-- The head at version 1, ETag 1; nothing is written when the uid is taken in the organisation.
INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 1, $8) ON CONFLICT (org_id, uid) DO NOTHING RETURNING id;

-- name: InsertRuleVersion :exec
-- author_name is the author's display name then (#530 §3.7); '' (the local principal, the
-- server) is NULL.
INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, author_id, author_name, source)
VALUES ($1, $2, $3, $4, $5, $6, $7, sqlc.narg(author_id), nullif(sqlc.arg(author_name)::text, ''), 'ui');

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
SELECT r.id, r.uid, r.title, r.kind, r.head_version, r.etag, r.paused, v.spec, v.schema_version, v.content_hash, v.created_at,
       v.author_kind, v.author_id, v.author_name,
       (SELECT count(*) FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id)::bigint AS links
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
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
-- #616: a deleted rule's unsettled spans end at its deletion (in the delete's transaction, so
-- deleted_at = now()): deadlines before it stay held, later ones are closeDeleted's.
UPDATE rule_pause_spans SET resumed_at = coalesce(resumed_at, now()), settled_at = now()
WHERE org_id = $1 AND rule_id = $2 AND settled_at IS NULL;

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

-- name: SoftDeleteRule :exec
UPDATE alert_rules SET deleted_at = now(), etag = etag + 1 WHERE org_id = $1 AND id = $2;

-- name: DeleteRuleLinks :exec
DELETE FROM alert_rule_links WHERE org_id = $1 AND rule_id = $2;

-- name: InsertRuleLink :exec
-- link_state takes its default, 'unverified'; the state columns are #579's.
INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash)
VALUES ($1, $2, $3, $4, sqlc.arg(refs)::text[], $5, $6, $7, $8);

-- name: ListRuleLinks :many
-- The rule's stored link rows, with the title of a live board of the organisation that has the uid.
SELECT l.board_uid, l.panel_id, l.link_state, l.drift, l.unlinked_reason, b.title AS board_title
FROM alert_rule_links l LEFT JOIN boards b ON b.org_id = l.org_id AND b.uid = l.board_uid AND b.deleted_at IS NULL
WHERE l.org_id = $1 AND l.rule_id = $2 ORDER BY l.board_uid, l.panel_id;

-- name: ListRules :many
-- Live rules matching q (a substring, folded ASCII-only, of the title, a query text, a label key
-- or a label value; strpos: % and _ are literal), board (a link row with the uid), link (linked:
-- at least one stored row; standalone: none) and states (the rule state, #576 §4.6; empty keeps
-- every rule); "" is absent. Each row carries its non-normal instance counts and its state:
-- paused, else the worst instance state firing > error > nodata > pending > resolved, else
-- normal. Keyset: newest head first, then uid ascending, strictly after the cursor. Only the
-- rules the caller may read are listed (T11-024, #530): read_all, or a (read_ids[i],
-- read_teams[i]) pair matching the rule's id and its head's owner team in this snapshot.
SELECT r.id, r.uid, r.title, r.kind, coalesce(v.spec->>'severity', '')::text AS severity, r.head_version, r.paused, v.created_at,
       v.author_kind, v.author_id, v.author_name, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team,
       (SELECT count(*) FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id)::bigint AS links,
       st.state::text AS state, c.pending, c.firing, c.resolved, c.nodata, c.error, c.paused AS paused_instances,
       r.last_eval_at, coalesce(r.last_eval_status, '')::text AS last_eval_status
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE i.state = 'pending')::bigint AS pending, count(*) FILTER (WHERE i.state = 'firing')::bigint AS firing,
         count(*) FILTER (WHERE i.state = 'resolved')::bigint AS resolved, count(*) FILTER (WHERE i.state = 'nodata')::bigint AS nodata,
         count(*) FILTER (WHERE i.state = 'error')::bigint AS error, count(*) FILTER (WHERE i.state = 'paused')::bigint AS paused
  FROM alert_instances i WHERE i.org_id = r.org_id AND i.rule_id = r.id AND i.state <> 'normal') c
CROSS JOIN LATERAL (
  SELECT CASE WHEN r.paused THEN 'paused' WHEN c.firing > 0 THEN 'firing' WHEN c.error > 0 THEN 'error' WHEN c.nodata > 0 THEN 'nodata'
              WHEN c.pending > 0 THEN 'pending' WHEN c.resolved > 0 THEN 'resolved' ELSE 'normal' END AS state) st
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (cardinality(sqlc.arg(states)::text[]) = 0 OR st.state = ANY(sqlc.arg(states)::text[]))
  AND (sqlc.arg(q)::text = ''
       OR strpos(lower(r.title COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v.spec->'queries') qq
                  WHERE strpos(lower((qq->>'text') COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0)
       OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(v.spec->'labels', '{}'::jsonb)) lb
                  WHERE strpos(lower(lb.key COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0
                     OR strpos(lower(lb.value COLLATE "C"), lower(sqlc.arg(q)::text COLLATE "C")) > 0))
  AND (sqlc.arg(board)::text = '' OR EXISTS (SELECT 1 FROM alert_rule_links l
                                             WHERE l.org_id = r.org_id AND l.rule_id = r.id AND l.board_uid = sqlc.arg(board)::text))
  AND (sqlc.arg(link)::text = ''
       OR (sqlc.arg(link)::text = 'linked') = EXISTS (SELECT 1 FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id))
  AND (sqlc.narg(after_at)::timestamptz IS NULL OR v.created_at < sqlc.narg(after_at)::timestamptz
       OR (v.created_at = sqlc.narg(after_at)::timestamptz AND r.uid > sqlc.arg(after_uid)::text))
ORDER BY v.created_at DESC, r.uid
LIMIT sqlc.arg(lim);

-- name: RuleFacets :one
-- The link facets over the readable rules matching q and board, ignoring link and the cursor.
SELECT count(*) FILTER (WHERE x.linked)::bigint AS linked, count(*) FILTER (WHERE NOT x.linked)::bigint AS standalone
FROM (SELECT EXISTS (SELECT 1 FROM alert_rule_links l WHERE l.org_id = r.org_id AND l.rule_id = r.id) AS linked
      FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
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
        AND (sqlc.arg(board)::text = '' OR EXISTS (SELECT 1 FROM alert_rule_links l
                                                   WHERE l.org_id = r.org_id AND l.rule_id = r.id AND l.board_uid = sqlc.arg(board)::text))) x;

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