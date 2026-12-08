-- The heartbeat (#645, T11 §4.6, ADR-0079). Every statement but HeartbeatOrgIDs runs in an
-- organisation-bound transaction (RLS) and names org_id explicitly (T11-002); the leader's run in
-- fenced transactions.

-- name: HeartbeatOrgIDs :many
SELECT x::uuid AS id FROM public.heartbeat_org_ids() AS x;

-- InsertHeartbeatEvent writes the organisation's heartbeat event of one tick; a replay (its key
-- taken) inserts nothing and returns no row.
-- name: InsertHeartbeatEvent :one
INSERT INTO alert_events (org_id, kind, idem_key, fencing, body)
VALUES (sqlc.arg(org_id), 'heartbeat', sqlc.arg(idem_key), sqlc.arg(fencing)::bigint, sqlc.arg(body)::jsonb)
ON CONFLICT (org_id, idem_key) DO NOTHING
RETURNING id;

-- EnsureHeartbeatState creates the organisation's state row (nothing when it exists).
-- name: EnsureHeartbeatState :exec
INSERT INTO heartbeat_state (org_id, fencing) VALUES (sqlc.arg(org_id), sqlc.arg(fencing)::bigint) ON CONFLICT (org_id) DO NOTHING;

-- name: HeartbeatStateForUpdate :one
SELECT routed_tick_at, routed_event_id, sched_at, sched_tick_at, enqueued_at, jobs, stale_at, blocked, fencing
FROM heartbeat_state WHERE org_id = $1 FOR UPDATE;

-- name: SaveHeartbeatState :exec
UPDATE heartbeat_state SET routed_tick_at = sqlc.narg(routed_tick_at), routed_event_id = sqlc.narg(routed_event_id),
  sched_at = sqlc.narg(sched_at), sched_tick_at = sqlc.narg(sched_tick_at), enqueued_at = sqlc.narg(enqueued_at), jobs = sqlc.narg(jobs),
  stale_at = sqlc.narg(stale_at), blocked = sqlc.narg(blocked), fencing = sqlc.arg(fencing)
WHERE org_id = sqlc.arg(org_id);

-- HeartbeatContactForShare is the live heartbeat point, FOR SHARE: a save or delete of it waits for
-- the enqueue that reads it.
-- name: HeartbeatContactForShare :many
SELECT id, uid, integrations::text AS integrations, delivery::text AS delivery
FROM contact_points WHERE org_id = $1 AND is_heartbeat AND deleted_at IS NULL ORDER BY id LIMIT 1 FOR SHARE;

-- name: HeartbeatClock :one
SELECT clock_timestamp()::timestamptz AS now;

-- EnqueueHeartbeatJobs inserts the schedule's jobs, all or none: the freshness of the tick is
-- decided by this statement's own clock (c is evaluated once, before any insert); fresh is false
-- when the tick was past fresh_until, and nothing is inserted.
-- name: EnqueueHeartbeatJobs :one
WITH c AS MATERIALIZED (SELECT clock_timestamp() <= sqlc.arg(fresh_until)::timestamptz AS fresh),
ins AS (INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, due_at,
    max_attempts, timeout_ms, expires_at, fencing, payload, send_at)
  SELECT sqlc.arg(org_id)::uuid, u.id, u.idem_key, u.cp, u.iuid, u.iidx, u.ikind, 'notification', u.send_at + make_interval(secs => u.e_ms / 1000.0) + interval '1 second',
    u.max_attempts, u.timeout_ms, u.send_at + make_interval(secs => u.e_ms / 1000.0), sqlc.arg(fencing)::bigint, u.payload::jsonb, u.send_at
  FROM ROWS FROM (
      unnest(sqlc.arg(ids)::uuid[]),
      unnest(sqlc.arg(idem_keys)::bytea[]),
      unnest(sqlc.arg(contact_points)::uuid[]),
      unnest(sqlc.arg(integration_uids)::text[]),
      unnest(sqlc.arg(integration_idxs)::smallint[]),
      unnest(sqlc.arg(integration_kinds)::text[]),
      unnest(sqlc.arg(max_attempts)::bigint[]),
      unnest(sqlc.arg(timeouts_ms)::bigint[]),
      unnest(sqlc.arg(send_ats)::timestamptz[]),
      unnest(sqlc.arg(e_ms)::bigint[]),
      unnest(sqlc.arg(payloads)::text[]))
    AS u(id, idem_key, cp, iuid, iidx, ikind, max_attempts, timeout_ms, send_at, e_ms, payload), c
  WHERE c.fresh
  ON CONFLICT (org_id, idem_key) DO NOTHING RETURNING 1)
SELECT (SELECT fresh FROM c)::boolean AS fresh, (SELECT count(*) FROM ins)::int AS inserted;

-- name: UpsertDeploymentHeartbeat :exec
INSERT INTO deployment_heartbeat (org_id, state, reason, reported_at, fencing)
VALUES (sqlc.arg(org_id), sqlc.arg(state), sqlc.narg(reason), now(), sqlc.arg(fencing))
ON CONFLICT (org_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, reported_at = excluded.reported_at,
  fencing = excluded.fencing;

-- DeploymentHeartbeatRow is the leader's last report and the live managed point's uid, in the
-- bootstrap organisation only (none elsewhere).
-- name: DeploymentHeartbeatRow :many
SELECT d.state, coalesce(d.reason, '')::text AS reason, d.reported_at,
  coalesce((SELECT c.uid FROM contact_points c WHERE c.org_id = d.org_id AND c.uid = sqlc.arg(uid) AND c.managed_by = sqlc.arg(owner)::text
    AND c.deleted_at IS NULL), '')::text AS managed_uid
FROM deployment_heartbeat d, install_state i WHERE d.org_id = sqlc.arg(org_id) AND i.bootstrap_org_id = d.org_id;

-- StatusHeartbeat is the status route's pipeline.heartbeat (#645): the live heartbeat point, its
-- integrations, the schedule's state and the next pending parked send.
-- name: StatusHeartbeat :many
SELECT c.uid, c.integrations::text AS integrations, s.routed_tick_at, s.enqueued_at, s.stale_at, coalesce(s.blocked, '')::text AS blocked,
  (SELECT min(j.send_at) FROM delivery_jobs j WHERE j.org_id = c.org_id AND j.done_at IS NULL AND j.send_at IS NOT NULL)::timestamptz AS next_send_at
FROM contact_points c LEFT JOIN heartbeat_state s ON s.org_id = c.org_id
WHERE c.org_id = $1 AND c.is_heartbeat AND c.deleted_at IS NULL ORDER BY c.id LIMIT 1;
