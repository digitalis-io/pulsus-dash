-- The contact-point API (#600, T11 §4.6). Every statement runs in an organisation-bound
-- transaction (RLS) and names org_id explicitly (T11-002). Deleted contact points are kept with
-- deleted_at set; one gives its uid up when a new one asks for it (FreeContactPointUID).

-- ListContactPoints projects each integration to (uid, kind, disabled) in its order: the settings
-- never leave Postgres on a list (#600 review r2).
-- name: ListContactPoints :many
SELECT c.uid, c.name, c.is_default, c.is_fallback, c.is_heartbeat, c.version, c.updated_at, c.managed_by,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('uid', e->'uid', 'kind', e->'kind', 'disabled', e->'disabled') ORDER BY x.n)
    FROM jsonb_array_elements(c.integrations) WITH ORDINALITY AS x(e, n)), '[]'::jsonb)::text AS integrations
FROM contact_points c WHERE c.org_id = $1 AND c.deleted_at IS NULL
ORDER BY lower(c.name), c.uid LIMIT 1001;

-- name: LockContactPoint :one
SELECT id, uid, name, integrations::text AS integrations, delivery::text AS delivery, is_default, is_fallback, is_heartbeat, version,
  managed_by, created_at, updated_at, COALESCE(templates::text, '')::text AS templates
FROM contact_points WHERE org_id = $1 AND uid = $2 AND deleted_at IS NULL FOR UPDATE;

-- name: ContactPointByUID :one
SELECT id, uid, name, integrations::text AS integrations, delivery::text AS delivery, is_default, is_fallback, is_heartbeat, version,
  managed_by, created_at, updated_at, COALESCE(templates::text, '')::text AS templates
FROM contact_points WHERE org_id = $1 AND uid = $2 AND deleted_at IS NULL;

-- CreateContactPoint inserts at the given version (1, or the next of a deleted one with the uid) with no integrations (they are set once the secrets
-- are sealed, so no plaintext is ever written). A taken uid inserts nothing; a second default
-- raises 23505 on contact_points_default, a second fallback on contact_points_fallback (#577), a
-- second heartbeat point on contact_points_heartbeat (#645); both flags 23514.
-- name: CreateContactPoint :execrows
INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, is_default, is_fallback, is_heartbeat, version, managed_by,
  created_at, updated_at, templates, fallback_generation, receiver_revision)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(uid), sqlc.arg(name), '[]'::jsonb, sqlc.arg(delivery)::jsonb,
  sqlc.arg(is_default), sqlc.arg(is_fallback), sqlc.arg(is_heartbeat), sqlc.arg(version)::bigint, sqlc.narg(managed_by), now(), now(), sqlc.narg(templates)::jsonb,
  sqlc.arg(fallback_generation)::bigint, sqlc.arg(receiver_revision)::bigint)
ON CONFLICT (org_id, uid) DO NOTHING;

