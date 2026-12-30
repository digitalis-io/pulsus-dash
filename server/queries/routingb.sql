-- Routing part B (#635, T11 §4.6, T16 §4.8, ADR-0077 §2 and §8): the inhibition sources, the
-- rule routes, the chunked cut and used-by. Every statement runs in an organisation-bound
-- transaction (RLS) and names org_id explicitly (T11-002).

-- OpenSourceVersions are the open versions of the alert keys' episodes.
-- name: OpenSourceVersions :many
SELECT alert_key, starts_at, effective_from, rule_id, state, labels::text AS labels FROM inhibit_sources
WHERE org_id = sqlc.arg(org_id) AND alert_key = ANY(sqlc.arg(alert_keys)::bytea[]) AND effective_to IS NULL;

-- DeleteZeroSources deletes the open versions a close at u.t would leave zero-length.
-- name: DeleteZeroSources :exec
DELETE FROM inhibit_sources s
USING ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(ats)::timestamptz[])) AS u(k, st, t)
WHERE s.org_id = sqlc.arg(org_id) AND s.alert_key = u.k AND s.starts_at = u.st AND s.effective_to IS NULL AND s.effective_from >= u.t;

-- CloseSources closes the episodes' open versions at u.t (a replay finds none open).
-- name: CloseSources :exec
UPDATE inhibit_sources s SET effective_to = u.t
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(ats)::timestamptz[])) AS u(k, st, t)
WHERE s.org_id = sqlc.arg(org_id) AND s.alert_key = u.k AND s.starts_at = u.st AND s.effective_to IS NULL AND s.effective_from < u.t;

-- UpdateSourcesInPlace restates open versions (a same-tick restatement or a change in the version's
-- own tick).
-- name: UpdateSourcesInPlace :exec
UPDATE inhibit_sources s SET state = u.st, labels = u.l::jsonb
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(froms)::timestamptz[]),
  unnest(sqlc.arg(states)::text[]), unnest(sqlc.arg(labels)::text[])) AS u(k, s, f, st, l)
WHERE s.org_id = sqlc.arg(org_id) AND s.alert_key = u.k AND s.starts_at = u.s AND s.effective_from = u.f AND s.effective_to IS NULL;

-- CutSources makes room for versions that begin at u.f before an ended one of their alert key does: events of a leader whose clock is
-- behind the last one's. What began at u.f or later goes, what began before ends there. An open version is never cut.
-- name: CutSources :exec
WITH u AS (SELECT n.k, min(n.f) AS f FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(froms)::timestamptz[])) AS n(k, f) GROUP BY n.k),
  gone AS (DELETE FROM inhibit_sources x USING u WHERE x.org_id = sqlc.arg(org_id) AND x.alert_key = u.k AND x.effective_to IS NOT NULL
    AND x.effective_from >= u.f)
UPDATE inhibit_sources x SET effective_to = u.f FROM u WHERE x.org_id = sqlc.arg(org_id) AND x.alert_key = u.k AND x.effective_from < u.f
  AND x.effective_to > u.f;

-- UpsertSources writes versions: a version whose key it is upserts in place; a new one is inserted
-- only when no other version of its alert key overlaps it. The row count is the caller's check: a
-- version not written overlapped another.
-- name: UpsertSources :execrows
INSERT INTO inhibit_sources (org_id, alert_key, starts_at, effective_from, effective_to, rule_id, state, labels)
SELECT sqlc.arg(org_id)::uuid, u.k, u.s, u.f, u.t, u.r, u.st, u.l::jsonb
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(froms)::timestamptz[]),
  unnest(sqlc.arg(tos)::timestamptz[]), unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(states)::text[]), unnest(sqlc.arg(labels)::text[]))
  AS u(k, s, f, t, r, st, l)
WHERE NOT EXISTS (SELECT 1 FROM inhibit_sources x WHERE x.org_id = sqlc.arg(org_id) AND x.alert_key = u.k
    AND NOT (x.starts_at = u.s AND x.effective_from = u.f)
    AND tstzrange(x.effective_from, x.effective_to) && tstzrange(u.f, u.t))
