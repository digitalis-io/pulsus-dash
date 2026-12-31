-- The schema-52 claim (queries/delivery.sql ClaimDeliveryJobs before after_mute, ADR-0098), with positional parameters
-- ($1 worker, $2 org, $3 latest kinds, $4 pass ms, $5 n): a worker of the release before.
WITH a AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost, coalesce(d.send_at, d.due_at) AS eff FROM delivery_jobs d
  WHERE d.org_id = $2 AND d.done_at IS NULL AND coalesce(d.send_at, d.due_at) <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
    AND (d.order_key IS NULL OR d.integration_kind = ANY($3::text[])
      OR (SELECT true FROM delivery_jobs p WHERE p.org_id = d.org_id AND p.order_key = d.order_key AND p.order_seq < d.order_seq
          AND p.done_at IS NULL AND least(p.due_at, p.gate_due_at) <= now() + make_interval(secs => $4::bigint / 1000.0)
        ORDER BY p.order_seq DESC LIMIT 1) IS NULL)
  ORDER BY coalesce(d.send_at, d.due_at) LIMIT $5::int FOR UPDATE SKIP LOCKED),
b AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost, d.digest_due_at AS eff FROM delivery_jobs d
  WHERE d.org_id = $2 AND d.done_at IS NULL AND d.digest_due_at <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
  ORDER BY d.digest_due_at LIMIT $5::int FOR UPDATE SKIP LOCKED),
g AS (SELECT d.id, (d.claim_expires_at IS NOT NULL) AS lost, d.gate_due_at AS eff FROM delivery_jobs d
  WHERE d.org_id = $2 AND d.done_at IS NULL AND d.gate_due_at <= now()
    AND (d.claim_expires_at IS NULL OR d.claim_expires_at <= now())
    AND (d.order_key IS NULL OR d.integration_kind = ANY($3::text[])
      OR (SELECT true FROM delivery_jobs p WHERE p.org_id = d.org_id AND p.order_key = d.order_key AND p.order_seq < d.order_seq
          AND p.done_at IS NULL AND least(p.due_at, p.gate_due_at) <= now() + make_interval(secs => $4::bigint / 1000.0)
        ORDER BY p.order_seq DESC LIMIT 1) IS NULL)
  ORDER BY d.gate_due_at LIMIT $5::int FOR UPDATE SKIP LOCKED),
c AS (SELECT u.id, u.lost FROM (SELECT id, lost, eff FROM a UNION ALL SELECT id, lost, eff FROM b UNION ALL SELECT id, lost, eff FROM g) u ORDER BY u.eff LIMIT $5::int)
UPDATE delivery_jobs j SET claimed_by = $1::uuid, claim_token = j.claim_token + 1,
  claim_expires_at = now() + make_interval(secs => 3 * j.timeout_ms / 1000.0 + 10),
  expires_at = least(CASE WHEN j.expires_at = 'infinity' AND j.digest_lifetime IS NOT NULL THEN now() + j.digest_lifetime ELSE j.expires_at END,
    j.gate_expires_at)
FROM c WHERE j.org_id = $2 AND j.id = c.id
RETURNING j.id, j.idem_key, j.contact_point_id, j.integration_uid, j.integration_idx, j.integration_kind, j.kind, j.due_at, j.attempt,
  j.max_attempts, j.lost_resends, j.timeout_ms, j.expires_at, j.body, j.body_hash, j.claim_token, j.fencing,
  j.payload::text AS payload, j.created_at, j.unknown_pending, c.lost::boolean AS lost, j.send_at,
  clock_timestamp()::timestamptz AS db_now, j.lineage_id, (j.gate_due_at IS NOT NULL)::boolean AS gated,
  j.token_attempts, j.not_sent_attempts, j.receiver_unknown, j.order_key, j.order_seq,
  coalesce(j.last_error, '')::text AS last_error
