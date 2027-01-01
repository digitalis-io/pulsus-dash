-- Per-organisation retention classes (#641, T11-009, T11-010). Every query runs in an
-- organisation-bound transaction (WHERE org_id = pulsus_org()) except RetentionPending.

-- RetentionPolicies is the bound organisation's policy of each domain, in the given order: its
-- row, or the default class (changed_at NULL) without one, with its floor.
-- name: RetentionPolicies :many
SELECT d.domain::text AS domain, COALESCE(p.rclass, pulsus_retention_default(d.domain))::bigint AS rclass,
  p.changed_at, p.floor_min, p.converged_at, COALESCE(p.purged_rows, 0)::bigint AS purged_rows,
  COALESCE(p.moved_rows, 0)::bigint AS moved_rows,
  pulsus_retention_floor(d.domain, COALESCE(p.rclass, pulsus_retention_default(d.domain)), p.floor_min)::timestamptz AS floor,
  p.back_until, p.back_floor
FROM unnest(sqlc.arg(domains)::text[]) WITH ORDINALITY AS d(domain, ord)
LEFT JOIN retention_policies p ON p.org_id = pulsus_org() AND p.domain = d.domain
ORDER BY d.ord;

-- EnsureRetentionPolicy inserts the domain's default row (converged) when there is none.
-- name: EnsureRetentionPolicy :exec
INSERT INTO retention_policies (org_id, domain, rclass, changed_at, converged_at)
VALUES (pulsus_org(), sqlc.arg(domain), sqlc.arg(rclass), now(), now())
ON CONFLICT DO NOTHING;

-- LockRetentionPolicy reads the domain's row under FOR UPDATE: a change and the converge batches
-- of the domain serialise on it.
-- name: LockRetentionPolicy :one
SELECT domain, rclass, changed_at, floor_min, converged_at, purged_rows, moved_rows,
  pulsus_retention_floor(domain, rclass, floor_min)::timestamptz AS floor, back_until, back_floor
FROM retention_policies WHERE org_id = pulsus_org() AND domain = sqlc.arg(domain)
FOR UPDATE;

-- SetRetentionClass changes the class: unconverged again, the counters reset, and a change to a
-- longer class keeps what had expired under the shorter one hidden (floor_min).
-- name: SetRetentionClass :one
UPDATE retention_policies p SET rclass = sqlc.arg(rclass), changed_at = now(), changed_by = sqlc.narg(changed_by),
  converged_at = NULL, purged_rows = 0, moved_rows = 0,
  floor_min = CASE WHEN sqlc.arg(rclass) > p.rclass
    THEN greatest(p.floor_min, pulsus_retention_floor(p.domain, p.rclass, NULL)) ELSE p.floor_min END
WHERE p.org_id = pulsus_org() AND p.domain = sqlc.arg(domain)
RETURNING p.domain, p.rclass, p.changed_at, p.floor_min, p.converged_at, p.purged_rows, p.moved_rows,
  pulsus_retention_floor(p.domain, p.rclass, p.floor_min)::timestamptz AS floor, p.back_until, p.back_floor;

-- MarkRetentionConverged marks the policy version converged once every unit of the domain was
-- found clean under it; a second caller finds converged_at set and marks nothing.
-- name: MarkRetentionConverged :one
UPDATE retention_policies p SET converged_at = now()
WHERE p.org_id = pulsus_org() AND p.domain = sqlc.arg(domain) AND p.changed_at = sqlc.arg(changed_at)
  AND p.converged_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM unnest(sqlc.arg(units)::text[]) AS u(tbl)
    WHERE NOT EXISTS (SELECT 1 FROM retention_progress w WHERE w.org_id = p.org_id AND w.domain = p.domain
      AND w.tbl = u.tbl AND w.clean AND w.changed_at = p.changed_at))
RETURNING p.rclass, p.purged_rows, p.moved_rows;

