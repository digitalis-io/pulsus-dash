-- The secret store (#571, T11 §4.7, T18-019). Every query names org_id = $1 explicitly (T11-002)
-- in addition to the row-level security policies. No query crosses organisations.

-- name: SecretByOwner :one
SELECT id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, last4, rotated_at
FROM secrets WHERE org_id = $1 AND owner_table = $2 AND owner_id = $3 AND field = $4;

-- name: SecretByID :one
SELECT id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, last4, rotated_at
FROM secrets WHERE org_id = $1 AND id = $2;

-- name: SecretsByOwner :many
SELECT id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, last4, rotated_at
FROM secrets WHERE org_id = $1 AND owner_table = $2 AND owner_id = $3 ORDER BY field;

-- name: LockSecretSlot :exec
SELECT pg_advisory_xact_lock(sqlc.arg(key)::bigint);

-- name: UpsertSecret :one
-- An inline secret; a replace keeps the existing id. inserted is true for a new row.
INSERT INTO secrets (org_id, id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, last4, rotated_at)
VALUES ($1, $2, 'inline', $3, $4, $5, $6, $7, $8, $9, sqlc.narg(last4), $10)
ON CONFLICT (org_id, owner_table, owner_id, field) DO UPDATE SET ciphertext = EXCLUDED.ciphertext,
  nonce = EXCLUDED.nonce, dek_id = EXCLUDED.dek_id, aad = EXCLUDED.aad, last4 = EXCLUDED.last4,
  rotated_at = EXCLUDED.rotated_at
RETURNING id, (xmax = 0)::boolean AS inserted;

-- name: DeleteSecret :execrows
DELETE FROM secrets WHERE org_id = $1 AND id = $2;

-- name: ActiveDataKey :one
SELECT id, wrapped_dek, kek_ref, created_at, retired_at FROM data_keys WHERE org_id = $1 AND retired_at IS NULL;

-- name: DataKey :one
SELECT id, wrapped_dek, kek_ref, created_at, retired_at FROM data_keys WHERE org_id = $1 AND id = $2;

-- name: DataKeyForUpdate :one
SELECT id, wrapped_dek, kek_ref, created_at, retired_at FROM data_keys WHERE org_id = $1 AND id = $2 FOR UPDATE;

-- name: InsertDataKey :execrows
INSERT INTO data_keys (org_id, id, wrapped_dek, kek_ref, created_at) VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (org_id) WHERE retired_at IS NULL DO NOTHING;

-- name: RetireDataKey :exec
UPDATE data_keys SET retired_at = now() WHERE org_id = $1 AND id = $2 AND retired_at IS NULL;

-- name: InsertSecretIfAbsent :many
-- An organisation's system key (#576): inserted only when its slot is empty, so concurrent first
-- uses keep one value; no row returned means another writer's value is kept.
INSERT INTO secrets (org_id, id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, rotated_at)
VALUES ($1, $2, 'inline', $3, $4, $5, $6, $7, $8, $9, $10)
ON CONFLICT (org_id, owner_table, owner_id, field) DO NOTHING
RETURNING id;
