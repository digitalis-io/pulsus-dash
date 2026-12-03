-- The notification dispatcher (#601, T11 §4.6, T16 §4.8, ADR-0076). Every statement runs in an
-- organisation-bound transaction (RLS) and names org_id explicitly (T11-002); the writes run in
-- the leader's fenced transaction, the prune in a plain one.

-- DispatchProbe is the gauges' read: the pending events, the oldest one's visibility and the
-- groups.
-- name: DispatchProbe :one
SELECT (SELECT count(*) FROM alert_events e WHERE e.org_id = sqlc.arg(org_id) AND e.consumed_at IS NULL)::bigint AS pending,
  (SELECT min(coalesce(e.visible_at, e.created_at)) FROM alert_events e
    WHERE e.org_id = sqlc.arg(org_id) AND e.consumed_at IS NULL)::timestamptz AS oldest,
  (SELECT count(*) FROM notify_groups g WHERE g.org_id = sqlc.arg(org_id))::bigint AS groups;

-- PendingEvents locks the oldest unconsumed events in id order; visible is the event's
-- visibility stamp, or created_at for an event no stamp reached.
-- name: PendingEvents :many
SELECT id, rule_id, labels_hash, kind, body::text AS body, coalesce(visible_at, created_at)::timestamptz AS visible
FROM alert_events WHERE org_id = sqlc.arg(org_id) AND consumed_at IS NULL
ORDER BY id LIMIT sqlc.arg(n)::int FOR UPDATE;

-- name: RuleMaxPending :one
SELECT id FROM alert_events WHERE org_id = $1 AND rule_id = $2 AND consumed_at IS NULL ORDER BY id DESC LIMIT 1;

-- name: RulePendingThrough :one
SELECT EXISTS (SELECT 1 FROM alert_events WHERE org_id = sqlc.arg(org_id) AND rule_id = sqlc.arg(rule_id)
  AND consumed_at IS NULL AND id <= sqlc.arg(cutoff)::bigint)::boolean AS pending;

-- name: ConsumeEvents :exec
UPDATE alert_events SET consumed_at = sqlc.arg(at) WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::bigint[]);

-- name: DispatchState :one
SELECT enabled_at FROM dispatch_state WHERE org_id = $1;

-- name: CreateDispatchState :exec
INSERT INTO dispatch_state (org_id, enabled_at) VALUES ($1, $2);

-- name: EpisodesByKeys :many
SELECT a.group_hash, a.alert_key, a.starts_at, a.state, a.rule_id, a.labels::text AS labels, a.ends_at, a.event_id, a.origin
FROM notify_alerts a
JOIN ROWS FROM (unnest(sqlc.arg(group_hashes)::bytea[]), unnest(sqlc.arg(alert_keys)::bytea[])) AS u(g, k)
  ON a.group_hash = u.g AND a.alert_key = u.k
WHERE a.org_id = sqlc.arg(org_id)
ORDER BY a.alert_key, a.starts_at FOR UPDATE OF a;

-- name: GroupEpisodes :many
SELECT group_hash, alert_key, starts_at, state, rule_id, labels::text AS labels, ends_at, event_id, origin
FROM notify_alerts WHERE org_id = $1 AND group_hash = $2
ORDER BY alert_key, starts_at FOR UPDATE;

-- UpsertEpisodes writes new episodes and the changed columns of existing ones; origin is the
-- opening event's and never changes.
-- name: UpsertEpisodes :exec
INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, ends_at, event_id, origin)
SELECT sqlc.arg(org_id)::uuid, u.g, u.k, u.s, u.st, u.r, u.l::jsonb, u.e, u.ev, u.o
FROM ROWS FROM (
    unnest(sqlc.arg(group_hashes)::bytea[]),
    unnest(sqlc.arg(alert_keys)::bytea[]),
    unnest(sqlc.arg(starts)::timestamptz[]),
    unnest(sqlc.arg(states)::text[]),
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels)::text[]),
    unnest(sqlc.arg(ends)::timestamptz[]),
    unnest(sqlc.arg(event_ids)::bigint[]),
    unnest(sqlc.arg(origins)::timestamptz[])) AS u(g, k, s, st, r, l, e, ev, o)