ON CONFLICT (org_id, alert_key, starts_at, effective_from) DO UPDATE SET state = EXCLUDED.state, labels = EXCLUDED.labels,
  effective_to = EXCLUDED.effective_to;

-- SourcesAt are the versions in effect at w.
-- name: SourcesAt :many
SELECT alert_key, starts_at, effective_from, rule_id, state, labels::text AS labels FROM inhibit_sources
WHERE org_id = sqlc.arg(org_id) AND effective_from <= sqlc.arg(w)::timestamptz
  AND (effective_to IS NULL OR effective_to > sqlc.arg(w)::timestamptz);

-- SourcesOf are the versions of the alert keys in effect at w: which of these alerts runs then, in whatever group.
-- name: SourcesOf :many
SELECT alert_key, starts_at, effective_from, rule_id, state, labels::text AS labels FROM inhibit_sources
WHERE org_id = sqlc.arg(org_id) AND alert_key = ANY(sqlc.arg(alert_keys)::bytea[]) AND effective_from <= sqlc.arg(w)::timestamptz
  AND (effective_to IS NULL OR effective_to > sqlc.arg(w)::timestamptz);

-- LockRulesShare holds the rules' rows FOR SHARE until COMMIT, in byte order of the uids (§4.2 1a),
-- as RulesForMove does (#879): a save, delete or restore of one of them commits first or waits and is
-- stamped later.
-- name: LockRulesShare :exec
SELECT a.id FROM alert_rules a WHERE a.org_id = sqlc.arg(org_id) AND a.id = ANY(sqlc.arg(rule_ids)::uuid[]) ORDER BY a.uid COLLATE "C" FOR SHARE;

-- RulesIneligibleAt are the rules deleted at w: deleted at or before w, or inside a recorded
-- deletion [deleted_at, restored_at).
-- name: RulesIneligibleAt :many
SELECT a.id FROM alert_rules a WHERE a.org_id = sqlc.arg(org_id) AND a.id = ANY(sqlc.arg(rule_ids)::uuid[])
  AND ((a.deleted_at IS NOT NULL AND a.deleted_at <= sqlc.arg(w)::timestamptz)
    OR EXISTS (SELECT 1 FROM alert_rule_deletions d WHERE d.org_id = a.org_id AND d.rule_id = a.id
      AND d.deleted_at <= sqlc.arg(w)::timestamptz AND d.restored_at > sqlc.arg(w)::timestamptz));

-- RuleHeadsAt are the rules' heads in effect at w (§4.1): the version of greatest number in effect
-- (effective_at, else created_at) at w, else the first; the uid from alert_rules.
-- name: RuleHeadsAt :many
SELECT a.id, a.uid, coalesce(coalesce(e.spec, f.spec)->>'title', a.title)::text AS title,
  coalesce(coalesce(e.spec, f.spec)->>'severity', '')::text AS severity
FROM alert_rules a
LEFT JOIN LATERAL (SELECT v.spec FROM alert_rule_versions v WHERE v.org_id = a.org_id AND v.rule_id = a.id
  AND coalesce(v.effective_at, v.created_at) <= sqlc.arg(w)::timestamptz ORDER BY v.version DESC LIMIT 1) e ON true
LEFT JOIN LATERAL (SELECT v.spec FROM alert_rule_versions v WHERE v.org_id = a.org_id AND v.rule_id = a.id ORDER BY v.version LIMIT 1) f ON true
WHERE a.org_id = sqlc.arg(org_id) AND a.id = ANY(sqlc.arg(rule_ids)::uuid[]);

-- SourcesFloor is the prune floor F (§4.1): the least of now, every group's next deadline and
-- deferred deadline, and the visibility of every unconsumed event.
-- name: SourcesFloor :one
SELECT least(sqlc.arg(now)::timestamptz,
  (SELECT min(least(g.next_flush_at, coalesce(g.cutoff_deadline, g.next_flush_at))) FROM notify_groups g WHERE g.org_id = sqlc.arg(org_id)),
  (SELECT min(coalesce(e.visible_at, e.created_at)) FROM alert_events e WHERE e.org_id = sqlc.arg(org_id) AND e.consumed_at IS NULL))::timestamptz AS floor;

-- PruneInhibitSources deletes at most n versions ended before the floor.
-- name: PruneInhibitSources :execrows
DELETE FROM inhibit_sources d WHERE d.org_id = sqlc.arg(org_id) AND (d.alert_key, d.starts_at, d.effective_from) IN (
  SELECT s.alert_key, s.starts_at, s.effective_from FROM inhibit_sources s
  WHERE s.org_id = sqlc.arg(org_id) AND s.effective_to < sqlc.arg(floor)::timestamptz LIMIT sqlc.arg(n)::int);

-- BackfillInhibitSources writes one version [starts_at, ends_at) of each episode open or ended at
-- or after the floor whose alert key has no version (an upgrade, §4.1).
-- name: BackfillInhibitSources :execrows
INSERT INTO inhibit_sources (org_id, alert_key, starts_at, effective_from, effective_to, rule_id, state, labels)
SELECT DISTINCT ON (a.alert_key, a.starts_at) a.org_id, a.alert_key, a.starts_at, a.starts_at, a.ends_at, a.rule_id, a.state, a.labels
FROM notify_alerts a
WHERE a.org_id = sqlc.arg(org_id) AND (a.ends_at IS NULL OR (a.ends_at >= sqlc.arg(floor)::timestamptz AND a.ends_at > a.starts_at))
  AND NOT EXISTS (SELECT 1 FROM inhibit_sources s WHERE s.org_id = a.org_id AND s.alert_key = a.alert_key)
ORDER BY a.alert_key, a.starts_at
ON CONFLICT DO NOTHING;

-- name: SetSourcesReady :exec
UPDATE dispatch_state SET sources_ready = true WHERE org_id = $1;

-- SetInhibitedBy records each copy's inhibiting rule at its group's decision (NULL: none).
-- name: SetInhibitedBy :exec
UPDATE notify_alerts a SET inhibited_by = nullif(u.v, '')
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(vals)::text[])) AS u(k, s, v)
WHERE a.org_id = sqlc.arg(org_id) AND a.group_hash = sqlc.arg(group_hash) AND a.alert_key = u.k AND a.starts_at = u.s
  AND a.inhibited_by IS DISTINCT FROM nullif(u.v, '');

