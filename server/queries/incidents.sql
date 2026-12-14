-- Incident grouping (#678, T16 §4.6, T11 §4.5). Every statement runs in an organisation-bound
-- transaction (RLS) and names org_id explicitly (T11-002): the grouper's in the leader's fenced
-- transaction, the history read in a snapshot transaction of the request's organisation.

-- GrouperState locks the organisation's grouper row (the outbox prune's MarkGrouperFailed waits
-- for it); no row is the zero state.
-- name: GrouperState :many
SELECT after_id, cursor_at, watermark, failed_at, gap_until, created_at, updated_at, frontier FROM incident_grouper_state
WHERE org_id = sqlc.arg(org_id) FOR UPDATE;

-- SetGrouperState writes the cursor, the watermark, the frontier (#694) and the gap; failed_at is
-- cleared only while it is still the one the visit saw (seen_failed; null for a normal visit).
-- name: SetGrouperState :exec
INSERT INTO incident_grouper_state AS s (org_id, after_id, cursor_at, watermark, fencing, updated_at, gap_until, frontier)
VALUES (sqlc.arg(org_id), sqlc.arg(after_id), sqlc.narg(cursor_at), sqlc.narg(watermark), sqlc.arg(fencing), now(), sqlc.narg(gap_until),
  sqlc.narg(frontier))
ON CONFLICT (org_id) DO UPDATE SET after_id = excluded.after_id, cursor_at = excluded.cursor_at, watermark = excluded.watermark,
  fencing = excluded.fencing, updated_at = now(), gap_until = excluded.gap_until, frontier = excluded.frontier,
  failed_at = CASE WHEN s.failed_at IS NOT DISTINCT FROM sqlc.narg(seen_failed)::timestamptz THEN NULL ELSE s.failed_at END;

-- GroupEvents reads the transition events after the cursor, in id order.
-- name: GroupEvents :many
SELECT id, rule_id, labels_hash, body::text AS body FROM alert_events
WHERE org_id = sqlc.arg(org_id) AND id > sqlc.arg(after_id) AND kind = 'transition' AND rule_id IS NOT NULL
ORDER BY id LIMIT sqlc.arg(n)::int;

-- name: LoadPending :many
SELECT event_id, rule_id, labels_hash, body::text AS body FROM incident_grouper_pending
WHERE org_id = sqlc.arg(org_id) ORDER BY event_id;

-- name: InsertPending :exec
INSERT INTO incident_grouper_pending (org_id, event_id, at, rule_id, labels_hash, body)
SELECT sqlc.arg(org_id), u.event_id, u.at, u.rule_id, u.labels_hash, u.body::jsonb
FROM ROWS FROM (
    unnest(sqlc.arg(event_ids)::bigint[]),
    unnest(sqlc.arg(ats)::timestamptz[]),
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(bodies)::text[])) AS u(event_id, at, rule_id, labels_hash, body)
ON CONFLICT (org_id, event_id) DO NOTHING;

-- name: DeletePending :exec
DELETE FROM incident_grouper_pending WHERE org_id = sqlc.arg(org_id) AND event_id = ANY(sqlc.arg(event_ids)::bigint[]);

-- name: DeleteAllPending :exec
DELETE FROM incident_grouper_pending WHERE org_id = sqlc.arg(org_id);

-- RuleDeletions is the deletion time of the deleted rules among ids and of the rules with an
-- active member.
-- name: RuleDeletions :many
SELECT r.id, r.deleted_at::timestamptz AS deleted_at FROM alert_rules r
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NOT NULL
  AND (r.id = ANY(sqlc.arg(ids)::uuid[])
       OR r.id IN (SELECT a.rule_id FROM incident_alerts a WHERE a.org_id = sqlc.arg(org_id) AND a.active));

