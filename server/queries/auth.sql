-- Local users, known browsers and the counters of failed sign-ins (#60, T11 §4.2). Every query names org_id
-- explicitly (T11-002): on these tables the owner, as whom the users commands connect, passes row-level security.
-- Password hashes and sessions are reached only through the auth_* functions (T11-027, internal/store/auth.go).
-- Lock order: the organisation's lock of changes to users, counters by key, users by id, user_passwords, sessions, known_devices, audit chain.

-- name: SignInSince :one
SELECT sign_in_since FROM install_state;

-- name: AuthClock :one
SELECT clock_timestamp()::timestamptz AS now;

-- name: ListUsers :many
SELECT id, email, display_name, role, active, etag, created_at, last_sign_in_at FROM users WHERE org_id = $1 ORDER BY email;

-- UserNames is for answers that mention users and service accounts by id; a disabled one is still there.
-- name: UserNames :many
SELECT id, display_name FROM users WHERE users.org_id = $1 AND id = ANY(sqlc.arg(ids)::uuid[])
UNION ALL SELECT a.id, a.name FROM service_accounts a WHERE a.org_id = $1 AND a.id = ANY(sqlc.arg(ids)::uuid[]);

-- name: UserByEmail :one
SELECT id, email, display_name, role, active, etag, created_at, last_sign_in_at FROM users WHERE org_id = $1 AND email = $2;

-- name: UserForUpdate :one
SELECT id, email, display_name, role, active, etag, created_at, last_sign_in_at FROM users WHERE org_id = $1 AND id = $2
FOR NO KEY UPDATE;

-- name: InsertUser :exec
INSERT INTO users (org_id, id, email, display_name, role) VALUES ($1, $2, $3, $4, $5);

-- LockUserChanges lets one administrator's change of users go on at a time: a transaction-scoped advisory lock on
-- 'pulsus.users:' ‖ org. Row locks alone let several of them deadlock, as each may be the target of another.
-- name: LockUserChanges :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.users:' || sqlc.arg(org_id)::uuid::text, 0));

-- LockActiveAdmins holds the row of every active administrator until COMMIT, so that two of them can't demote or
-- disable each other at the same time.
-- name: LockActiveAdmins :many
SELECT id FROM users WHERE org_id = $1 AND role = 'admin' AND active ORDER BY id FOR UPDATE;

-- name: HasActiveAdmin :one
SELECT EXISTS (SELECT 1 FROM users WHERE org_id = $1 AND role = 'admin' AND active)::boolean AS found;

-- name: UpdateUser :execrows
UPDATE users SET display_name = $3, role = $4, active = $5, etag = etag + 1 WHERE org_id = $1 AND id = $2;

-- TouchUser marks a user as changed whose password was replaced, so that who read them before finds out.
-- name: TouchUser :exec
UPDATE users SET etag = etag + 1 WHERE org_id = $1 AND id = $2;

-- LockSignInKeys comes before the counters' rows, in the order of the keys, for whoever makes or changes them: transaction-scoped advisory locks on
-- 'pulsus.signin:' ‖ org ‖ ':' ‖ key. The rows alone don't keep an order, since a success deletes some of them: who waited for one of those would make it
-- anew while holding the later ones. ClearAccountFailures needs none: it makes no row, and takes those it finds in the same order.
-- name: LockSignInKeys :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.signin:' || sqlc.arg(org_id)::uuid::text || ':' || encode(x.k, 'hex'), 0))
FROM (SELECT unnest(sqlc.arg(keys)::bytea[]) AS k ORDER BY 1) AS x;

-- InsertSignInFailures makes missing counters at zero; account is null for an address's.
-- name: InsertSignInFailures :exec
INSERT INTO sign_in_failures (org_id, key, account, failures, first_at, next_at)
SELECT sqlc.arg(org_id)::uuid, k, a, 0, clock_timestamp(), clock_timestamp()
FROM ROWS FROM (unnest(sqlc.arg(keys)::bytea[]), unnest(sqlc.arg(accounts)::bytea[])) AS u(k, a) ORDER BY k
ON CONFLICT (org_id, key) DO NOTHING;

-- LockSignInFailures holds the counters until COMMIT, in the order of the keys, so that attempts at the same
-- time count one after another.
-- name: LockSignInFailures :many
SELECT key, failures, first_at, next_at FROM sign_in_failures
WHERE org_id = $1 AND key = ANY (sqlc.arg(keys)::bytea[]) ORDER BY key FOR UPDATE;

-- name: SaveSignInFailure :exec
UPDATE sign_in_failures SET failures = $3, first_at = $4, next_at = $5 WHERE org_id = $1 AND key = $2;

-- name: DeleteSignInFailure :exec
DELETE FROM sign_in_failures WHERE org_id = $1 AND key = $2;

-- name: ClearAccountFailures :exec
WITH k AS MATERIALIZED (SELECT f.key FROM sign_in_failures f WHERE f.org_id = $1 AND f.account = $2 ORDER BY f.key FOR UPDATE)
DELETE FROM sign_in_failures d WHERE d.org_id = $1 AND d.key IN (SELECT k.key FROM k);

-- name: KnownDevice :one
SELECT EXISTS (SELECT 1 FROM known_devices WHERE org_id = $1 AND user_id = $2 AND device_hash = $3
  AND last_used_at > now() - interval '180 days')::boolean AS found;

-- IssuedDevice says whether this server gave the device's cookie to anyone in the organisation.
-- name: IssuedDevice :one
SELECT EXISTS (SELECT 1 FROM known_devices WHERE org_id = $1 AND device_hash = $2)::boolean AS found;

-- name: SaveKnownDevice :exec
INSERT INTO known_devices (org_id, user_id, device_hash, last_used_at) VALUES ($1, $2, $3, now())
ON CONFLICT (org_id, user_id, device_hash) DO UPDATE SET last_used_at = now();

-- name: ForgetDevices :exec
DELETE FROM known_devices WHERE org_id = $1 AND user_id = $2;

-- LiveMembers is the live processes with what sign-in asks of them. A stamp in stats that isn't a number reads as none.
-- name: LiveMembers :many
SELECT name, version, capabilities, coalesce(stats->>'kekPrimary', '')::text AS kek_primary, coalesce(stats->>'publicURL', '')::text AS public_url,
       ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(stats->'kekExtra') = 'array' THEN stats->'kekExtra' ELSE '[]' END))::text[] AS kek_extra,
       (CASE WHEN jsonb_typeof(stats->'hostMismatchAtMs') = 'number' THEN (stats->>'hostMismatchAtMs')::numeric ELSE 0 END
         > extract(epoch FROM now()) * 1000 - sqlc.arg(seen_ms)::bigint)::boolean AS host_mismatch,
       (CASE WHEN jsonb_typeof(stats->'forwardedMissingAtMs') = 'number' THEN (stats->>'forwardedMissingAtMs')::numeric ELSE 0 END
         > extract(epoch FROM now()) * 1000 - sqlc.arg(seen_ms)::bigint)::boolean AS forwarded_missing,
       (CASE WHEN jsonb_typeof(stats->'forwardedUnlistedAtMs') = 'number' THEN (stats->>'forwardedUnlistedAtMs')::numeric ELSE 0 END
         > extract(epoch FROM now()) * 1000 - sqlc.arg(seen_ms)::bigint)::boolean AS forwarded_unlisted