-- FreeContactPointUID takes the uid from a deleted contact point, which gets another: its secrets are gone, and
-- its jobs, digests and record of failures stay with its id. A provisioned one keeps its uid (#645). No row: the uid is in use.
-- name: FreeContactPointUID :one
UPDATE contact_points SET uid = sqlc.arg(new_uid) WHERE org_id = sqlc.arg(org_id) AND uid = sqlc.arg(uid) AND deleted_at IS NOT NULL AND managed_by IS NULL
RETURNING id, version, fallback_generation, receiver_revision;

-- ContactPointUIDTaken reports whether a create can't have the uid (#801).
-- name: ContactPointUIDTaken :one
SELECT EXISTS (SELECT 1 FROM contact_points WHERE org_id = sqlc.arg(org_id) AND uid = sqlc.arg(uid)
  AND (deleted_at IS NULL OR managed_by IS NOT NULL))::boolean AS taken;

-- name: SetContactPointIntegrations :exec
UPDATE contact_points SET integrations = sqlc.arg(integrations)::jsonb
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND deleted_at IS NULL;

-- UpdateContactPoint: updated_at is the time of the write, when the save has the row, not now(), its start: a job
-- queued in between is older than the change (#789, ToldSince).
-- name: UpdateContactPoint :exec
UPDATE contact_points SET name = sqlc.arg(name), integrations = sqlc.arg(integrations)::jsonb,
  delivery = sqlc.arg(delivery)::jsonb, is_default = sqlc.arg(is_default), is_fallback = sqlc.arg(is_fallback),
  is_heartbeat = sqlc.arg(is_heartbeat), templates = sqlc.narg(templates)::jsonb, version = version + 1, updated_at = clock_timestamp()
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND deleted_at IS NULL;

-- LockContactPointFlags serialises the writers of the organisation's contact-point flags (#577:
-- the fallback): a transaction-scoped advisory lock on 'pulsus.cpflags:' ‖ org.
-- name: LockContactPointFlags :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.cpflags:' || sqlc.arg(org_id)::uuid::text, 0));

-- ContactPointRoleHolder is the live contact point that holds a role (#764): default, fallback or
-- heartbeat.
-- name: ContactPointRoleHolder :one
SELECT uid, name FROM contact_points WHERE org_id = sqlc.arg(org_id) AND deleted_at IS NULL
  AND CASE sqlc.arg(role)::text WHEN 'default' THEN is_default WHEN 'fallback' THEN is_fallback WHEN 'heartbeat' THEN is_heartbeat ELSE false END;

-- OtherFallback reports whether another live contact point than id is the fallback.
-- name: OtherFallback :one
SELECT EXISTS (SELECT 1 FROM contact_points WHERE org_id = sqlc.arg(org_id) AND is_fallback AND deleted_at IS NULL
  AND id <> sqlc.arg(id))::boolean AS taken;

-- OtherHeartbeat reports whether another live contact point than id is the heartbeat point (#645).
-- name: OtherHeartbeat :one
SELECT EXISTS (SELECT 1 FROM contact_points WHERE org_id = sqlc.arg(org_id) AND is_heartbeat AND deleted_at IS NULL
  AND id <> sqlc.arg(id))::boolean AS taken;

-- ContactPointByUIDAnyForUpdate reads the uid's row, live or deleted, FOR UPDATE (the deployment
-- heartbeat's provisioning, #645).
-- name: ContactPointByUIDAnyForUpdate :one
SELECT id, uid, name, integrations::text AS integrations, delivery::text AS delivery, is_default, is_fallback, is_heartbeat, version,
  managed_by, created_at, updated_at, deleted_at, COALESCE(templates::text, '')::text AS templates
FROM contact_points WHERE org_id = $1 AND uid = $2 FOR UPDATE;

-- RestoreContactPoint brings a deleted contact point back as the heartbeat point with its
-- integrations (#645): its uid and id are kept, and updated_at is as UpdateContactPoint's.
-- name: RestoreContactPoint :execrows
UPDATE contact_points SET deleted_at = NULL, is_heartbeat = true, integrations = sqlc.arg(integrations)::jsonb, version = version + 1,
  updated_at = clock_timestamp()
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND deleted_at IS NOT NULL;

-- name: SoftDeleteContactPoint :exec
UPDATE contact_points SET deleted_at = now(), is_default = false, version = version + 1, updated_at = now()
WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL;

-- PendingTestJob: a test job of the integration is pending while it is unexpired, or while one
-- of its sends is in flight (a send may still be running past expires_at). Expiry is judged at
-- this statement, after the caller's lock wait (statement_timestamp, not the transaction's now()).
-- name: PendingTestJob :one
SELECT EXISTS (SELECT 1 FROM delivery_jobs j
  WHERE j.org_id = sqlc.arg(org_id) AND j.contact_point_id = sqlc.arg(contact_point_id) AND j.integration_uid = sqlc.arg(integration_uid)
    AND j.kind = 'test' AND j.done_at IS NULL
    AND (j.expires_at > statement_timestamp() OR EXISTS (SELECT 1 FROM notification_deliveries d
      WHERE d.org_id = j.org_id AND d.job_id = j.id AND d.status = 'in_flight')))::boolean AS pending;

-- name: DeliveryTestJob :one
SELECT status, (done_at IS NOT NULL)::boolean AS done, last_error, coalesce(token_class, '')::text AS token_class,
  coalesce(token_reason, '')::text AS token_reason
FROM delivery_jobs WHERE org_id = $1 AND id = $2;

-- HideAuthJobs flags the pending jobs of the contact point's integrations as needing
-- webhook_auth_v1 (#602 §4): from then on a session without the capability cannot see them. The
-- save runs it after its FOR UPDATE on the contact point, so an enqueue that committed first is
-- flagged here and one still waiting in its insert trigger reads the saved settings.
-- name: HideAuthJobs :execrows
UPDATE delivery_jobs SET needs_webhook_auth = true
WHERE org_id = sqlc.arg(org_id) AND contact_point_id = sqlc.arg(contact_point_id) AND integration_uid = ANY(sqlc.arg(uids)::text[])
  AND done_at IS NULL AND NOT needs_webhook_auth;

-- DeliveryTestAttempt is the job's last send (attempt ≥ 1); decision rows (attempt 0) are not sends.
-- name: DeliveryTestAttempt :one
SELECT status, response_code, response_content_type, response_length, latency_ms, error_class, coalesce(reason, '')::text AS reason
FROM notification_deliveries WHERE org_id = $1 AND job_id = $2 AND attempt >= 1
ORDER BY attempt DESC LIMIT 1;

-- The delivery record (#765, T16-016). An hour counts while it began within the last 7 days; the
-- latest failure and the mark use the same bound. Each statement reads by a primary key's leading
-- columns.
-- name: ContactPointWeek :many
SELECT integration_uid, sum(sent)::bigint AS sent, sum(failed)::bigint AS failed FROM notification_hour_counts
WHERE org_id = $1 AND contact_point_id = $2 AND hour >= now() - interval '7 days' GROUP BY 1;

-- name: ContactPointLastFailures :many
SELECT integration_uid, last_failed, last_failed_at, last_failed_kind, last_failed_class, last_failed_status, last_failed_reason
FROM pipeline_integration_health WHERE org_id = $1 AND contact_point_id = $2
  AND date_trunc('hour', last_failed_at, 'UTC') >= now() - interval '7 days';

-- LastFailedIntegrations are the integrations of live contact points whose last message failed, with
-- the kind it had then: a uid can be given to another kind.
-- name: LastFailedIntegrations :many
SELECT c.uid, h.integration_uid, coalesce(h.last_failed_kind, '')::text AS kind FROM pipeline_integration_health h
JOIN contact_points c ON c.org_id = h.org_id AND c.id = h.contact_point_id AND c.deleted_at IS NULL
WHERE h.org_id = $1 AND h.last_failed AND date_trunc('hour', h.last_failed_at, 'UTC') >= now() - interval '7 days';

-- ContactPointCountsSince is when the counts began, NULL when they cover the whole 7 days.
-- name: ContactPointCountsSince :one
SELECT CASE WHEN counts_since > now() - interval '7 days' THEN counts_since END::timestamptz AS since
FROM contact_points WHERE org_id = $1 AND id = $2;

-- name: PruneHourCounts :execrows
DELETE FROM notification_hour_counts WHERE org_id = $1 AND hour < now() - interval '8 days';
