-- The pipeline-health watchdog (#577 part A, T11 §4.6, ADR-0078). Every statement but
-- MarkLeaderVacancy runs in an organisation-bound transaction (RLS) and names org_id explicitly
-- (T11-002). The watchdog's lock order is: the organisation's pipeline_notify_state row, the
-- lanes' pending jobs (SKIP LOCKED), the lanes, then the fallback contact point FOR SHARE; a
-- worker finishing a job takes the job row, then (through the outcome trigger) its lane.

-- MarkLeaderVacancy stamps the alerting/leader lease's vacancy once per vacancy, idempotent
-- across replicas: a natural expiry at expires_at, a lease never held (or released by an older
-- binary, which leaves expires_at -infinity and no stamp) at this first observation. A stamp
-- older than acquired_at belongs to an earlier vacancy and is replaced.
-- name: MarkLeaderVacancy :execrows
UPDATE job_leases SET vacant_since = CASE WHEN expires_at > '-infinity' THEN expires_at ELSE now() END
 WHERE job_key = 'alerting/leader' AND expires_at <= now()
   AND (vacant_since IS NULL OR vacant_since < acquired_at);

-- PipelineLeader is the lease and its gap in ms: 0 while live; otherwise now − the vacancy, where
-- a missing or stale stamp reads as the stamp MarkLeaderVacancy would write (always finite).
-- name: PipelineLeader :one
SELECT fencing, (expires_at > now())::bool AS live,
  (CASE WHEN expires_at > now() THEN 0
        ELSE greatest(0, extract(epoch FROM now() - CASE WHEN vacant_since IS NOT NULL AND vacant_since >= acquired_at THEN vacant_since
                                                         WHEN expires_at > '-infinity' THEN expires_at ELSE now() END) * 1000) END)::bigint AS gap_ms
FROM job_leases WHERE job_key = 'alerting/leader';

-- name: EnsurePipelineOrg :exec
INSERT INTO pipeline_notify_state (org_id) VALUES ($1) ON CONFLICT DO NOTHING;

-- LockPipelineOrg locks the organisation's watchdog row, skipping it when another replica holds
-- it (no row).
-- name: LockPipelineOrg :one
SELECT checked_at, coalesce(fallback_uid, '')::text AS fallback_uid, coalesce(blocked, '')::text AS blocked, now()::timestamptz AS pg_now
FROM pipeline_notify_state WHERE org_id = $1 FOR UPDATE SKIP LOCKED;

-- name: FinishPipelineOrg :exec
UPDATE pipeline_notify_state SET checked_at = now(), fallback_uid = sqlc.narg(fallback_uid), blocked = sqlc.narg(blocked)
WHERE org_id = sqlc.arg(org_id);

-- PipelineRules are the live rules: the head's interval, the last completed tick, the first
-- version's creation and the newest resume.
-- name: PipelineRules :many
SELECT r.id, r.uid, r.paused, coalesce(v.spec->>'interval', '')::text AS interval, r.last_eval_at,
  (SELECT v1.created_at FROM alert_rule_versions v1 WHERE v1.org_id = r.org_id AND v1.rule_id = r.id AND v1.version = 1)::timestamptz AS created_at,
  (SELECT max(s.resumed_at) FROM rule_pause_spans s WHERE s.org_id = r.org_id AND s.rule_id = r.id)::timestamptz AS resumed_at
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = $1 AND r.deleted_at IS NULL;

-- name: PipelineOutboxOldest :one
SELECT min(coalesce(visible_at, created_at))::timestamptz AS oldest FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL;

-- name: PipelineFlush :many
SELECT flush_stamp_capable, flush_progress_token, flush_progress_at FROM dispatch_state WHERE org_id = $1;

-- name: PipelineContactPoints :many
SELECT id, uid, name, integrations::text AS integrations, is_fallback FROM contact_points WHERE org_id = $1 AND deleted_at IS NULL;

-- name: PipelineHealth :many
SELECT contact_point_id, integration_uid, consecutive_failures FROM pipeline_integration_health WHERE org_id = $1;

-- PipelineOutcomes are the outcomes strictly inside the last 15 minutes.
-- name: PipelineOutcomes :many
SELECT contact_point_id, integration_uid, at, outcome FROM pipeline_integration_outcomes
WHERE org_id = $1 AND at > now() - interval '15 minutes';

-- name: PrunePipelineOutcomes :exec
DELETE FROM pipeline_integration_outcomes WHERE org_id = sqlc.arg(org_id) AND at < now() - make_interval(secs => sqlc.arg(keep_s)::bigint);

-- PrunePipelineHealth deletes the runs of deleted contact points' integrations.
-- name: PrunePipelineHealth :exec
DELETE FROM pipeline_integration_health h WHERE h.org_id = $1
  AND NOT EXISTS (SELECT 1 FROM contact_points c WHERE c.org_id = h.org_id AND c.id = h.contact_point_id AND c.deleted_at IS NULL);

-- name: PipelineAlerts :many
SELECT kind, subject, state, since, clear_since, resolved_at, detail::text AS detail FROM pipeline_alerts WHERE org_id = $1;

-- name: UpsertPipelineAlert :exec
INSERT INTO pipeline_alerts (org_id, kind, subject, state, since, clear_since, resolved_at, detail)
VALUES (sqlc.arg(org_id), sqlc.arg(kind), sqlc.arg(subject), sqlc.arg(state), sqlc.arg(since), sqlc.narg(clear_since), sqlc.narg(resolved_at),
  sqlc.arg(detail)::jsonb)
ON CONFLICT (org_id, kind, subject) DO UPDATE SET state = EXCLUDED.state, since = EXCLUDED.since, clear_since = EXCLUDED.clear_since,
  resolved_at = EXCLUDED.resolved_at, detail = EXCLUDED.detail;

-- name: DeletePipelineAlert :exec
DELETE FROM pipeline_alerts WHERE org_id = $1 AND kind = $2 AND subject = $3;

-- LockLaneJobs locks the lanes' pending jobs first (a worker locks a job before its lane), skipping
-- a job a worker is finishing now.
-- name: LockLaneJobs :many
SELECT j.id FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.status = 'pending'
  AND j.id IN (SELECT l.job_id FROM pipeline_lanes l WHERE l.org_id = sqlc.arg(org_id) AND l.job_id IS NOT NULL)
ORDER BY j.id FOR UPDATE OF j SKIP LOCKED;

-- ExpireOverdueJob ends an overdue, unclaimed job as the worker would (#577 review r5 #6): expired,
-- "not sent within delivery lifetime", with the worker's attempt-0 decision row. A live claim is
-- left to its worker. The outcome trigger copies the expiry to the lane.
-- name: ExpireOverdueJob :execrows
WITH x AS (UPDATE delivery_jobs d SET status = 'expired', done_at = now(), last_error = sqlc.arg(reason)::text, claim_expires_at = NULL,
    unknown_pending = false
  WHERE d.org_id = sqlc.arg(org_id) AND d.id = sqlc.arg(job_id) AND d.status = 'pending' AND d.expires_at < now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
  RETURNING d.id AS jid, d.contact_point_id, d.integration_idx, d.integration_kind, d.claim_token, d.payload)
INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id, integration_idx,
  integration_kind, attempt, status, reason, job_id, fencing)
SELECT sqlc.arg(org_id), 13, now(), sqlc.arg(row_id), sha256(convert_to(coalesce(x.payload->>'groupKey', ''), 'UTF8')),
  coalesce(x.payload->>'routeId', ''), ARRAY(SELECT jsonb_array_elements_text(coalesce(x.payload->'routePath', '[]'::jsonb))),
  x.contact_point_id, x.integration_idx, x.integration_kind, 0, 'expired', sqlc.arg(reason)::text, x.jid, x.claim_token
FROM x;

-- name: PipelineLanes :many
SELECT fallback_uid, integration_uid, retired, lineage_id, seq, first_key, job_id, coalesce(job_members::text, '')::text AS job_members,
  coalesce(job_outcome, '')::text AS job_outcome, job_done_at, last_sent_at
FROM pipeline_lanes WHERE org_id = $1 ORDER BY fallback_uid, integration_uid FOR UPDATE;

-- name: UpsertLane :exec
INSERT INTO pipeline_lanes (org_id, fallback_uid, integration_uid, retired, lineage_id, seq, first_key, job_id, job_members, job_outcome,
  job_done_at, last_sent_at)
VALUES (sqlc.arg(org_id), sqlc.arg(fallback_uid), sqlc.arg(integration_uid), sqlc.arg(retired), sqlc.narg(lineage_id), sqlc.arg(seq),
  sqlc.narg(first_key), sqlc.narg(job_id), sqlc.narg(job_members)::jsonb, sqlc.narg(job_outcome), sqlc.narg(job_done_at), sqlc.narg(last_sent_at))
ON CONFLICT (org_id, fallback_uid, integration_uid) DO UPDATE SET retired = EXCLUDED.retired, lineage_id = EXCLUDED.lineage_id,
  seq = EXCLUDED.seq, first_key = EXCLUDED.first_key, job_id = EXCLUDED.job_id, job_members = EXCLUDED.job_members,
  job_outcome = EXCLUDED.job_outcome, job_done_at = EXCLUDED.job_done_at, last_sent_at = EXCLUDED.last_sent_at;

-- name: DeleteLane :exec
DELETE FROM pipeline_lanes WHERE org_id = $1 AND fallback_uid = $2 AND integration_uid = $3;

-- name: DeleteLaneSent :exec
DELETE FROM pipeline_member_sent WHERE org_id = $1 AND fallback_uid = $2 AND integration_uid = $3;

-- name: PipelineSent :many
SELECT fallback_uid, integration_uid, kind, subject, sent_state, delivered_at FROM pipeline_member_sent WHERE org_id = $1;

-- name: UpsertSent :exec
INSERT INTO pipeline_member_sent (org_id, fallback_uid, integration_uid, kind, subject, sent_state, delivered_at)
VALUES (sqlc.arg(org_id), sqlc.arg(fallback_uid), sqlc.arg(integration_uid), sqlc.arg(kind), sqlc.arg(subject), sqlc.arg(sent_state),
  sqlc.arg(delivered_at))
ON CONFLICT (org_id, fallback_uid, integration_uid, kind, subject) DO UPDATE SET sent_state = EXCLUDED.sent_state,
  delivered_at = EXCLUDED.delivered_at;

-- PruneResolvedSent forgets the resolutions a receiver holds of alerts that are gone.
-- name: PruneResolvedSent :exec
DELETE FROM pipeline_member_sent s WHERE s.org_id = $1 AND s.sent_state = 'resolved'
  AND NOT EXISTS (SELECT 1 FROM pipeline_alerts a WHERE a.org_id = s.org_id AND a.kind = s.kind AND a.subject = s.subject);

-- FallbackForShare re-reads the fallback contact point FOR SHARE at enqueue: a save of it (an
-- UPDATE) waits for this transaction, and one that committed first is seen.
-- name: FallbackForShare :one
SELECT is_fallback, (deleted_at IS NOT NULL)::bool AS deleted, integrations::text AS integrations, delivery::text AS delivery
FROM contact_points WHERE org_id = $1 AND id = $2 FOR SHARE;

-- The status route's pipeline member (T16-039), in its READ ONLY snapshot.
-- name: StatusPipelineState :many
SELECT checked_at, coalesce(fallback_uid, '')::text AS fallback_uid, coalesce(blocked, '')::text AS blocked
FROM pipeline_notify_state WHERE org_id = $1;

-- name: StatusPipelineFallback :many
SELECT uid, integrations::text AS integrations FROM contact_points WHERE org_id = $1 AND is_fallback AND deleted_at IS NULL
ORDER BY uid LIMIT 1;

-- StatusPipelineAlerts lists the firing alerts, then those resolved in the last 24 hours, newest
-- first, at most max_rows.
-- name: StatusPipelineAlerts :many
SELECT kind, subject, state, since, resolved_at, detail::text AS detail FROM pipeline_alerts
WHERE org_id = sqlc.arg(org_id) AND (state = 'firing' OR resolved_at > now() - interval '24 hours')
ORDER BY (state = 'firing') DESC, since DESC, kind, subject LIMIT sqlc.arg(max_rows);

-- name: StatusPipelineSent :many
SELECT integration_uid, kind, subject, sent_state FROM pipeline_member_sent WHERE org_id = $1 AND fallback_uid = $2;

-- The dispatcher's stamps (#577), fenced. StampFlushTerm is the term's first write per
-- organisation: the capability and the term's token; StampFlushProgress ends a completed flush.
-- name: StampFlushTerm :exec
UPDATE dispatch_state SET flush_stamp_capable = true, flush_progress_token = sqlc.arg(token), flush_progress_at = now()
WHERE org_id = sqlc.arg(org_id);

-- name: StampFlushProgress :exec
UPDATE dispatch_state SET flush_progress_at = now(), flush_progress_token = sqlc.arg(token) WHERE org_id = sqlc.arg(org_id);
