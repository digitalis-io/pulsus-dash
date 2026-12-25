-- Job leases (ADR-0073 §2). Expiry is judged by the Postgres clock only; the token increments on
-- acquisition only.

-- TryAcquireLease acquires an expired lease (token + 1), or adopts this holder's own live lease
-- unchanged (same token, same expiry): a lease this process committed but never recorded, for
-- example when the reply to its COMMIT was lost, starts a term on the next attempt (#586). A
-- holder id is unique per process, so no other holder can ever adopt. An acquisition clears a
-- handoff (#593). During a handoff the job_leases_handoff_bar trigger skips the UPDATE for anyone
-- but the successor, and such a candidate is told handoff_until as the expiry, so its expiry-timed
-- try runs when the handoff lapses.
-- name: TryAcquireLease :one
WITH acq AS (UPDATE job_leases SET holder = sqlc.arg(holder), fencing = fencing + 1, acquired_at = now(),
         renewed_at = now(), expires_at = now() + sqlc.arg(ttl_ms)::bigint * interval '1 millisecond',
         successor = NULL, handoff_until = NULL
   WHERE job_leases.job_key = sqlc.arg(job_key) AND expires_at <= now() RETURNING holder, fencing, acquired_at, expires_at)
SELECT (a.fencing IS NOT NULL OR (l.holder = sqlc.arg(holder) AND l.expires_at > now()))::bool AS acquired,
       (a.fencing IS NULL AND l.holder = sqlc.arg(holder) AND l.expires_at > now())::bool AS adopted,
       COALESCE(a.holder, l.holder)::uuid AS holder,
       COALESCE(a.fencing, l.fencing)::bigint AS fencing, COALESCE(a.acquired_at, l.acquired_at)::timestamptz AS acquired_at,
       (CASE WHEN a.fencing IS NULL AND l.expires_at <= now() AND l.handoff_until > now()
                  AND l.successor <> sqlc.arg(holder)
             THEN l.handoff_until ELSE COALESCE(a.expires_at, l.expires_at) END)::timestamptz AS expires_at,
       now()::timestamptz AS pg_now
  FROM job_leases l LEFT JOIN acq a ON true WHERE l.job_key = sqlc.arg(job_key);

-- RenewLease does not bring back a lease that has run out since BEGIN (#832): meanwhile others may have
-- taken the leader for gone (pulsus_dispatching). It locks the row first and then reads the clock, as the
-- guard does: an UPDATE's own condition runs before it waits for the row, and again only when the row has
-- changed. The new expiry counts from BEGIN, as the holder's own deadline.
-- name: RenewLease :one
WITH l AS MATERIALIZED (SELECT x.job_key, x.expires_at FROM job_leases x
   WHERE x.job_key = sqlc.arg(job_key) AND x.holder = sqlc.arg(holder) AND x.fencing = sqlc.arg(fencing) FOR NO KEY UPDATE)
UPDATE job_leases j SET renewed_at = now(), expires_at = now() + sqlc.arg(ttl_ms)::bigint * interval '1 millisecond'
  FROM l WHERE j.job_key = l.job_key AND l.expires_at > clock_timestamp()
RETURNING j.expires_at, now()::timestamptz AS pg_now;

-- GuardLease judges the lease by the time at which it holds the row, not by now(), the start of the
-- transaction (#832): a process can be paused in between, and the lock can wait past the expiry. The
-- outer query reads the clock after the lock. In the inner one it would run before the wait: Postgres
-- checks a condition again only when the row has changed, and would refuse a leader whose renewal is
-- about to commit. It also sets the transaction's limits, so that the server ends one whose process
-- stalls right after the guard and would hold the row. It always returns one row, with held as its
-- answer (#848): a guard that refuses may have locked the row too, when the lease ran out after BEGIN or
-- when it waited for a takeover, and needs the limits as much.
-- name: GuardLease :one
WITH l AS MATERIALIZED (SELECT expires_at FROM job_leases WHERE job_key = @job_key AND holder = @holder AND fencing = @fencing
   AND expires_at > now() FOR SHARE)
SELECT coalesce((SELECT l.expires_at > clock_timestamp() FROM l), false)::boolean AS held,
  set_config('statement_timeout', sqlc.arg(budget)::text, true)::text AS statement_timeout,
  set_config('idle_in_transaction_session_timeout', sqlc.arg(budget)::text, true)::text AS idle_timeout;

-- ReleaseLease is by holder, not token: a holder id is unique per process, so this releases
-- whatever this process holds, including a lease whose acquire response was lost. It stamps the
-- vacancy at its own now() (#577: the leader gap). As the guard, it returns one row whatever it found and
-- sets the transaction's limits (#848): it may have locked the row though it released nothing.
-- name: ReleaseLease :one
WITH r AS (UPDATE job_leases SET expires_at = '-infinity', vacant_since = now()
   WHERE job_key = @job_key AND holder = @holder AND expires_at > now() RETURNING job_key)
SELECT EXISTS (SELECT 1 FROM r)::boolean AS released,
  set_config('statement_timeout', sqlc.arg(budget)::text, true)::text AS statement_timeout,
  set_config('idle_in_transaction_session_timeout', sqlc.arg(budget)::text, true)::text AS idle_timeout;

-- YieldLease hands the live lease of a fence to its successor (#593, ADR-0073 s8): vacated, with
-- the vacancy stamped, and only the successor may acquire it until handoff_until. It runs with
-- NotifyLease in one transaction. Not yielded: the fence holds no live lease, nothing changed. It sets the
-- transaction's limits as ReleaseLease does.
-- name: YieldLease :one
WITH y AS (UPDATE job_leases SET expires_at = '-infinity', vacant_since = now(), successor = sqlc.arg(successor),
       handoff_until = now() + sqlc.arg(ttl_ms)::bigint * interval '1 millisecond'
 WHERE job_key = sqlc.arg(job_key) AND holder = sqlc.arg(holder) AND fencing = sqlc.arg(fencing) AND expires_at > now() RETURNING job_key)
SELECT EXISTS (SELECT 1 FROM y)::boolean AS yielded,
  set_config('statement_timeout', sqlc.arg(budget)::text, true)::text AS statement_timeout,
  set_config('idle_in_transaction_session_timeout', sqlc.arg(budget)::text, true)::text AS idle_timeout;

-- name: NotifyLease :exec
SELECT pg_notify('dash_alerting_lease', @job_key::text);

-- UpsertMember writes the member's capabilities on every heartbeat (#633): a heartbeat without
-- rate_limits_v1 deactivates the rate limits in its own transaction (members_noncapable).
-- name: UpsertMember :exec
INSERT INTO members (instance, name, roles, version, started_at, heartbeat, stats, capabilities)
VALUES (@instance, @name, @roles, @version, @started_at, now(), sqlc.narg(stats)::jsonb, @capabilities::text[])
ON CONFLICT (instance) DO UPDATE SET heartbeat = now(), stats = EXCLUDED.stats, capabilities = EXCLUDED.capabilities;

-- ReachablePeers lists the other members a partitioned leader may yield to (#593, ADR-0073 §8): a
-- heartbeat within live_ms, not wedged, and a numeric pulsusdb.okAtMs (Unix ms, Postgres time)
-- within fresh_ms of now(). members holds no organisation's data (as StatusMembers). The CASE
-- keeps the cast from a non-numeric okAtMs: AND does not short-circuit. The freshest answer comes
-- first (the yield's successor), then the lowest instance. The parameters are
-- sqlc.arg: after a minus, @name would read as the prefix operator @.
-- name: ReachablePeers :many
SELECT instance FROM members
 WHERE instance <> sqlc.arg(self)
   AND heartbeat > now() - sqlc.arg(live_ms)::bigint * interval '1 millisecond'
   AND coalesce(stats->>'querySourceWedged', 'false') <> 'true'
   AND CASE WHEN jsonb_typeof(stats #> '{pulsusdb,okAtMs}') = 'number'
            THEN (stats #>> '{pulsusdb,okAtMs}')::numeric >= extract(epoch FROM now()) * 1000 - sqlc.arg(fresh_ms)::bigint
            ELSE false END
 ORDER BY (stats #>> '{pulsusdb,okAtMs}')::numeric DESC, instance;

-- name: PruneMembers :exec
DELETE FROM members WHERE heartbeat < now() - interval '1 hour';

-- name: DeleteMember :exec
DELETE FROM members WHERE instance = @instance;

-- ClockSample runs as its own autocommit statement: clock_timestamp(), never now().
-- name: ClockSample :one
SELECT clock_timestamp()::timestamptz AS pg;
