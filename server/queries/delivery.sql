-- The delivery engine (#572, T11 §4.6, §4.13.2, ADR-0074). Every statement but AlertingOrgIDs runs
-- in an organisation-bound transaction (RLS) and names org_id explicitly (T11-002). Job writes
-- of a claim are fenced by its claim_token.

-- name: AlertingOrgIDs :many
SELECT x::uuid AS id FROM public.alerting_org_ids() AS x;

-- EnqueueDeliveryJobs: expires_at is the absolute expires_ats element when not NULL (a test job's
-- deadline, #600), else now() + its lifetime. A digest job (#633 §4.7) is due by digest_due_at
-- (now()) with due_at and expires_at 'infinity', so no schema-21 claim selects it, and keeps its
-- lifetime in digest_lifetime for its first claim. An owner job (#703) names its lineage: the
-- gated-row trigger then keeps it from an older worker's claim (due by gate_due_at). after_mute: it only tells alerts after a mute (ADR-0098),
-- and no unfinished job of its lane does more: where only the latest of a lane counts, it replaces that one, and has its news too.
-- name: EnqueueDeliveryJobs :execrows
INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, due_at,
  max_attempts, timeout_ms, expires_at, fencing, payload, digest_due_at, digest_lifetime, lineage_id, order_key, order_seq, after_mute)
SELECT sqlc.arg(org_id)::uuid, u.id, u.idem_key, u.cp, u.iuid, u.iidx, u.ikind, u.kind,
  CASE WHEN u.digest THEN 'infinity'::timestamptz ELSE now() END, u.max_attempts, u.timeout_ms,
  CASE WHEN u.digest THEN 'infinity'::timestamptz ELSE COALESCE(u.expires_at, now() + make_interval(secs => u.lifetime_ms / 1000.0)) END,
  u.fencing, u.payload::jsonb, CASE WHEN u.digest THEN now() END,
  CASE WHEN u.digest THEN make_interval(secs => u.lifetime_ms / 1000.0) END, u.lineage,
  u.order_key, CASE WHEN u.order_key IS NOT NULL THEN nextval('delivery_order_seq') END,
  coalesce(u.after_mute, false) AND NOT EXISTS (SELECT 1 FROM delivery_jobs p WHERE p.org_id = sqlc.arg(org_id)::uuid AND p.order_key = u.order_key AND p.done_at IS NULL AND NOT p.after_mute)
FROM ROWS FROM (
    unnest(sqlc.arg(ids)::uuid[]),
    unnest(sqlc.arg(idem_keys)::bytea[]),
    unnest(sqlc.arg(contact_points)::uuid[]),
    unnest(sqlc.arg(integration_uids)::text[]),
    unnest(sqlc.arg(integration_idxs)::smallint[]),
    unnest(sqlc.arg(integration_kinds)::text[]),
    unnest(sqlc.arg(kinds)::text[]),
    unnest(sqlc.arg(max_attempts)::bigint[]),
    unnest(sqlc.arg(timeouts_ms)::bigint[]),
    unnest(sqlc.arg(lifetimes_ms)::bigint[]),
    unnest(sqlc.arg(expires_ats)::timestamptz[]),
    unnest(sqlc.arg(fencings)::bigint[]),
    unnest(sqlc.arg(payloads)::text[]),
    unnest(sqlc.arg(digests)::boolean[]),
    unnest(sqlc.arg(lineages)::uuid[]),
    unnest(sqlc.arg(order_keys)::bytea[]),
    unnest(sqlc.arg(after_mutes)::boolean[]))
  AS u(id, idem_key, cp, iuid, iidx, ikind, kind, max_attempts, timeout_ms, lifetime_ms, expires_at, fencing, payload, digest, lineage, order_key, after_mute)
ON CONFLICT (org_id, idem_key) DO NOTHING;

-- EnqueueInLane enqueues a job due now at a given place of its order lane (#790): a refused message's own part
-- takes the refused job's place, so the later jobs of the lane go on waiting. created_at is given, because the
-- history sorts by it: the own part comes after the refused job and before the later ones. It is marked (after_mute) as the refused
-- job is. Otherwise as EnqueueDeliveryJobs.
-- name: EnqueueInLane :execrows
INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, due_at,
  max_attempts, timeout_ms, expires_at, fencing, payload, lineage_id, order_key, order_seq, created_at, after_mute)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(idem_key), sqlc.arg(contact_point_id), sqlc.arg(integration_uid), sqlc.arg(integration_idx),
  sqlc.arg(integration_kind), sqlc.arg(kind), now(), sqlc.arg(max_attempts), sqlc.arg(timeout_ms),
  COALESCE(sqlc.narg(expires_at)::timestamptz, now() + make_interval(secs => sqlc.arg(lifetime_ms)::bigint / 1000.0)), sqlc.arg(fencing),
  sqlc.arg(payload)::text::jsonb, sqlc.narg(lineage_id), sqlc.arg(order_key)::bytea, sqlc.arg(order_seq)::bigint,
  sqlc.arg(created_at)::timestamptz,
  sqlc.arg(after_mute))
ON CONFLICT (org_id, idem_key) DO NOTHING;

-- WakeEarlierInLane makes the unfinished, unclaimed jobs before order_seq in the lane due now (#790), but
-- those whose last_error is in but: they wait for something other than the receiver. A gated job is due by
-- gate_due_at.
-- name: WakeEarlierInLane :execrows
UPDATE delivery_jobs SET due_at = CASE WHEN gate_due_at IS NULL THEN now() ELSE due_at END,
  gate_due_at = CASE WHEN gate_due_at IS NULL THEN NULL ELSE now() END
WHERE org_id = sqlc.arg(org_id) AND order_key = sqlc.arg(order_key)::bytea AND order_seq < sqlc.arg(order_seq)::bigint AND done_at IS NULL
  AND claim_expires_at IS NULL AND least(due_at, gate_due_at) > now() AND NOT (coalesce(last_error, '') = ANY(sqlc.arg(but)::text[]));

-- UnmarkEarlierInLane: no unfinished job before order_seq in the lane only tells alerts after a mute any more, whatever it waits for: an ordinary message that passed them was refused, and its own part waits for
-- them now. One that waits for a token (last_error token) is due now: it waited for one of those that are for messages after a mute.
-- name: UnmarkEarlierInLane :exec
UPDATE delivery_jobs SET after_mute = false,
  due_at = CASE WHEN last_error = sqlc.arg(token)::text AND claim_expires_at IS NULL AND gate_due_at IS NULL THEN now() ELSE due_at END,
  gate_due_at = CASE WHEN last_error = sqlc.arg(token)::text AND claim_expires_at IS NULL AND gate_due_at IS NOT NULL THEN now() ELSE gate_due_at END
WHERE org_id = sqlc.arg(org_id) AND order_key = sqlc.arg(order_key)::bytea AND order_seq < sqlc.arg(order_seq)::bigint AND done_at IS NULL AND after_mute;

-- GateDeliveryJob gates a digest job that was just enqueued (#703), as the trigger does at an insert with a member that has a lineage: due by gate_due_at, which the trigger takes from digest_due_at.
-- name: GateDeliveryJob :exec
UPDATE delivery_jobs SET gate_due_at = now(), gate_expires_at = now() + digest_lifetime WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- name: NotifyDeliveryJobs :exec
SELECT pg_notify('dash_delivery_jobs', '');

-- ClaimDeliveryJobs claims due jobs whose claim is absent or expired: claim_token + 1 and a claim
-- of 3·timeout + 10 s (ADR-0074). lost is true when a previous claim expired. A parked heartbeat
-- job (#645) is due at its send_at. A digest job (#633 §4.7) is due by digest_due_at (its own
-- branch, never by due_at), and its first claim sets expires_at from the lifetime stored at its
-- enqueue. A gated row (#703: an owner job, or a digest job with an owner member) is due by
-- gate_due_at (its own branch g; its due_at is 'infinity' and its send_at and digest_due_at NULL),
-- and its claim caps expires_at at gate_expires_at, so a row past it is expired by the worker
-- unsent. db_now is clock_timestamp() while this statement runs, not the transaction's start:
-- the worker's local expiry anchor is taken just before it is sent.
-- A job with an order lane (#772, ADR-0086) waits for the earlier unfinished jobs of the lane, unless
-- its kind is one of latest_kinds or those are not due within pass_ms. A claimed job keeps its due
-- time, so it blocks too; a gated one is due by gate_due_at. The lane is read newest first: it keeps its
-- finished jobs for up to 48 h, and they are its oldest.
-- It claims either the jobs that only tell alerts after a mute (after_mute, ADR-0098) or the others: these first, and of those a bounded number. The two don't wait for each other as in a lane: another
-- job passes one after a mute that isn't claimed, which in turn waits for a later other one of its lane.
-- name: ClaimDeliveryJobs :many
WITH a AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost, coalesce(d.send_at, d.due_at) AS eff FROM delivery_jobs d
  WHERE d.org_id = sqlc.arg(org_id) AND d.after_mute = sqlc.arg(after_mute)::boolean AND d.done_at IS NULL AND coalesce(d.send_at, d.due_at) <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
    AND (d.order_key IS NULL OR d.integration_kind = ANY(sqlc.arg(latest_kinds)::text[])
      OR (SELECT true FROM delivery_jobs p WHERE p.org_id = d.org_id AND p.order_key = d.order_key AND p.order_seq < d.order_seq
          AND p.done_at IS NULL AND least(p.due_at, p.gate_due_at) <= now() + make_interval(secs => sqlc.arg(pass_ms)::bigint / 1000.0)
          AND (NOT p.after_mute OR sqlc.arg(after_mute)::boolean OR p.claim_expires_at > now())
        ORDER BY p.order_seq DESC LIMIT 1) IS NULL
      AND (NOT sqlc.arg(after_mute)::boolean OR (SELECT true FROM delivery_jobs p WHERE p.org_id = d.org_id AND p.order_key = d.order_key AND p.order_seq > d.order_seq
          AND p.done_at IS NULL AND least(p.due_at, p.gate_due_at) <= now() + make_interval(secs => sqlc.arg(pass_ms)::bigint / 1000.0) AND NOT p.after_mute
        ORDER BY p.order_seq DESC LIMIT 1) IS NULL))
  ORDER BY coalesce(d.send_at, d.due_at) LIMIT sqlc.arg(n)::int FOR UPDATE SKIP LOCKED),
b AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost, d.digest_due_at AS eff FROM delivery_jobs d
  WHERE d.org_id = sqlc.arg(org_id) AND d.after_mute = sqlc.arg(after_mute)::boolean AND d.done_at IS NULL AND d.digest_due_at <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
  ORDER BY d.digest_due_at LIMIT sqlc.arg(n)::int FOR UPDATE SKIP LOCKED),
g AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost, d.gate_due_at AS eff FROM delivery_jobs d
  WHERE d.org_id = sqlc.arg(org_id) AND d.after_mute = sqlc.arg(after_mute)::boolean AND d.done_at IS NULL AND d.gate_due_at <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
    AND (d.order_key IS NULL OR d.integration_kind = ANY(sqlc.arg(latest_kinds)::text[])
      OR (SELECT true FROM delivery_jobs p WHERE p.org_id = d.org_id AND p.order_key = d.order_key AND p.order_seq < d.order_seq
          AND p.done_at IS NULL AND least(p.due_at, p.gate_due_at) <= now() + make_interval(secs => sqlc.arg(pass_ms)::bigint / 1000.0)
          AND (NOT p.after_mute OR sqlc.arg(after_mute)::boolean OR p.claim_expires_at > now())
        ORDER BY p.order_seq DESC LIMIT 1) IS NULL
      AND (NOT sqlc.arg(after_mute)::boolean OR (SELECT true FROM delivery_jobs p WHERE p.org_id = d.org_id AND p.order_key = d.order_key AND p.order_seq > d.order_seq
          AND p.done_at IS NULL AND least(p.due_at, p.gate_due_at) <= now() + make_interval(secs => sqlc.arg(pass_ms)::bigint / 1000.0) AND NOT p.after_mute
        ORDER BY p.order_seq DESC LIMIT 1) IS NULL))
  ORDER BY d.gate_due_at LIMIT sqlc.arg(n)::int FOR UPDATE SKIP LOCKED),
c AS (SELECT u.id, u.lost FROM (SELECT * FROM a UNION ALL SELECT * FROM b UNION ALL SELECT * FROM g) u ORDER BY u.eff LIMIT sqlc.arg(n)::int)
UPDATE delivery_jobs j SET claimed_by = sqlc.arg(worker)::uuid, claim_token = j.claim_token + 1,
  claim_expires_at = now() + make_interval(secs => 3 * j.timeout_ms / 1000.0 + 10),
  expires_at = least(CASE WHEN j.expires_at = 'infinity' AND j.digest_lifetime IS NOT NULL THEN now() + j.digest_lifetime ELSE j.expires_at END,
    j.gate_expires_at)
FROM c WHERE j.org_id = sqlc.arg(org_id) AND j.id = c.id
RETURNING j.id, j.idem_key, j.contact_point_id, j.integration_uid, j.integration_idx, j.integration_kind, j.kind, j.due_at, j.attempt,
  j.max_attempts, j.lost_resends, j.timeout_ms, j.expires_at, j.body, j.body_hash, j.claim_token, j.fencing,
  j.payload::text AS payload, j.created_at, j.unknown_pending, c.lost::boolean AS lost, j.send_at,
  clock_timestamp()::timestamptz AS db_now, j.lineage_id, (j.gate_due_at IS NOT NULL)::boolean AS gated,
  j.token_attempts, j.not_sent_attempts, j.receiver_unknown, j.order_key, j.order_seq,
  coalesce(j.last_error, '')::text AS last_error, j.after_mute;

-- DisableJIT turns just-in-time compilation off for the rest of the transaction (#772). The planner's cost
-- of ClaimDeliveryJobs grows with the jobs that wait in a lane, and past PostgreSQL's default limits it
-- compiled the statement at every claim: 0.9 s for 20 ms of work.
-- name: DisableJIT :exec
SELECT set_config('jit', 'off', true);

-- name: MarkLostUnknown :execrows
UPDATE notification_deliveries SET status = 'unknown', error_class = 'lost', error = 'claim expired; outcome unknown'
WHERE org_id = $1 AND job_id = $2 AND status = 'in_flight';

-- CountLostResend counts a lost receiver mark: a lost resend, a decision pending, and a receiver
-- outcome unknown until a known one resolves it (receiver_unknown, #602 ADR-0085 §3).
-- name: CountLostResend :exec
UPDATE delivery_jobs SET lost_resends = lost_resends + 1, unknown_pending = true, receiver_unknown = true WHERE org_id = $1 AND id = $2;

-- ClearReceiverUnknown: a known receiver outcome of attempt was recorded (#602, ADR-0085 §3). It
-- resolves the job's lost marks only when no newer attempt's outcome is still unknown.
-- name: ClearReceiverUnknown :exec
UPDATE delivery_jobs j SET receiver_unknown = false
WHERE j.org_id = sqlc.arg(org_id) AND j.id = sqlc.arg(id) AND j.receiver_unknown
  AND NOT EXISTS (SELECT 1 FROM notification_deliveries d WHERE d.org_id = j.org_id AND d.job_id = j.id
    AND d.status = 'unknown' AND d.attempt > sqlc.arg(attempt)::bigint);

-- TokenRetry records a failed credential request on the claimed job (#602, ADR-0085 §1) and makes
-- it due again after wait, as RetryDeliveryJob does, in one statement fenced by the claim token.
-- name: TokenRetry :execrows
UPDATE delivery_jobs SET
  due_at = CASE WHEN send_at IS NULL AND digest_due_at IS NULL AND gate_due_at IS NULL
    THEN now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) ELSE due_at END,
  gate_due_at = CASE WHEN gate_due_at IS NULL THEN NULL ELSE now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) END,
  send_at = CASE WHEN send_at IS NULL THEN NULL ELSE now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) END,
  digest_due_at = CASE WHEN digest_due_at IS NULL THEN NULL ELSE now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) END,
  last_error = sqlc.narg(last_error), claim_expires_at = NULL, unknown_pending = false,
  token_attempts = token_attempts + 1, token_status = sqlc.narg(token_status), token_class = sqlc.narg(token_class),
  token_reason = sqlc.narg(token_reason)
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- TokenFail records a failed credential request and finishes the job (failed, or expired past its
-- lifetime), fenced by the claim token (#602, ADR-0085 §1).
-- name: TokenFail :execrows
UPDATE delivery_jobs SET status = sqlc.arg(status), done_at = now(), last_error = sqlc.narg(last_error), claim_expires_at = NULL,
  unknown_pending = false, token_attempts = token_attempts + 1, token_status = sqlc.narg(token_status),
  token_class = sqlc.narg(token_class), token_reason = sqlc.narg(token_reason)
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- CountNotSent counts a receiver mark refused before the wire (#602, ADR-0085 §4): outside
-- max_attempts and lost_resends; receiver_unknown is left as it is. Fenced by the claim token.
-- name: CountNotSent :execrows
UPDATE delivery_jobs SET not_sent_attempts = not_sent_attempts + 1
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- SetDeliveryJobBody stores the body; a payload, when given, replaces the stored one (a digest's
-- freeze persists its filtered members for the retries, #703).
-- name: SetDeliveryJobBody :execrows
UPDATE delivery_jobs SET body = sqlc.arg(body), body_hash = sqlc.arg(body_hash), template_fallback = sqlc.narg(template_fallback),
  payload = coalesce(sqlc.narg(payload)::text::jsonb, payload)
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL AND body IS NULL;

-- BumpAttempt counts a send started, under the claim's token; the row lock serialises the numbers.
-- A test job and a parked heartbeat job are never marked at or after their expires_at (#600,
-- #645): the guard reads the clock when
-- the row is evaluated (clock_timestamp, re-evaluated when a concurrent update made the statement
-- wait on the row), and the caller bounds the wait itself (lock_timeout and its context).
-- name: BumpAttempt :one
UPDATE delivery_jobs SET attempt = attempt + 1
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL
  AND (NOT (kind = 'test' OR send_at IS NOT NULL) OR expires_at > clock_timestamp())
RETURNING attempt;

-- name: InsertDelivery :exec
INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, contact_point_id,
  integration_idx, integration_kind, attempt, status, reason, payload_hash, error, error_class, job_id, fencing, send_seq, rule_id, labels_hash)
VALUES (sqlc.arg(org_id), pulsus_rclass('alert_history'), now(), sqlc.arg(id), sqlc.arg(group_key), sqlc.arg(route_id), sqlc.arg(route_path)::text[],
  sqlc.narg(contact_point_id), sqlc.narg(integration_idx), sqlc.narg(integration_kind), sqlc.arg(attempt), sqlc.arg(status),
  sqlc.narg(reason), sqlc.narg(payload_hash), sqlc.narg(error), sqlc.narg(error_class), sqlc.narg(job_id), sqlc.arg(fencing), sqlc.narg(send_seq),
  sqlc.narg(rule_id), sqlc.narg(labels_hash));

-- InFlightAttempt is the claim's in_flight attempt row of a job, if a mark committed (an
-- ambiguous mark's reconciliation, #600).
-- name: InFlightAttempt :one
SELECT attempt FROM notification_deliveries
WHERE org_id = $1 AND job_id = $2 AND fencing = $3 AND status = 'in_flight'
ORDER BY attempt DESC LIMIT 1;

-- ShareContactPoint takes the contact point's row FOR SHARE, as the insert of a job does (pulsus_flag_auth_job).
-- A transaction that inserts a job while it holds another job's row takes it first (#790): a contact point's save
-- holds the row and then updates the waiting jobs (HideAuthJobs).
-- name: ShareContactPoint :execrows
SELECT 1 FROM contact_points WHERE org_id = $1 AND id = $2 FOR SHARE;

-- LockDeliveryJob takes the job row's lock first, so the finalise locks in the claim's order:
-- the job row, then its attempt row.
-- name: LockDeliveryJob :execrows
SELECT 1 FROM delivery_jobs WHERE org_id = $1 AND id = $2 FOR UPDATE;

-- LockClaimedJob locks the claimed job row FOR UPDATE under the claim token (#602): the mark of a
-- job with a credential takes the row here, then checks the credential's margin, then marks
-- (BumpAttempt) under that lock, so no lock wait falls between the check and the mark. 0 rows:
-- the claim is no longer token's (the mark then writes nothing).
-- name: LockClaimedJob :execrows
SELECT 1 FROM delivery_jobs WHERE org_id = $1 AND id = $2 AND claim_token = $3 AND done_at IS NULL FOR UPDATE;

-- name: FinishAttempt :execrows
UPDATE notification_deliveries SET status = sqlc.arg(status), response_code = sqlc.narg(response_code),
  response_content_type = sqlc.narg(response_content_type), response_length = sqlc.narg(response_length),
  latency_ms = sqlc.narg(latency_ms), error = sqlc.narg(error), error_class = sqlc.narg(error_class),
  reason = coalesce(sqlc.narg(reason), reason)
WHERE org_id = sqlc.arg(org_id) AND job_id = sqlc.arg(job_id) AND attempt = sqlc.arg(attempt) AND status IN ('in_flight', 'unknown');

-- name: FinishDeliveryJob :execrows
UPDATE delivery_jobs SET status = sqlc.arg(status), done_at = now(), last_error = sqlc.narg(last_error), claim_expires_at = NULL,
  unknown_pending = false
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- NoteDeliveryJobError records why a claimed job waited, for the outcome trigger (#765).
-- name: NoteDeliveryJobError :exec
UPDATE delivery_jobs SET last_error = sqlc.narg(last_error)
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- RetryDeliveryJob makes the job due again after wait; a parked heartbeat job (#645) moves its
-- send_at and keeps its due_at (past its expires_at); a digest job (#633 §4.7) moves its
-- digest_due_at; a gated row (#703) its gate_due_at, never a finite due_at.
-- name: RetryDeliveryJob :execrows
UPDATE delivery_jobs SET
  due_at = CASE WHEN send_at IS NULL AND digest_due_at IS NULL AND gate_due_at IS NULL
    THEN now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) ELSE due_at END,
  gate_due_at = CASE WHEN gate_due_at IS NULL THEN NULL ELSE now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) END,
  send_at = CASE WHEN send_at IS NULL THEN NULL ELSE now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) END,
  digest_due_at = CASE WHEN digest_due_at IS NULL THEN NULL ELSE now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0) END,
  last_error = sqlc.narg(last_error), claim_expires_at = NULL, unknown_pending = false
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- HoldDeliveryJob (#616) defers a claimed job whose rule is paused, in the mark transaction that
-- read the rule FOR KEY SHARE: due again after wait, never later than its expires_at. Decided on
-- the database clock: a job at or past expires_at is not held (0 rows), and the worker expires it.
-- A digest job is held on digest_due_at (#633 §4.7), a gated row (#703) on gate_due_at; a held
-- send waits for its token the same way.
-- name: HoldDeliveryJob :execrows
UPDATE delivery_jobs SET
  due_at = CASE WHEN digest_due_at IS NULL AND gate_due_at IS NULL
    THEN least(now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0), expires_at) ELSE due_at END,
  gate_due_at = CASE WHEN gate_due_at IS NULL THEN NULL
    ELSE least(now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0), expires_at) END,
  digest_due_at = CASE WHEN digest_due_at IS NULL THEN NULL
    ELSE least(now() + make_interval(secs => sqlc.arg(wait_ms)::bigint / 1000.0), expires_at) END,
  last_error = sqlc.narg(last_error), claim_expires_at = NULL, unknown_pending = false
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL
  AND expires_at > now();

-- NewWaitsForToken is whether a job that isn't after_mute waits for the next token of a log with a limit of one: of the integration's if own is set, of its host's when host is not
-- ''. Which log a job waits for isn't recorded, but until when it does: the token that is there now, or comes back within a second, is meant only for one that is due by then.
-- name: NewWaitsForToken :one
SELECT EXISTS (SELECT 1 FROM delivery_jobs d WHERE d.org_id = sqlc.arg(org_id) AND NOT d.after_mute AND d.done_at IS NULL AND d.last_error = sqlc.arg(token)::text
  AND coalesce(d.gate_due_at, d.digest_due_at, d.due_at) <= clock_timestamp() + interval '1 second'
  AND (sqlc.arg(own)::boolean AND d.contact_point_id = sqlc.arg(contact_point_id) AND d.integration_uid = sqlc.arg(integration_uid)
    OR sqlc.arg(host)::text <> '' AND EXISTS (SELECT 1 FROM notify_integration_hosts h WHERE h.org_id = d.org_id AND h.contact_point_id = d.contact_point_id
      AND h.integration_uid = d.integration_uid AND h.host = sqlc.arg(host)::text)))::boolean;

-- SupersedeJob ends a claimed owner job refused at the send gate (#703): expired, with its own
-- last_error, which the outcome trigger does not count for health; fenced by the claim token.
-- name: SupersedeJob :execrows
UPDATE delivery_jobs SET status = 'expired', done_at = now(), claim_expires_at = NULL, unknown_pending = false,
  last_error = 'superseded: receiver changed'
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- name: ReleaseDeliveryJob :execrows
UPDATE delivery_jobs SET claim_expires_at = NULL
WHERE org_id = $1 AND id = $2 AND claim_token = $3 AND done_at IS NULL;

-- ContactPointLatest is the contact point's newest finished notification row since at (#615),
-- test sends, superseded decisions (#703) and a paused rule's expiry (#765) left out as in
-- DeliveryOutcomes: its reason and time;
-- the health reason when the reason is a refusal.
-- name: ContactPointLatest :one
SELECT coalesce(d.reason, '')::text AS reason, d.at FROM notification_deliveries d
LEFT JOIN delivery_jobs j ON j.org_id = d.org_id AND j.id = d.job_id
WHERE d.org_id = sqlc.arg(org_id) AND d.contact_point_id = sqlc.arg(contact_point_id)::uuid AND d.at >= sqlc.arg(at)
  AND d.status NOT IN ('in_flight', 'test') AND NOT coalesce(j.kind = 'test', false)
  AND NOT (d.status = 'expired' AND coalesce(d.reason, '') IN ('superseded', 'rule paused'))
ORDER BY d.at DESC LIMIT 1;

-- DeliveryOutcomes is the one contact-point health query (T16-016, #580 code review r1, r2): the rows
-- since at by contact point, final status (in_flight excluded) and whether they belong to a test
-- send (a test row, or any row of a kind=test job, such as the expiry of an unsent test), with the
-- newest row's time; one contact point, or every one when contact_point_id is NULL. A row whose job
-- was already pruned counts as a notification unless its status is test. A job superseded at the
-- send gate (#703, the T16-038 exception) has no health outcome: its decision row is left out, as is
-- the expiry of a message held for a paused rule (#765). A row that says the receiver was never
-- contacted (expired; or failed or retrying before a mark, or refused before the wire) is not a try:
-- it is unsent, left out once its message has a try, and only the message's newest one counts.
-- name: DeliveryOutcomes :many
SELECT d.contact_point_id::uuid AS contact_point_id, d.status,
  (d.status = 'test' OR coalesce(j.kind = 'test', false))::bool AS test,
  count(*)::bigint AS n, max(d.at)::timestamptz AS last_at, (count(*) FILTER (WHERE u.unsent))::bigint AS unsent
FROM notification_deliveries d
LEFT JOIN delivery_jobs j ON j.org_id = d.org_id AND j.id = d.job_id
CROSS JOIN LATERAL (SELECT d.status = 'expired' OR (d.status IN ('failed', 'retrying')
  AND (d.attempt = 0 OR coalesce(d.error_class, '') = 'not_sent')) AS unsent) u
WHERE d.org_id = sqlc.arg(org_id) AND d.at >= sqlc.arg(at) AND d.status <> 'in_flight' AND d.contact_point_id IS NOT NULL
  AND NOT (d.status = 'expired' AND coalesce(d.reason, '') IN ('superseded', 'rule paused'))
  AND (sqlc.narg(contact_point_id)::uuid IS NULL OR d.contact_point_id = sqlc.narg(contact_point_id)::uuid)
  AND NOT (u.unsent AND EXISTS (SELECT 1 FROM notification_deliveries t
    WHERE t.org_id = d.org_id AND t.job_id = d.job_id AND t.id <> d.id
      AND ((t.attempt >= 1 AND t.status <> 'expired' AND coalesce(t.error_class, '') <> 'not_sent')
        OR (t.status IN ('expired', 'failed', 'retrying') AND (t.at, t.id) > (d.at, d.id)))))
GROUP BY 1, 2, 3;

-- name: ContactPointByID :one
SELECT id, uid, name, integrations::text AS integrations, delivery::text AS delivery, is_default, is_fallback, version,
  managed_by, created_at, updated_at, deleted_at, COALESCE(templates::text, '')::text AS templates
FROM contact_points WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL;

-- name: InsertContactPoint :exec
INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, is_default, is_fallback, version, managed_by,
  created_at, updated_at, templates)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(uid), sqlc.arg(name), sqlc.arg(integrations)::jsonb, sqlc.arg(delivery)::jsonb,
  sqlc.arg(is_default), sqlc.arg(is_fallback), sqlc.arg(version), sqlc.narg(managed_by), sqlc.arg(created_at), sqlc.arg(updated_at),
  sqlc.narg(templates)::jsonb);

-- SetContactPointHeartbeat flags a contact point as the heartbeat point (the itests' seeding; a
-- separate statement so seeding an older schema never names the column).
-- name: SetContactPointHeartbeat :exec
UPDATE contact_points SET is_heartbeat = true WHERE org_id = $1 AND id = $2;

-- name: DeliveryJobsStats :one
SELECT count(*)::bigint AS pending, min(coalesce(gate_due_at, digest_due_at, send_at, due_at))::timestamptz AS oldest_due
FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL;

-- name: PruneDeliveryJobs :execrows
DELETE FROM delivery_jobs x WHERE x.org_id = sqlc.arg(org_id)::uuid AND x.id IN (
  SELECT d.id FROM delivery_jobs d WHERE d.org_id = sqlc.arg(org_id)::uuid AND d.done_at < now() - make_interval(secs => sqlc.arg(keep_s)::bigint)
  LIMIT 10000);

-- RefreshDeliveryDeferral moves the job's redaction_unavailable decision row to now (#604 §4);
-- 0 rows means it has none yet.
-- name: RefreshDeliveryDeferral :execrows
UPDATE notification_deliveries SET at = now(), error = sqlc.arg(error)
WHERE org_id = sqlc.arg(org_id) AND job_id = sqlc.arg(job_id) AND attempt = 0 AND status = 'retrying'
  AND error_class = 'redaction_unavailable';

-- name: RecoverDeliveryDeferral :execrows
UPDATE notification_deliveries SET error = sqlc.arg(error)
WHERE org_id = sqlc.arg(org_id) AND job_id = sqlc.arg(job_id) AND attempt = 0 AND status = 'retrying'
  AND error_class = 'redaction_unavailable';

-- DeliveryJobForPreview is a job as the notification preview reads it (#709): read only, its
-- stored payload and body hash (the body's bytes only for its size).
-- name: DeliveryJobForPreview :one
SELECT id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind, payload::text AS payload,
  octet_length(body)::bigint AS body_size, body_hash, template_fallback, (body IS NOT NULL)::boolean AS has_body
FROM delivery_jobs WHERE org_id = $1 AND id = $2;

-- The send order of ordered integrations (#754). LockOrderLane serialises the marks of one order
-- lane (the organisation and the lane's key) until COMMIT.
-- name: LockOrderLane :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.order:' || sqlc.arg(org_id)::uuid::text || ':' || encode(sqlc.arg(order_key)::bytea, 'hex'), 0));

-- OrderLaneState is what a job's mark needs of its lane: whether a newer job exists (in any
-- status) and whether one was delivered, and the latest claim expiry of an earlier and of a newer
-- job still in flight (claimed, claim live).
-- name: OrderLaneState :one
SELECT EXISTS (SELECT 1 FROM delivery_jobs n WHERE n.org_id = sqlc.arg(org_id) AND n.order_key = sqlc.arg(order_key)
    AND n.order_seq > sqlc.arg(order_seq))::boolean AS newer,
  (SELECT max(p.claim_expires_at) FROM delivery_jobs p WHERE p.org_id = sqlc.arg(org_id) AND p.order_key = sqlc.arg(order_key)
    AND p.order_seq < sqlc.arg(order_seq) AND p.done_at IS NULL AND p.claim_expires_at > now())::timestamptz AS in_flight_until,
  EXISTS (SELECT 1 FROM delivery_jobs n WHERE n.org_id = sqlc.arg(org_id) AND n.order_key = sqlc.arg(order_key)
    AND n.order_seq > sqlc.arg(order_seq) AND n.status = 'delivered')::boolean AS newer_delivered,
  (SELECT max(n.claim_expires_at) FROM delivery_jobs n WHERE n.org_id = sqlc.arg(org_id) AND n.order_key = sqlc.arg(order_key)
    AND n.order_seq > sqlc.arg(order_seq) AND n.done_at IS NULL AND n.claim_expires_at > now())::timestamptz AS newer_in_flight_until,
  now()::timestamptz AS db_now;

-- PreviousInLane is the newest job before order_seq in the lane, as a newer one's freeze reads it
-- (#772). carries: its alerts may be taken over: it is unfinished and not stuck (last_error stuck), or a
-- newer one superseded it. A failed job is read past when the receiver did not refuse its body, which may
-- be for the alerts taken over themselves: its credential request failed, so nothing was sent, or it
-- used up its attempts and the last one is one that notify.Classify retries. passed names the alerts
-- that fire in the jobs read past, as [key, state]: an earlier end of one is out of date.
-- A refused job and its own part (#790, payload alone) share an order_seq. The refused one is never read: its
-- own part stands for it, so when that is read past, the job before both is next. An own part is never
-- frozen here: it took over nothing, so the walk goes on to the jobs before it. (Not as NOT EXISTS: the
-- planner may hash that, and then reads the payload of every job of the organisation.) An older worker may have
-- stored an own part without alone: created_at then says that it is read, not the refused one.
-- name: PreviousInLane :one
SELECT q.order_seq, q.carries, (q.body IS NOT NULL AND q.payload->'alone' IS DISTINCT FROM 'true'::jsonb)::boolean AS frozen,
  CASE WHEN q.carries THEN coalesce(q.payload->'alerts', '[]')::text ELSE '[]' END AS alerts,
  coalesce(q.payload->'took', '[]')::text AS took, q.created_at,
  CASE WHEN q.carries THEN coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_array(a->'key', a->'labels'->'pulsus_state'))
    FROM delivery_jobs s, jsonb_array_elements(CASE jsonb_typeof(s.payload->'alerts') WHEN 'array' THEN s.payload->'alerts' ELSE '[]' END) a
    WHERE s.org_id = q.org_id AND s.order_key = q.order_key AND s.order_seq > q.order_seq AND s.order_seq < sqlc.arg(order_seq)
      AND a->>'status' = 'firing'), '[]')::text
    ELSE '[]' END AS passed
FROM (SELECT p.*, coalesce((p.done_at IS NULL AND p.last_error IS DISTINCT FROM sqlc.arg(stuck)::text)
    OR p.last_error = 'superseded: newer notification', false)::boolean AS carries
  FROM delivery_jobs p WHERE p.org_id = sqlc.arg(org_id) AND p.order_key = sqlc.arg(order_key) AND p.order_seq < sqlc.arg(order_seq)
    AND NOT (p.status = 'failed' AND (coalesce(p.last_error LIKE 'send failed: token endpoint %', false)
      OR (p.attempt - p.lost_resends - p.not_sent_attempts >= p.max_attempts
        AND EXISTS (SELECT 1 FROM notification_deliveries a WHERE a.org_id = p.org_id AND a.job_id = p.id AND a.attempt = p.attempt
          AND (a.error_class IN ('timeout', 'dns', 'connect_refused', 'connection_reset', 'canceled')
            OR (a.error_class = 'http_status' AND (a.response_code IN (408, 425, 429) OR a.response_code BETWEEN 500 AND 599
              OR (a.response_code = 401 AND a.error LIKE '%(token_rejected)')))
            OR (a.error_class = 'smtp_reply' AND a.response_code BETWEEN 400 AND 499))))))
    AND (p.status <> 'failed' OR (SELECT true FROM delivery_jobs o WHERE o.org_id = p.org_id AND o.order_key = p.order_key
      AND o.order_seq = p.order_seq AND o.id <> p.id AND o.payload->'alone' = 'true'::jsonb LIMIT 1) IS NULL)
  ORDER BY p.order_seq DESC, p.created_at DESC LIMIT 1) q;

-- The one rule of the order (ADR-0086 §10), for a message of the groups with the lanes, under the locks of those lanes. A digest's member has its place in the group's order as seq.

-- GroupsInFlight is until when another message of the groups is being sent to the integration (NULL: none is): in a lane, if lanes are given, or in a digest.
-- name: GroupsInFlight :one
SELECT greatest(
  (SELECT max(j.claim_expires_at) FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.order_key = ANY(sqlc.arg(lanes)::bytea[]) AND j.done_at IS NULL
    AND j.claim_expires_at > now() AND j.id <> sqlc.arg(id)),
  (SELECT max(j.claim_expires_at) FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.contact_point_id = sqlc.arg(contact_point_id) AND j.integration_uid = sqlc.arg(integration_uid)
    AND j.order_key IS NULL AND j.done_at IS NULL AND j.claim_expires_at > now() AND j.id <> sqlc.arg(id)
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(j.payload#>'{digest,members}') v WHERE v->>'groupKey' = ANY(sqlc.arg(groups)::text[]))))::timestamptz AS until,
  now()::timestamptz AS db_now;

-- SentAfter is what was delivered to the integration of each of the groups, by messages after the place after: in its lane, if lanes are given, and in digests that
-- were delivered since since; and with waiting also what still waits to be in the lanes (the digests that wait can be large, and many). A digest's body has the first members only (sent),
-- read once for each digest. fires are the alerts that fire by it, carried
-- those that go on though it doesn't tell them.
-- name: SentAfter :many
WITH u AS (SELECT * FROM ROWS FROM (unnest(sqlc.arg(groups)::text[]), unnest(sqlc.arg(afters)::bigint[]), unnest(sqlc.arg(lanes)::bytea[])) AS u(grp, after, lane)),
x AS (SELECT u.grp, j.order_seq AS seq, j.payload AS v, j.done_at IS NULL AS waits FROM u JOIN delivery_jobs j ON j.org_id = sqlc.arg(org_id) AND j.order_key = u.lane AND j.order_seq > u.after
    AND (j.status = 'delivered' OR sqlc.arg(waiting)::boolean AND j.done_at IS NULL)
  UNION ALL
  SELECT u.grp, (e.v->>'seq')::bigint, e.v, false FROM delivery_jobs j CROSS JOIN LATERAL (SELECT nullif((j.payload#>>'{digest,sent}')::bigint, 0) AS sent OFFSET 0) b
    CROSS JOIN LATERAL jsonb_array_elements(j.payload#>'{digest,members}') WITH ORDINALITY AS e(v, i)
    JOIN u ON u.grp = e.v->>'groupKey' AND (e.v->>'seq')::bigint > u.after
  WHERE j.org_id = sqlc.arg(org_id) AND j.contact_point_id = sqlc.arg(contact_point_id) AND j.integration_uid = sqlc.arg(integration_uid) AND j.order_key IS NULL
    AND j.done_at > sqlc.arg(since) AND j.status = 'delivered' AND e.i <= coalesce(b.sent, e.i))
SELECT x.grp::text AS grp, x.seq::bigint AS seq, x.waits::boolean AS waits,
  coalesce((SELECT jsonb_agg(jsonb_build_object('key', a->'key', 'state', a#>'{labels,pulsus_state}', 'startsAt', a->'startsAt'))
    FROM jsonb_array_elements(CASE jsonb_typeof(x.v->'alerts') WHEN 'array' THEN x.v->'alerts' ELSE '[]' END) a WHERE a->>'status' = 'firing'), '[]')::text AS fires,
  coalesce(x.v->'carried', '[]')::text AS carried
FROM x;

-- DefaultStatementTimeout ends SetStatementTimeout.
-- name: DefaultStatementTimeout :exec
SET LOCAL statement_timeout TO DEFAULT;

-- SupersedeByNewer ends a claimed job a newer notification of its order lane supersedes (#754):
-- expired, never sent, with its own last_error, which the outcome trigger does not count for
-- health; fenced by the claim token. So ends one, too, that has old news (ADR-0086 §10); what is left of it goes on as a new job.
-- name: SupersedeByNewer :execrows
UPDATE delivery_jobs SET status = 'expired', done_at = now(), claim_expires_at = NULL, unknown_pending = false,
  last_error = 'superseded: newer notification'
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND claim_token = sqlc.arg(token) AND done_at IS NULL;

-- The ticket of an alert group (#757, ADR-0088). LockTicket serialises the marks of one ticket until
-- COMMIT, whether or not it has a row: messages without an order lane may be marked at the same moment.
-- name: LockTicket :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.ticket:' || sqlc.arg(org_id)::uuid::text || ':' || encode(sqlc.arg(ticket_key)::bytea, 'hex'), 0));

-- name: TicketForMark :one
SELECT external_id, external_key, create_at FROM notify_tickets WHERE org_id = $1 AND ticket_key = $2 FOR UPDATE;

-- TicketClock is the clock that a stamp is compared with, read after the locks.
-- name: TicketClock :one
SELECT clock_timestamp()::timestamptz AS t;

-- StampTicket records that a create is about to be sent; it opens a closed ticket again.
-- name: StampTicket :one
INSERT INTO notify_tickets AS n (org_id, ticket_key, contact_point_id, integration_uid, create_at)
VALUES ($1, $2, $3, $4, clock_timestamp())
ON CONFLICT (org_id, ticket_key) DO UPDATE SET create_at = clock_timestamp(), closed_at = NULL, updated_at = now()
RETURNING create_at::timestamptz AS create_at;

-- FinishTicket records what a send learnt. was and stamp are create_at before and after its mark: only
-- while the row still has stamp does the send decide about the create and the end; a newer stamp is
-- another send's. An id always replaces the one before.
-- name: FinishTicket :exec
UPDATE notify_tickets SET
  external_id = coalesce(sqlc.narg(external_id), external_id),
  external_key = CASE WHEN sqlc.narg(external_id)::text IS NULL THEN external_key ELSE sqlc.narg(external_key) END,
  create_at = CASE WHEN create_at IS DISTINCT FROM sqlc.narg(stamp)::timestamptz THEN create_at
    WHEN sqlc.arg(settled)::boolean THEN NULL
    WHEN sqlc.arg(unsearched)::boolean THEN sqlc.narg(was)::timestamptz ELSE create_at END,
  closed_at = CASE WHEN sqlc.arg(closed)::boolean AND create_at IS NOT DISTINCT FROM sqlc.narg(stamp)::timestamptz THEN now() ELSE closed_at END,
  updated_at = now()
WHERE org_id = sqlc.arg(org_id) AND ticket_key = sqlc.arg(ticket_key);

-- name: PruneTickets :execrows
DELETE FROM notify_tickets WHERE org_id = $1 AND (closed_at < now() - interval '30 days' OR updated_at < now() - interval '400 days');
