-- The secret store (#571, T11 §4.7, T18-019). Every query names org_id = $1 explicitly (T11-002)
-- in addition to the row-level security policies. No query crosses organisations, except the two
-- functions near the end, which only pulsus_maint may execute (#603).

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
-- For a re-wrap (#603). NO KEY: a concurrent secret write, whose foreign key takes FOR KEY SHARE on
-- this row, is not blocked.
SELECT id, wrapped_dek, kek_ref, created_at, retired_at FROM data_keys WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE;

-- name: InsertDataKey :execrows
INSERT INTO data_keys (org_id, id, wrapped_dek, kek_ref, created_at) VALUES ($1, $2, $3, $4, $5)
ON CONFLICT (org_id) WHERE retired_at IS NULL DO NOTHING;

-- name: RetireDataKey :exec
UPDATE data_keys SET retired_at = now() WHERE org_id = $1 AND id = $2 AND retired_at IS NULL;

-- name: RewrapDataKey :execrows
-- A compare-and-set on the KEK: the wrapped key and the id of the KEK that wraps it change together.
UPDATE data_keys SET wrapped_dek = sqlc.arg(wrapped_dek), kek_ref = sqlc.arg(to_kek)
WHERE org_id = $1 AND id = $2 AND kek_ref = sqlc.arg(from_kek);

-- name: InsertSecretIfAbsent :many
-- An organisation's system key (#576): inserted only when its slot is empty, so concurrent first
-- uses keep one value; no row returned means another writer's value is kept.
INSERT INTO secrets (org_id, id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, rotated_at)
VALUES ($1, $2, 'inline', $3, $4, $5, $6, $7, $8, $9, $10)
ON CONFLICT (org_id, owner_table, owner_id, field) DO NOTHING
RETURNING id;

-- name: ScanDataKeys :many
SELECT k.org_id::uuid AS org_id, k.id::uuid AS id, k.kek_ref::text AS kek_ref
FROM public.secrets_data_keys(sqlc.narg(after_org)::uuid, sqlc.narg(after_id)::uuid, sqlc.arg(lim)::int) k;

-- name: KEKCensus :many
SELECT c.kek_ref::text AS kek_ref, c.n::bigint AS n FROM public.secrets_kek_census() c;

-- name: InRecovery :one
-- Whether the connection reaches a standby, which may lack committed data keys.
SELECT pg_catalog.pg_is_in_recovery()::boolean AS in_recovery;

-- name: AdvisoryXactLockHeld :one
-- Whether some transaction of this database holds the advisory lock (hi, lo).
SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
  AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
  AND l.classid::bigint = sqlc.arg(hi)::bigint AND l.objid::bigint = sqlc.arg(lo)::bigint)::boolean AS held;

-- name: ClearStatsSnapshot :exec
-- Within a transaction pg_stat_activity repeats its first answer; this makes the next one current.
SELECT pg_catalog.pg_stat_clear_snapshot();

-- name: OpenTransactions :many
-- The transactions open now in the other sessions of this database, of every role: each holds an
-- exclusive lock on its own virtual transaction id from its start to its end. Any role may read
-- pg_locks, and pid, datname and usename of pg_stat_activity. A session without a user (autovacuum)
-- writes no data key.
SELECT l.virtualxid::text AS vxid, l.pid::int AS pid, coalesce(a.usename::text, a.usesysid::text)::text AS role
FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
WHERE l.locktype = 'virtualxid' AND l.mode = 'ExclusiveLock' AND l.granted
  AND a.datname = pg_catalog.current_database() AND a.usesysid IS NOT NULL AND l.pid <> pg_catalog.pg_backend_pid()
ORDER BY l.pid;

-- name: HeldVirtualXIDs :many
-- Those of the given virtual transaction ids whose transactions have not ended.
SELECT DISTINCT l.virtualxid::text AS vxid FROM pg_catalog.pg_locks l
WHERE l.locktype = 'virtualxid' AND l.mode = 'ExclusiveLock' AND l.granted AND l.virtualxid = ANY (sqlc.arg(vxids)::text[]);

-- name: PreparedTransactions :many
-- The prepared transactions of this database. Preparing releases the virtual transaction id, but the
-- transaction's rows are not committed.
SELECT p.gid::text AS gid, p.owner::text AS role FROM pg_catalog.pg_prepared_xacts p
WHERE p.database = pg_catalog.current_database() ORDER BY p.prepared;
