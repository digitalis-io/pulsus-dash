-- The push integration's subscription state (#662, T16 §4.9). Every query names org_id = $1
-- explicitly (T11-002) in addition to the row-level security policies.

-- name: NextPushSendSeq :one
SELECT nextval('push_send_seq')::bigint;

-- name: SecretVersion :one
SELECT rotated_at FROM secrets WHERE org_id = $1 AND id = $2;

-- name: PushGone :one
SELECT EXISTS (SELECT 1 FROM push_subscription_state WHERE org_id = $1 AND contact_point_id = $2 AND integration_uid = $3
  AND state = 'gone' AND endpoint_ref = $4 AND endpoint_rotated_at = $5)::boolean;

-- RecordPushOutcome writes the outcome only while the endpoint version is current (the secret's
-- ref and rotated_at, locked FOR SHARE so a replacement in flight is waited for and re-checked),
-- and over a stored row only of another version or of a smaller send sequence.
-- name: RecordPushOutcome :execrows
WITH v AS (SELECT 1 FROM secrets WHERE secrets.org_id = sqlc.arg(org_id) AND secrets.id = sqlc.arg(endpoint_ref)
  AND secrets.rotated_at = sqlc.arg(endpoint_rotated_at) FOR SHARE)
INSERT INTO push_subscription_state AS t (org_id, contact_point_id, integration_uid, endpoint_ref, endpoint_rotated_at, send_seq,
  job_id, attempt, state, status)
SELECT sqlc.arg(org_id), sqlc.arg(contact_point_id), sqlc.arg(integration_uid), sqlc.arg(endpoint_ref), sqlc.arg(endpoint_rotated_at),
  sqlc.arg(send_seq), sqlc.arg(job_id), sqlc.arg(attempt), sqlc.arg(state), sqlc.arg(status) FROM v
ON CONFLICT (org_id, contact_point_id, integration_uid) DO UPDATE SET endpoint_ref = EXCLUDED.endpoint_ref,
  endpoint_rotated_at = EXCLUDED.endpoint_rotated_at, send_seq = EXCLUDED.send_seq, job_id = EXCLUDED.job_id,
  attempt = EXCLUDED.attempt, state = EXCLUDED.state, status = EXCLUDED.status
WHERE (t.endpoint_ref, t.endpoint_rotated_at) IS DISTINCT FROM (EXCLUDED.endpoint_ref, EXCLUDED.endpoint_rotated_at)
  OR EXCLUDED.send_seq > t.send_seq;