ON CONFLICT (org_id, group_hash, alert_key, starts_at) DO UPDATE SET state = EXCLUDED.state, labels = EXCLUDED.labels,
  ends_at = EXCLUDED.ends_at, event_id = EXCLUDED.event_id;

-- name: DeleteEpisodes :exec
DELETE FROM notify_alerts a
USING ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[])) AS u(k, s)
WHERE a.org_id = sqlc.arg(org_id) AND a.group_hash = sqlc.arg(group_hash) AND a.alert_key = u.k AND a.starts_at = u.s;

-- EnsureNotifyGroup creates the group when it does not exist; an existing group keeps its
-- deadline.
-- name: EnsureNotifyGroup :exec
INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, rule_id, next_flush_at, receiver, notify_revision,
  route_revision, created_at, fencing)
VALUES (sqlc.arg(org_id), sqlc.arg(group_hash), sqlc.arg(route_id), sqlc.arg(group_key), sqlc.arg(rule_id), sqlc.arg(next_flush_at),
  sqlc.narg(receiver), sqlc.narg(notify_revision), sqlc.narg(route_revision), sqlc.arg(created_at), sqlc.arg(fencing))
ON CONFLICT (org_id, group_hash) DO NOTHING;

-- name: DueNotifyGroups :many
SELECT group_hash FROM notify_groups
WHERE org_id = sqlc.arg(org_id) AND next_flush_at <= sqlc.arg(now) AND NOT (group_hash = ANY(sqlc.arg(skip)::bytea[]))
ORDER BY next_flush_at LIMIT sqlc.arg(n)::int;

-- name: LockNotifyGroup :one
SELECT group_hash, route_id, group_key, rule_id, next_flush_at, cutoff_event_id, receiver, notify_revision, route_revision,
  created_at
FROM notify_groups WHERE org_id = $1 AND group_hash = $2 FOR UPDATE;

-- name: UpdateNotifyGroup :exec
UPDATE notify_groups SET next_flush_at = sqlc.arg(next_flush_at), cutoff_event_id = sqlc.narg(cutoff_event_id),
  receiver = sqlc.narg(receiver), notify_revision = sqlc.narg(notify_revision), route_revision = sqlc.narg(route_revision),
  fencing = sqlc.arg(fencing)
WHERE org_id = sqlc.arg(org_id) AND group_hash = sqlc.arg(group_hash);

-- name: DeleteNotifyGroup :exec
DELETE FROM notify_groups WHERE org_id = $1 AND group_hash = $2;

-- GroupRule is the rule of a group with its head spec's title, severity, annotations and notify
-- (default true).
-- name: GroupRule :one
SELECT r.uid, r.title, r.deleted_at, r.notify_revision, coalesce(v.spec->>'severity', '')::text AS severity,
  coalesce(v.spec->'annotations', '{}'::jsonb)::text AS annotations,
  coalesce((v.spec->>'notify')::boolean, true)::boolean AS notify
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = $1 AND r.id = $2;

-- RouteSnapshot reads the route revision and the live default contact point in one statement,
-- so one snapshot: a default switch is seen whole or not at all.
-- name: RouteSnapshot :one
WITH s AS (SELECT r.revision FROM notify_route_state r WHERE r.org_id = $1),
  c AS (SELECT p.id, p.name, p.delivery, p.integrations FROM contact_points p
        WHERE p.org_id = $1 AND p.is_default AND p.deleted_at IS NULL)
SELECT coalesce((SELECT revision FROM s), 0)::bigint AS revision, (c.id IS NOT NULL)::boolean AS found,
  coalesce(c.id, '00000000-0000-0000-0000-000000000000'::uuid)::uuid AS receiver, coalesce(c.name, '')::text AS name,
  coalesce(c.delivery::text, '{}')::text AS delivery, coalesce(c.integrations::text, '[]')::text AS integrations
FROM (SELECT 1) AS one LEFT JOIN c ON true;