FROM members WHERE heartbeat > now() - sqlc.arg(live_ms)::bigint * interval '1 millisecond' ORDER BY name, instance;

-- The switch (part E). Only the owner may write install_state, so only the commands turn it.

-- name: LockSignInSwitch :one
SELECT sign_in_since FROM install_state WHERE singleton FOR UPDATE;

-- name: SetSignIn :exec
UPDATE install_state SET sign_in_since = CASE WHEN sqlc.arg(on_)::boolean THEN now() END WHERE singleton;

-- name: DeleteSessions :execrows
-- Every session of the organisation; for the owner only.
DELETE FROM sessions WHERE org_id = $1;

-- Service accounts (#60, migration 51). The tokens are reached only through the auth_* functions, as passwords are.
-- Lock order: users, user_passwords, service_accounts, api_tokens, audit chain.

-- name: ListServiceAccounts :many
SELECT id, name, role, active, etag, created_at FROM service_accounts WHERE org_id = $1 ORDER BY name_key;

-- name: ServiceAccountByKey :one
SELECT id, name, role, active, etag, created_at FROM service_accounts WHERE org_id = $1 AND name_key = $2;

-- name: ServiceAccountForUpdate :one
SELECT id, name, role, active, etag, created_at FROM service_accounts WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE;

-- name: InsertServiceAccount :one
INSERT INTO service_accounts (org_id, id, name, name_key, role) VALUES ($1, $2, $3, $4, $5) RETURNING etag, created_at;

-- name: UpdateServiceAccount :execrows
UPDATE service_accounts SET name = $3, name_key = $4, role = $5, active = $6, etag = etag + 1 WHERE org_id = $1 AND id = $2;