-- UpsertRuleRoutes records the routes the rules were placed at; seen_at moves at most hourly.
-- name: UpsertRuleRoutes :exec
INSERT INTO rule_routes (org_id, rule_id, route_id, seen_at)
SELECT sqlc.arg(org_id)::uuid, u.r, u.ro, sqlc.arg(seen)::timestamptz
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(route_ids)::text[])) AS u(r, ro)
ON CONFLICT (org_id, rule_id, route_id) DO UPDATE SET seen_at = EXCLUDED.seen_at
WHERE rule_routes.seen_at < EXCLUDED.seen_at - interval '1 hour';

-- PruneRuleRoutes deletes at most n rows of rules deleted before cut, or of route ids in neither the
-- routed nor the head version (keep) not seen since cut (§4.3).
-- name: PruneRuleRoutes :execrows
DELETE FROM rule_routes d WHERE d.org_id = sqlc.arg(org_id) AND (d.rule_id, d.route_id) IN (
  SELECT r.rule_id, r.route_id FROM rule_routes r
  WHERE r.org_id = sqlc.arg(org_id)
    AND (EXISTS (SELECT 1 FROM alert_rules a WHERE a.org_id = r.org_id AND a.id = r.rule_id AND a.deleted_at < sqlc.arg(cut)::timestamptz)
      OR (r.route_id <> ALL(sqlc.arg(keep)::text[]) AND r.seen_at < sqlc.arg(cut)::timestamptz))
  LIMIT sqlc.arg(n)::int);

