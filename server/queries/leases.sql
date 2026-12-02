-- Job leases (ADR-0073 §2). Expiry is judged by the Postgres clock only; the token increments on
-- acquisition only.

-- name: TryAcquireLease :one
WITH acq AS (UPDATE job_leases SET holder = sqlc.arg(holder), fencing = fencing + 1, acquired_at = now(),
         renewed_at = now(), expires_at = now() + sqlc.arg(ttl_ms)::bigint * interval '1 millisecond'
   WHERE job_leases.job_key = sqlc.arg(job_key) AND expires_at <= now() RETURNING holder, fencing, acquired_at, expires_at)
SELECT (a.fencing IS NOT NULL)::bool AS acquired, COALESCE(a.holder, l.holder)::uuid AS holder,
       COALESCE(a.fencing, l.fencing)::bigint AS fencing, COALESCE(a.acquired_at, l.acquired_at)::timestamptz AS acquired_at,
       COALESCE(a.expires_at, l.expires_at)::timestamptz AS expires_at, now()::timestamptz AS pg_now
  FROM job_leases l LEFT JOIN acq a ON true WHERE l.job_key = sqlc.arg(job_key);

-- name: RenewLease :one
UPDATE job_leases SET renewed_at = now(), expires_at = now() + sqlc.arg(ttl_ms)::bigint * interval '1 millisecond'
 WHERE job_key = sqlc.arg(job_key) AND holder = sqlc.arg(holder) AND fencing = sqlc.arg(fencing) AND expires_at > now()
RETURNING expires_at, now()::timestamptz AS pg_now;

-- name: GuardLease :one
SELECT 1::int FROM job_leases WHERE job_key = @job_key AND holder = @holder AND fencing = @fencing
   AND expires_at > now() FOR SHARE;

-- ReleaseLease is by holder, not token: a holder id is unique per process, so this releases
-- whatever this process holds, including a lease whose acquire response was lost.
-- name: ReleaseLease :execrows
UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = @job_key AND holder = @holder AND expires_at > now();

-- name: NotifyLease :exec
SELECT pg_notify('dash_alerting_lease', @job_key::text);

-- name: UpsertMember :exec
INSERT INTO members (instance, name, roles, version, started_at, heartbeat, stats)
VALUES (@instance, @name, @roles, @version, @started_at, now(), NULL)
ON CONFLICT (instance) DO UPDATE SET heartbeat = now(), stats = EXCLUDED.stats;

-- name: PruneMembers :exec
DELETE FROM members WHERE heartbeat < now() - interval '1 hour';

-- name: DeleteMember :exec
DELETE FROM members WHERE instance = @instance;

-- ClockSample runs as its own autocommit statement: clock_timestamp(), never now().
-- name: ClockSample :one
SELECT clock_timestamp()::timestamptz AS pg;
