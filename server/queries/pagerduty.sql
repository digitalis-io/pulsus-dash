-- The PagerDuty incidents owed a resolve (#754, T16 §4.9). Every query names org_id = $1
-- explicitly (T11-002) in addition to the row-level security policies.

-- PagerDutyIncidentAtDest locks the row of one group's destination, if any.
-- name: PagerDutyIncidentAtDest :one
SELECT id, state, resolve_job FROM pagerduty_incidents
WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = $3 AND group_hash = $4 AND secret_id = $5
  AND secret_rotated_at = $6 AND region = $7
FOR UPDATE;

-- name: InsertPagerDutyIncident :exec
INSERT INTO pagerduty_incidents (org_id, id, contact_point_id, integration_uid, group_key, group_hash, dedup_key, secret_id, secret_table,
  secret_owner, secret_field, secret_rotated_at, region, state)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'open')
ON CONFLICT DO NOTHING;

-- AdoptPagerDutyIncident takes an orphaned row back to open: a trigger to the same destination
-- keeps its incident, and the resolve job that was owed is no longer.
-- name: AdoptPagerDutyIncident :exec
UPDATE pagerduty_incidents SET state = 'open', resolve_job = NULL, updated_at = now()
WHERE org_id = $1 AND id = $2 AND state = 'orphaned';

-- name: PagerDutyIncidentByID :one
SELECT id, contact_point_id, integration_uid, group_key, group_hash, dedup_key, secret_id, secret_table, secret_owner, secret_field,
  secret_rotated_at, region, state, resolve_job, retained
FROM pagerduty_incidents WHERE org_id = $1 AND id = $2;

-- ClaimPagerDutyResolve locks the row for its resolve job's send: only while the job is still the
-- one the row owes.
-- name: ClaimPagerDutyResolve :execrows
UPDATE pagerduty_incidents SET state = 'resolving', updated_at = now()
WHERE org_id = $1 AND id = $2 AND resolve_job = $3 AND state IN ('orphaned', 'resolving');

-- DeletePagerDutyIncident deletes the row: a delivered resolve to its destination (resolve_job
-- NULL: any state), or the end of its resolve job (only while the row still owes that job). It
-- returns the retained secret to delete.
-- name: DeletePagerDutyIncident :many
DELETE FROM pagerduty_incidents
WHERE org_id = $1 AND id = $2 AND (sqlc.narg(resolve_job)::uuid IS NULL OR resolve_job = sqlc.narg(resolve_job)::uuid)
RETURNING retained, secret_id;

-- name: OpenPagerDutyIncidentsOfGroup :many
SELECT id, contact_point_id, integration_uid, group_key, dedup_key FROM pagerduty_incidents
WHERE org_id = $1 AND contact_point_id = $2 AND group_hash = $3 AND state = 'open'
ORDER BY id FOR UPDATE;

-- name: OpenPagerDutyIncidentsOfIntegrations :many
SELECT id, contact_point_id, integration_uid, group_key, dedup_key FROM pagerduty_incidents
WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = ANY(sqlc.arg(uids)::text[]) AND state = 'open'
ORDER BY id FOR UPDATE;

-- name: OrphanPagerDutyIncident :exec
UPDATE pagerduty_incidents SET state = 'orphaned', resolve_job = $3, updated_at = now()
WHERE org_id = $1 AND id = $2;

-- PagerDutyIncidentsOfSecret locks the rows that send with a stored secret (any state).
-- name: PagerDutyIncidentsOfSecret :many
SELECT id, secret_id, secret_rotated_at FROM pagerduty_incidents
WHERE org_id = $1 AND secret_table = $2 AND secret_owner = $3 AND secret_field = $4
ORDER BY id FOR UPDATE;

-- name: RetainPagerDutySecret :exec
UPDATE pagerduty_incidents SET secret_id = $3, secret_table = $4, secret_owner = $5, secret_field = $6, secret_rotated_at = $7,
  retained = true, updated_at = now()
WHERE org_id = $1 AND id = $2;

-- EnqueueBoundResolve queues one resolve job with its stored body, due after delay_ms.
-- name: EnqueueBoundResolve :execrows
INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, due_at,
  max_attempts, timeout_ms, expires_at, fencing, payload, body, body_hash)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(idem_key), sqlc.arg(contact_point_id), sqlc.arg(integration_uid), sqlc.arg(integration_idx),
  'pagerduty', 'notification', now() + make_interval(secs => sqlc.arg(delay_ms)::bigint / 1000.0), sqlc.arg(max_attempts),
  sqlc.arg(timeout_ms), now() + make_interval(secs => (sqlc.arg(delay_ms)::bigint + sqlc.arg(lifetime_ms)::bigint) / 1000.0),
  sqlc.arg(fencing), sqlc.arg(payload)::text::jsonb, sqlc.arg(body), sqlc.arg(body_hash))
ON CONFLICT (org_id, idem_key) DO NOTHING;

-- BumpReceiverRevision retires the contact point's lineages at their next flush (#754): its
-- PagerDuty destination changed, so the group's next notification is a new incident's trigger
-- there. The default contact point's legacy groups follow the route revision.
-- name: BumpReceiverRevision :exec
UPDATE contact_points SET receiver_revision = receiver_revision + 1 WHERE org_id = $1 AND id = $2;

-- name: BumpRouteRevision :exec
INSERT INTO notify_route_state AS s (org_id, revision) VALUES ($1, 1)
ON CONFLICT (org_id) DO UPDATE SET revision = s.revision + 1;