-- LiveInstances is the recovery's live alerts: firing, or pending at head-spec SEV1 or SEV2, of
-- the rules not deleted, with the entity_id label, the head severity and the current episode's
-- start (active_at at SEV1 or SEV2, else fired_at; state_since when unset).
-- name: LiveInstances :many
SELECT i.rule_id, i.labels_hash, coalesce(i.labels->>'entity_id', '')::text AS entity,
  coalesce(v.spec->>'severity', '')::text AS severity,
  coalesce(CASE WHEN v.spec->>'severity' IN ('SEV1', 'SEV2') THEN i.active_at ELSE i.fired_at END, i.state_since)::timestamptz AS start,
  r.title, r.owner_team_id
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE i.org_id = sqlc.arg(org_id) AND r.org_id = sqlc.arg(org_id) AND v.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL
  AND (i.state = 'firing' OR (i.state = 'pending' AND v.spec->>'severity' IN ('SEV1', 'SEV2')))
ORDER BY i.rule_id, i.labels_hash;

-- name: MaxEventId :one
SELECT coalesce(max(id), 0)::bigint AS id FROM alert_events WHERE org_id = sqlc.arg(org_id);

-- LoadIncidents is the incidents a fold may touch: the open ones and those resolved at or after
-- since, in number order.
-- name: LoadIncidents :many
SELECT id, number, title, severity, status, owner_team_id, opened_at, last_onset_at, last_activity_at, resolved_at
FROM incidents WHERE org_id = sqlc.arg(org_id) AND (status = 'open' OR resolved_at >= sqlc.arg(since))
ORDER BY number;

-- name: LoadIncidentMembers :many
SELECT incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at, sticky
FROM incident_alerts WHERE org_id = sqlc.arg(org_id) AND incident_id = ANY(sqlc.arg(ids)::uuid[]);

-- NextIncidentNumber takes the organisation's next incident number (1 first); the row stays
-- locked until COMMIT, so numbers follow commit order and a rollback reuses none.
-- name: NextIncidentNumber :one
INSERT INTO org_sequences AS s (org_id, kind, next) VALUES (sqlc.arg(org_id), 'incident', 2)
ON CONFLICT (org_id, kind) DO UPDATE SET next = s.next + 1
RETURNING (next - 1)::bigint AS number;

-- RuleMeta is the title and owner team of the rules ids.
-- name: RuleMeta :many
SELECT id, title, owner_team_id FROM alert_rules WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- name: UpsertIncidents :exec
INSERT INTO incidents (org_id, id, number, title, severity, status, owner_team_id, opened_at, last_onset_at, last_activity_at, resolved_at)
SELECT sqlc.arg(org_id), u.id, u.number, u.title, u.severity, u.status, u.owner_team_id, u.opened_at, u.last_onset_at,
  u.last_activity_at, u.resolved_at
FROM ROWS FROM (
    unnest(sqlc.arg(ids)::uuid[]),
    unnest(sqlc.arg(numbers)::bigint[]),
    unnest(sqlc.arg(titles)::text[]),
    unnest(sqlc.arg(severities)::text[]),
    unnest(sqlc.arg(statuses)::text[]),
    unnest(sqlc.arg(owner_team_ids)::uuid[]),
    unnest(sqlc.arg(opened_ats)::timestamptz[]),
    unnest(sqlc.arg(last_onset_ats)::timestamptz[]),
    unnest(sqlc.arg(last_activity_ats)::timestamptz[]),
    unnest(sqlc.arg(resolved_ats)::timestamptz[]))
  AS u(id, number, title, severity, status, owner_team_id, opened_at, last_onset_at, last_activity_at, resolved_at)
ON CONFLICT (org_id, id) DO UPDATE SET severity = excluded.severity, status = excluded.status,
  opened_at = excluded.opened_at, last_onset_at = excluded.last_onset_at,
  last_activity_at = excluded.last_activity_at, resolved_at = excluded.resolved_at;

-- name: UpsertIncidentMembers :exec
INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at)
SELECT sqlc.arg(org_id), u.incident_id, u.rule_id, u.labels_hash, nullif(u.entity_key, ''), u.joined_at, u.last_enter_at, u.active, u.left_at
FROM ROWS FROM (
    unnest(sqlc.arg(incident_ids)::uuid[]),
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(entity_keys)::text[]),
    unnest(sqlc.arg(joined_ats)::timestamptz[]),
    unnest(sqlc.arg(last_enter_ats)::timestamptz[]),
    unnest(sqlc.arg(actives)::boolean[]),
    unnest(sqlc.arg(left_ats)::timestamptz[]))
  AS u(incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at)