-- RuleRoutesAt are the rule_routes rows at the route ids.
-- name: RuleRoutesAt :many
SELECT rule_id, route_id FROM rule_routes WHERE org_id = sqlc.arg(org_id) AND route_id = ANY(sqlc.arg(route_ids)::text[]);

-- DispatchCut is the organisation's durable cut and the sources' backfill flag.
-- name: DispatchCut :many
SELECT cut_target, cut_b, cut_eb, cut_cursor, sources_ready, cut_planned FROM dispatch_state WHERE org_id = $1;

-- name: StartCut :exec
UPDATE dispatch_state SET cut_target = sqlc.arg(target), cut_b = sqlc.arg(b), cut_eb = sqlc.arg(eb), cut_cursor = NULL, cut_planned = false
WHERE org_id = sqlc.arg(org_id);

-- name: AdvanceCut :exec
UPDATE dispatch_state SET cut_cursor = sqlc.arg(cursor) WHERE org_id = sqlc.arg(org_id);

-- EndCut clears the cut and deletes its plan.
-- name: EndCut :exec
UPDATE dispatch_state SET cut_target = NULL, cut_b = NULL, cut_eb = NULL, cut_cursor = NULL, cut_planned = false WHERE org_id = $1;

-- name: DeleteCutPlan :exec
DELETE FROM cut_plan WHERE org_id = $1;

-- name: SetCutPlanned :exec
UPDATE dispatch_state SET cut_planned = true WHERE org_id = $1;

-- CutFrozen reports, holding the row FOR SHARE until COMMIT, whether the organisation is in a
-- chunked cut (A1-2): a chunk holds it FOR UPDATE.
-- name: CutFrozen :many
SELECT (cut_target IS NOT NULL)::boolean AS frozen FROM dispatch_state WHERE org_id = $1 FOR SHARE;

-- InsertCutPlan writes plan rows of the cut to target.
-- name: InsertCutPlan :exec
INSERT INTO cut_plan (org_id, target, alert_key, starts_at, group_hash, op, route_ids, group_key, ref, group_labels, next_flush_at,
  incident_id, fallback, ends_at)
SELECT sqlc.arg(org_id)::uuid, sqlc.arg(target)::bigint, u.k, u.s, u.g, u.op, string_to_array(nullif(u.ri, ''), ','), nullif(u.gk, ''),
  nullif(u.ref, ''), nullif(u.gl, '')::jsonb, u.nf, u.inc, u.fb, u.e
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(group_hashes)::bytea[]),
  unnest(sqlc.arg(ops)::text[]), unnest(sqlc.arg(route_ids)::text[]), unnest(sqlc.arg(group_keys)::text[]), unnest(sqlc.arg(refs)::text[]),
  unnest(sqlc.arg(group_labels)::text[]), unnest(sqlc.arg(next_flushes)::timestamptz[]), unnest(sqlc.arg(incidents)::uuid[]),
  unnest(sqlc.arg(fallbacks)::boolean[]), unnest(sqlc.arg(ends)::timestamptz[])) AS u(k, s, g, op, ri, gk, ref, gl, nf, inc, fb, e);

-- CutPlanChunk is the plan rows of the next n planned alert keys after the cursor, in key order.
-- name: CutPlanChunk :many
WITH bound AS (SELECT k.alert_key AS hi FROM (SELECT DISTINCT x.alert_key FROM cut_plan x
    WHERE x.org_id = sqlc.arg(org_id) AND x.target = sqlc.arg(target) AND x.alert_key > sqlc.arg(cursor)::bytea
    ORDER BY x.alert_key LIMIT sqlc.arg(n)::int) k ORDER BY k.alert_key DESC LIMIT 1)
SELECT p.alert_key, p.starts_at, p.group_hash, p.op, coalesce(array_to_string(p.route_ids, ','), '')::text AS route_ids,
  coalesce(p.group_key, '')::text AS group_key, coalesce(p.ref, '')::text AS ref, coalesce(p.group_labels::text, '')::text AS group_labels,
  p.next_flush_at, p.incident_id, coalesce(p.fallback, false)::boolean AS fallback, p.ends_at