-- name: RetentionPending :many
SELECT org_id::uuid AS org_id, domain::text AS domain, tbl::text AS tbl, changed_at::timestamptz AS changed_at,
  converged_at::timestamptz AS converged_at
FROM public.pulsus_retention_pending();

-- name: ConvergeRetention :one
SELECT purged::bigint AS purged, moved::bigint AS moved, remaining::boolean AS remaining
FROM public.pulsus_retention_converge(sqlc.arg(unit)::text, sqlc.arg(lim)::int);

-- name: MaintainAlertingPartitionsTx :one
SELECT created::int AS created, dropped::int AS dropped, held::int AS held, busy::int AS busy
FROM public.pulsus_alerting_partitions_maintain();

-- TouchRetentionProgress records a failed visit (not clean) so the pair goes to the back of the
-- rotation.
-- name: TouchRetentionProgress :exec
INSERT INTO retention_progress (org_id, domain, tbl, last_worked_at, clean, changed_at)
SELECT p.org_id, p.domain, sqlc.arg(tbl)::text, clock_timestamp(), false, p.changed_at
FROM retention_policies p WHERE p.org_id = pulsus_org() AND p.domain = sqlc.arg(domain)
ON CONFLICT (org_id, domain, tbl) DO UPDATE SET last_worked_at = EXCLUDED.last_worked_at, clean = false,
  changed_at = EXCLUDED.changed_at;

-- SetAuditRetention changes the class of the audit log (#992), whose entries never move, so it is converged at once. The caller holds the lock that the drop takes: what is
-- above back_floor is there until back_until, so that a longer class can show it again; after that it stays hidden. Two shorter classes in a row are taken back together. Once all
-- is back but what has aged since, there is nothing left to take back.
-- name: SetAuditRetention :one
UPDATE retention_policies p SET rclass = sqlc.arg(rclass), changed_at = now(), changed_by = sqlc.narg(changed_by), converged_at = now(),
  floor_min = CASE WHEN sqlc.arg(rclass) < p.rclass THEN p.floor_min WHEN p.back_until > clock_timestamp() THEN p.back_floor
    ELSE pulsus_retention_floor(p.domain, p.rclass, p.floor_min) END,
  back_floor = CASE WHEN sqlc.arg(rclass) > p.rclass THEN p.back_floor
    ELSE least(pulsus_retention_floor(p.domain, p.rclass, p.floor_min), CASE WHEN p.back_until > clock_timestamp() THEN p.back_floor END) END,
  back_until = CASE WHEN sqlc.arg(rclass) < p.rclass THEN now() + sqlc.arg(back_for)::interval
    WHEN pulsus_retention_floor(p.domain, sqlc.arg(rclass), NULL) > p.back_floor + sqlc.arg(back_for)::interval THEN p.back_until END
WHERE p.org_id = pulsus_org() AND p.domain = 'audit'
RETURNING p.domain, p.rclass, p.changed_at, p.floor_min, p.converged_at, p.purged_rows, p.moved_rows,
  pulsus_retention_floor(p.domain, p.rclass, p.floor_min)::timestamptz AS floor, p.back_until, p.back_floor;

-- LockAuditPartitions is the lock of pulsus_audit_partitions_maintain.
-- name: LockAuditPartitions :exec
SELECT pg_advisory_xact_lock(8103502347670585347);

-- AuditEntriesGoing is the floor that another class of the audit log would have, and how many of the entries that are seen now would be below it, counted up to lim.
-- name: AuditEntriesGoing :one
SELECT f.floor::timestamptz AS floor, (SELECT count(*) FROM (SELECT 1 FROM audit_events e
    WHERE e.org_id = pulsus_org() AND e.rclass = 13 AND e.at < f.floor LIMIT sqlc.arg(lim)::int) x)::bigint AS entries
FROM (SELECT pulsus_retention_floor('audit', sqlc.arg(rclass)::bigint, p.floor_min) AS floor FROM retention_policies p WHERE p.org_id = pulsus_org() AND p.domain = 'audit') f;
