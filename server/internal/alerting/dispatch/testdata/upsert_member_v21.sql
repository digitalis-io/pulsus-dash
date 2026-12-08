-- The schema-21 heartbeat (queries/leases.sql UpsertMember before #633), with sqlc's parameters:
-- an older binary's members upsert, which writes no capabilities.
INSERT INTO members (instance, name, roles, version, started_at, heartbeat, stats)
VALUES ($1, $2, $3, $4, $5, now(), $6::jsonb)
ON CONFLICT (instance) DO UPDATE SET heartbeat = now(), stats = EXCLUDED.stats
