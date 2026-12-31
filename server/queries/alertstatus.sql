-- The alerting status (#580, T16-039, T19-019). The lease, the members and the standby setting
-- hold no organisation's data; every other statement runs in an organisation-bound READ ONLY
-- transaction (RLS) and names org_id explicitly (T11-002).

-- name: StatusLease :one
SELECT holder, fencing, acquired_at, expires_at, (expires_at > now())::bool AS live, now()::timestamptz AS pg_now,
  (current_setting('synchronous_standby_names') <> '')::bool AS sync_standby
FROM job_leases WHERE job_key = sqlc.arg(job_key);

-- name: StatusMembers :many
SELECT instance, name, roles, version, started_at, heartbeat, capabilities FROM members
WHERE heartbeat > now() - sqlc.arg(liveness_ms)::bigint * interval '1 millisecond'
ORDER BY started_at, instance;

-- name: SyncStandbyCheck :one
SELECT (SELECT count(*) FROM members WHERE heartbeat > now() - sqlc.arg(liveness_ms)::bigint * interval '1 millisecond')::bigint AS live,
  (current_setting('synchronous_standby_names') <> '')::bool AS sync_standby;

-- StatusEvaluation counts the live rules (paused apart), their evaluation times, the instances,
-- and the rule_eval_stats rows of the current and the previous hour, of every retention class. The evaluator writes UTC hour
-- buckets, so the cutoff is the previous UTC hour whatever the session's TimeZone; computed once.
-- name: StatusEvaluation :one
WITH c AS (SELECT pg_catalog.date_trunc('hour', now(), 'UTC') - interval '1 hour' AS since)
SELECT
  (SELECT count(*) FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL AND NOT r.paused)::bigint AS rules,
  (SELECT count(*) FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL AND r.paused)::bigint AS paused,
  (SELECT count(*) FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL AND NOT r.paused
     AND r.last_eval_at IS NULL)::bigint AS never_evaluated,
  (SELECT max(r.last_eval_at) FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL)::timestamptz AS last_eval_at,
  (SELECT min(r.last_eval_at) FROM alert_rules r WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
     AND NOT r.paused)::timestamptz AS oldest_eval_at,
  (SELECT count(*) FROM alert_instances i WHERE i.org_id = sqlc.arg(org_id))::bigint AS instances,
  c.since::timestamptz AS since,
  COALESCE(sum(s.evals), 0)::bigint AS evals, COALESCE(sum(s.errors), 0)::bigint AS errors,
  COALESCE(sum(s.late), 0)::bigint AS late, COALESCE(sum(s.missed), 0)::bigint AS missed
FROM c LEFT JOIN rule_eval_stats s ON s.org_id = sqlc.arg(org_id) AND s.hour >= c.since
GROUP BY c.since;

-- StatusContactPoints lists each live contact point with its unfinished notification jobs. Its
-- health comes from DeliveryOutcomes (delivery.sql), the shared health query.
-- name: StatusContactPoints :many
SELECT c.id, c.uid, c.name, c.is_default, count(j.id) FILTER (WHERE j.done_at IS NULL)::bigint AS pending
FROM contact_points c
LEFT JOIN delivery_jobs j ON j.org_id = c.org_id AND j.contact_point_id = c.id AND j.kind = 'notification'
WHERE c.org_id = sqlc.arg(org_id) AND c.deleted_at IS NULL
GROUP BY c.org_id, c.id
ORDER BY lower(c.name), c.uid LIMIT sqlc.arg(max_rows);

-- BacklogProbe is the backlog gauges' read of one organisation (#580): pending outbox events and
-- unfinished delivery jobs, and the oldest of each as an age in seconds computed by Postgres (now()
-- minus visible_at, or the due time, which for a gated job is gate_due_at; 0 for none or a time ahead), so a replica's own clock never enters. The jobs after a mute (ADR-0098) are apart: they may wait for hours.
-- name: BacklogProbe :one
SELECT
  (SELECT count(*) FROM alert_events e WHERE e.org_id = sqlc.arg(org_id) AND e.consumed_at IS NULL)::bigint AS events,
  greatest(0, COALESCE((SELECT extract(epoch FROM now() - min(coalesce(e.visible_at, e.created_at))) FROM alert_events e
    WHERE e.org_id = sqlc.arg(org_id) AND e.consumed_at IS NULL), 0))::float8 AS events_age_s,
  (SELECT count(*) FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.done_at IS NULL AND NOT j.after_mute)::bigint AS jobs,
  greatest(0, COALESCE((SELECT extract(epoch FROM now() - min(coalesce(j.gate_due_at, j.digest_due_at, j.send_at, j.due_at))) FROM delivery_jobs j
    WHERE j.org_id = sqlc.arg(org_id) AND j.done_at IS NULL AND NOT j.after_mute), 0))::float8 AS jobs_due_age_s,
  (SELECT count(*) FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.done_at IS NULL AND j.after_mute)::bigint AS muted_jobs,
  greatest(0, COALESCE((SELECT extract(epoch FROM now() - min(coalesce(j.gate_due_at, j.digest_due_at, j.send_at, j.due_at))) FROM delivery_jobs j
    WHERE j.org_id = sqlc.arg(org_id) AND j.done_at IS NULL AND j.after_mute), 0))::float8 AS muted_due_age_s;