-- name: OpenLineage :one
SELECT id, last_seq FROM nflog_lineages
WHERE org_id = $1 AND receiver = $2 AND group_hash = $3 AND closed_at IS NULL FOR UPDATE;

-- name: CreateLineage :exec
INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq) VALUES ($1, $2, $3, $4, 0);

-- name: BumpLineage :one
UPDATE nflog_lineages SET last_seq = last_seq + 1 WHERE org_id = $1 AND id = $2 AND closed_at IS NULL RETURNING last_seq;

-- name: CloseLineage :exec
UPDATE nflog_lineages SET closed_at = sqlc.arg(closed_at) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND closed_at IS NULL;

-- name: LastNflog :one
SELECT seq, firing::text AS firing, sent_at, reason FROM nflog WHERE org_id = $1 AND lineage_id = $2 ORDER BY seq DESC LIMIT 1;

-- InsertNflog writes one row; a replayed (lineage, seq) or key inserts nothing and returns no row.
-- name: InsertNflog :one
INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved, firing_set_hash,
  resolved_set_hash, reason, jobs, window_start, sent_at, fence)
VALUES (sqlc.arg(org_id), sqlc.arg(lineage_id), sqlc.arg(seq), sqlc.arg(idem_key), sqlc.arg(route_id), sqlc.arg(group_key),
  sqlc.arg(firing)::jsonb, sqlc.arg(resolved)::jsonb, sqlc.arg(firing_set_hash), sqlc.arg(resolved_set_hash), sqlc.arg(reason),
  sqlc.arg(jobs), sqlc.arg(window_start), sqlc.arg(sent_at), sqlc.arg(fence))
ON CONFLICT DO NOTHING RETURNING 1::int AS inserted;

-- The retention run (24 h, at most n rows per statement): consumed events older than keep; the
-- rows of open lineages but the latest, sent before cut; closed lineages, or ones whose latest
-- row is all_resolved, once that row (or the close) is older than cut, with their rows; and the
-- episodes of deleted groups.
-- name: PruneConsumedEvents :execrows
DELETE FROM alert_events d WHERE d.org_id = $1 AND d.id IN (
  SELECT e.id FROM alert_events e WHERE e.org_id = $1 AND e.consumed_at < sqlc.arg(before) LIMIT sqlc.arg(n)::int);

-- name: PruneNflogRows :execrows
DELETE FROM nflog d WHERE d.org_id = $1 AND (d.lineage_id, d.seq) IN (
  SELECT x.lineage_id, x.seq FROM nflog x JOIN nflog_lineages l ON l.org_id = x.org_id AND l.id = x.lineage_id
  WHERE x.org_id = $1 AND l.closed_at IS NULL AND x.seq < l.last_seq AND x.sent_at < sqlc.arg(cut)
  LIMIT sqlc.arg(n)::int);

-- name: PruneLineages :execrows
WITH dead AS (SELECT l.id FROM nflog_lineages l
    LEFT JOIN nflog x ON x.org_id = l.org_id AND x.lineage_id = l.id AND x.seq = l.last_seq
    WHERE l.org_id = $1 AND (l.closed_at IS NOT NULL OR x.reason = 'all_resolved')
      AND coalesce(x.sent_at, l.closed_at) < sqlc.arg(cut)
    LIMIT sqlc.arg(n)::int),
  gone AS (DELETE FROM nflog n USING dead WHERE n.org_id = $1 AND n.lineage_id = dead.id RETURNING n.seq)
DELETE FROM nflog_lineages z USING dead WHERE z.org_id = $1 AND z.id = dead.id;

-- name: PruneOrphanEpisodes :execrows
DELETE FROM notify_alerts d WHERE d.org_id = $1 AND (d.group_hash, d.alert_key, d.starts_at) IN (
  SELECT a.group_hash, a.alert_key, a.starts_at FROM notify_alerts a WHERE a.org_id = $1
    AND NOT EXISTS (SELECT 1 FROM notify_groups g WHERE g.org_id = a.org_id AND g.group_hash = a.group_hash)
  LIMIT sqlc.arg(n)::int);
