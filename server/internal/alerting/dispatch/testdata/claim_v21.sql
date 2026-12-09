-- The schema-21 claim (queries/delivery.sql ClaimDeliveryJobs as #645 left it, before #633), with
-- positional parameters ($1 worker, $2 org, $3 n): an older worker's claim, which selects every
-- job due by coalesce(send_at, due_at).
WITH c AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost FROM delivery_jobs d
  WHERE d.org_id = $2 AND d.done_at IS NULL AND coalesce(d.send_at, d.due_at) <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
  ORDER BY coalesce(d.send_at, d.due_at) LIMIT $3::int FOR UPDATE SKIP LOCKED)
UPDATE delivery_jobs j SET claimed_by = $1::uuid, claim_token = j.claim_token + 1,
  claim_expires_at = now() + make_interval(secs => 3 * j.timeout_ms / 1000.0 + 10)
FROM c WHERE j.org_id = $2 AND j.id = c.id
RETURNING j.id, j.idem_key, j.contact_point_id, j.integration_uid, j.integration_idx, j.integration_kind, j.kind, j.due_at, j.attempt,
  j.max_attempts, j.lost_resends, j.timeout_ms, j.expires_at, j.body, j.body_hash, j.claim_token, j.fencing,
  j.payload::text AS payload, j.created_at, j.unknown_pending, c.lost::boolean AS lost, j.send_at,
  clock_timestamp()::timestamptz AS db_now;