ON CONFLICT (org_id, incident_id, rule_id, labels_hash) DO UPDATE SET joined_at = excluded.joined_at,
  last_enter_at = excluded.last_enter_at, active = excluded.active, left_at = excluded.left_at;

-- name: GrouperHealth :many
SELECT failed_at, gap_until FROM incident_grouper_state WHERE org_id = sqlc.arg(org_id);

-- IncidentHistory is the backtest's read (T16 §4.5 step 3): the incidents with a member on one of
-- entities overlapping [from_at, to_at] (both ends inclusive; open ones have no end), each with its
-- distinct member entities sorted, in start order, at most lim.
-- name: IncidentHistory :many
SELECT i.id, i.number, i.opened_at, i.resolved_at,
  ARRAY(SELECT DISTINCT a2.entity_key FROM incident_alerts a2 WHERE a2.org_id = i.org_id
        AND a2.incident_id = i.id AND a2.entity_key IS NOT NULL ORDER BY 1)::text[] AS entities
FROM incidents i
WHERE i.org_id = sqlc.arg(org_id)
  AND i.id IN (SELECT a.incident_id FROM incident_alerts a WHERE a.org_id = sqlc.arg(org_id) AND a.entity_key = ANY(sqlc.arg(entities)::text[]))
  AND i.opened_at <= sqlc.arg(to_at) AND (i.resolved_at IS NULL OR i.resolved_at >= sqlc.arg(from_at))
ORDER BY i.opened_at, i.number LIMIT sqlc.arg(lim)::int;

-- GrouperLag is the age in seconds of the oldest transition event above the grouper's cursor
-- (Postgres clock; 0 for none).
-- name: GrouperLag :one
SELECT greatest(0, coalesce((SELECT extract(epoch FROM now() - min(coalesce(e.visible_at, e.created_at))) FROM alert_events e
  WHERE e.org_id = sqlc.arg(org_id) AND e.kind = 'transition' AND e.rule_id IS NOT NULL
    AND e.id > coalesce((SELECT s.after_id FROM incident_grouper_state s WHERE s.org_id = sqlc.arg(org_id)), 0)), 0))::float8 AS lag_s;

-- DBNow is the transaction's Postgres time; test_now replaces it in tests only (production
-- passes null).
-- name: DBNow :one
SELECT coalesce(sqlc.narg(test_now)::timestamptz, now())::timestamptz AS now_at;

-- Incident routing (#694, T16 §4.6.1, T11 §4.13.1).

-- StampTransitions stamps the state transitions the grouper folded with their incident: once (an
-- unstamped row only), the only UPDATE of alert_transitions.
-- name: StampTransitions :exec
UPDATE alert_transitions t SET incident_id = u.inc
FROM ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(ats)::timestamptz[]),
    unnest(sqlc.arg(incs)::uuid[])) AS u(rule_id, labels_hash, at, inc)
WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = u.rule_id AND t.labels_hash = u.labels_hash AND t.at = u.at
  AND t.kind = 'state' AND t.incident_id IS NULL;

-- SetInstanceIncidents sets the incident each active member is in on its instance.
-- name: SetInstanceIncidents :exec
UPDATE alert_instances i SET incident_id = u.inc
FROM ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(incs)::uuid[])) AS u(rule_id, labels_hash, inc)
WHERE i.org_id = sqlc.arg(org_id) AND i.rule_id = u.rule_id AND i.labels_hash = u.labels_hash
  AND i.incident_id IS DISTINCT FROM u.inc;

-- ClearInstanceIncidents clears the incident of a member that left it, where the instance still
-- names it.
-- name: ClearInstanceIncidents :exec
UPDATE alert_instances i SET incident_id = NULL
FROM ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(incs)::uuid[])) AS u(rule_id, labels_hash, inc)
WHERE i.org_id = sqlc.arg(org_id) AND i.rule_id = u.rule_id AND i.labels_hash = u.labels_hash AND i.incident_id = u.inc;

-- GrouperFrontier is the frontier the grouper persisted (the evaluator's floor, #694 §3.3); no
-- row is none.
-- name: GrouperFrontier :many
SELECT frontier FROM incident_grouper_state WHERE org_id = sqlc.arg(org_id);