FROM cut_plan p
WHERE p.org_id = sqlc.arg(org_id) AND p.target = sqlc.arg(target) AND p.alert_key > sqlc.arg(cursor)::bytea
  AND p.alert_key <= (SELECT hi FROM bound)
ORDER BY p.alert_key, p.starts_at, p.group_hash;

-- OrgOpenKeyCount is the number of open alert keys (a switch over more is chunked).
-- name: OrgOpenKeyCount :one
SELECT count(DISTINCT alert_key)::bigint AS n FROM notify_alerts WHERE org_id = $1 AND ends_at IS NULL;

-- OrgOpenEpisodesBetween locks the open copies of the alert keys in (lo, hi], in alert-key order.
-- name: OrgOpenEpisodesBetween :many
SELECT a.group_hash, a.alert_key, a.starts_at, a.state, a.rule_id, a.labels::text AS labels, a.ends_at, a.event_id, a.origin,
  coalesce(array_to_string(a.route_ids, ','), '')::text AS route_ids, coalesce(g.receiver_ref, '@default')::text AS ref,
  coalesce(a.muted_by, '')::text AS muted_by
FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
WHERE a.org_id = sqlc.arg(org_id) AND a.ends_at IS NULL AND a.alert_key > sqlc.arg(lo)::bytea AND a.alert_key <= sqlc.arg(hi)::bytea
ORDER BY a.alert_key, a.starts_at, a.group_hash FOR UPDATE OF a;

-- OrgOpenEpisodesRead is every open copy of the organisation, unlocked (a plan's snapshot read).
-- name: OrgOpenEpisodesRead :many
SELECT a.group_hash, a.alert_key, a.starts_at, a.state, a.rule_id, a.labels::text AS labels, a.ends_at, a.event_id, a.origin,
  coalesce(array_to_string(a.route_ids, ','), '')::text AS route_ids, coalesce(g.receiver_ref, '@default')::text AS ref
FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
WHERE a.org_id = sqlc.arg(org_id) AND a.ends_at IS NULL
ORDER BY a.alert_key, a.starts_at, a.group_hash;

-- PendingHeartbeats are the organisation's unconsumed heartbeat ticks (A1-4: scheduled while a
-- cut freezes the rest of its ingest).
-- name: PendingHeartbeats :many
SELECT id, rule_id, labels_hash, kind, body::text AS body, coalesce(visible_at, created_at)::timestamptz AS visible
FROM alert_events WHERE org_id = sqlc.arg(org_id) AND consumed_at IS NULL AND kind = 'heartbeat' AND rule_id IS NULL
ORDER BY id LIMIT sqlc.arg(n)::int FOR UPDATE;

-- UsedByRules are the organisation's live rules the caller may read (T11-024, #530), with the
-- head spec's labels, severity and notify (absent: true).
-- name: UsedByRules :many
SELECT r.id, r.uid, r.title, coalesce(v.spec->'labels', '{}'::jsonb)::text AS labels, coalesce(v.spec->>'severity', '')::text AS severity,
  coalesce((v.spec->>'notify')::boolean, true)::boolean AS notify
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rs.id = r.id AND rs.team = coalesce(v.spec->>'ownerTeam', '')))
ORDER BY r.uid;

-- UsedByGroups counts the groups placed under the contact point: its uid or its owner reference,
-- and while it is the default @default (a legacy group's NULL) and its owner reference.
-- name: UsedByGroups :one
SELECT count(*)::bigint AS n FROM notify_groups g WHERE g.org_id = sqlc.arg(org_id)
  AND (g.receiver_ref IN (sqlc.arg(uid)::text, '@owner:' || sqlc.arg(uid)::text)
    OR (sqlc.arg(is_default)::boolean AND (g.receiver_ref IS NULL OR g.receiver_ref IN ('@default', '@owner:@default'))));
