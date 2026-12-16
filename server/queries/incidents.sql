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
-- since, in number order; human_resolved marks a human resolve (#695: never re-entered); a merged
-- one names its survivor, and each carries its origin (#693).
-- name: LoadIncidents :many
SELECT id, number, title, severity, status, owner_team_id, opened_at, last_onset_at, last_activity_at, resolved_at,
  (resolved_by IS NOT NULL)::boolean AS human_resolved, merged_into, origin_unit, origin_entity_key, origin_explained, origin_at
FROM incidents WHERE org_id = sqlc.arg(org_id) AND (status = 'open' OR resolved_at >= sqlc.arg(since))
ORDER BY number;

-- name: LoadIncidentMembers :many
SELECT incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at, sticky, role
FROM incident_alerts WHERE org_id = sqlc.arg(org_id) AND incident_id = ANY(sqlc.arg(ids)::uuid[]);

-- TakeIncidentNumbers takes the organisation's next n consecutive incident numbers (1 first) and
-- returns the first (#737: one statement per grouper visit). The row stays locked until COMMIT,
-- so numbers follow commit order, and a rollback uses none up.
-- name: TakeIncidentNumbers :one
INSERT INTO org_sequences AS s (org_id, kind, next)
VALUES (sqlc.arg(org_id), 'incident', 1 + sqlc.arg(n)::bigint)
ON CONFLICT (org_id, kind) DO UPDATE SET next = s.next + sqlc.arg(n)::bigint
RETURNING (next - sqlc.arg(n)::bigint)::bigint AS first;

-- RuleMeta is the title and owner team of the rules ids.
-- name: RuleMeta :many
SELECT id, title, owner_team_id FROM alert_rules WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- UpsertIncidents writes incidents; origin_explaineds are JSON arrays and an empty origin unit,
-- entity or explained is null (#693).
-- name: UpsertIncidents :exec
INSERT INTO incidents (org_id, id, number, title, severity, status, owner_team_id, opened_at, last_onset_at, last_activity_at, resolved_at,
  merged_into, origin_unit, origin_entity_key, origin_explained, origin_at)
SELECT sqlc.arg(org_id), u.id, u.number, u.title, u.severity, u.status, u.owner_team_id, u.opened_at, u.last_onset_at,
  u.last_activity_at, u.resolved_at, u.merged_into, nullif(u.origin_unit, ''), nullif(u.origin_entity, ''),
  CASE WHEN u.origin_explained = '' THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(u.origin_explained::jsonb)) END, u.origin_at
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
    unnest(sqlc.arg(resolved_ats)::timestamptz[]),
    unnest(sqlc.arg(merged_intos)::uuid[]),
    unnest(sqlc.arg(origin_units)::text[]),
    unnest(sqlc.arg(origin_entities)::text[]),
    unnest(sqlc.arg(origin_explaineds)::text[]),
    unnest(sqlc.arg(origin_ats)::timestamptz[]))
  AS u(id, number, title, severity, status, owner_team_id, opened_at, last_onset_at, last_activity_at, resolved_at, merged_into, origin_unit,
    origin_entity, origin_explained, origin_at)
ON CONFLICT (org_id, id) DO UPDATE SET severity = excluded.severity, status = excluded.status,
  opened_at = excluded.opened_at, last_onset_at = excluded.last_onset_at,
  last_activity_at = excluded.last_activity_at, resolved_at = excluded.resolved_at, merged_into = excluded.merged_into,
  origin_unit = excluded.origin_unit, origin_entity_key = excluded.origin_entity_key, origin_explained = excluded.origin_explained,
  origin_at = excluded.origin_at,
  acked_at = CASE WHEN incidents.status = 'resolved' AND excluded.status = 'open' THEN NULL ELSE incidents.acked_at END,
  acked_by = CASE WHEN incidents.status = 'resolved' AND excluded.status = 'open' THEN NULL ELSE incidents.acked_by END;

-- ClearIncidentAcks clears the ack of the incidents the grouper reopened (#695 §4.4).
-- name: ClearIncidentAcks :exec
UPDATE incidents SET acked_at = NULL, acked_by = NULL
WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]) AND acked_at IS NOT NULL;

-- name: UpsertIncidentMembers :exec
INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at, role)
SELECT sqlc.arg(org_id), u.incident_id, u.rule_id, u.labels_hash, nullif(u.entity_key, ''), u.joined_at, u.last_enter_at, u.active, u.left_at,
  u.role
FROM ROWS FROM (
    unnest(sqlc.arg(incident_ids)::uuid[]),
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(entity_keys)::text[]),
    unnest(sqlc.arg(joined_ats)::timestamptz[]),
    unnest(sqlc.arg(last_enter_ats)::timestamptz[]),
    unnest(sqlc.arg(actives)::boolean[]),
    unnest(sqlc.arg(left_ats)::timestamptz[]),
    unnest(sqlc.arg(roles)::text[]))
  AS u(incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at, role)
ON CONFLICT (org_id, incident_id, rule_id, labels_hash) DO UPDATE SET joined_at = excluded.joined_at,
  last_enter_at = excluded.last_enter_at, active = excluded.active, left_at = excluded.left_at, role = excluded.role;

-- Stage-1 origin results (#693, ADR-0081): written by T15 on any replica; read, stamped and
-- deleted by the grouper in its fenced visit.

-- InsertOriginResult writes a result (a clear: unit '', no entity, nothing explained); onset is the
-- origin episode's start (#706, null: unchecked at fold), created_at the clock's (null: now).
-- name: InsertOriginResult :one
INSERT INTO incident_origin_results (org_id, incident_id, unit, entity_key, explained, onset, created_at)
VALUES (sqlc.arg(org_id), sqlc.arg(incident_id), sqlc.arg(unit), nullif(sqlc.arg(entity_key)::text, ''), sqlc.arg(explained)::text[],
  sqlc.narg(onset), coalesce(sqlc.narg(created_at)::timestamptz, clock_timestamp()))
RETURNING id;

-- name: OriginResults :many
SELECT id, incident_id, unit, coalesce(entity_key, '')::text AS entity_key, explained, created_at, at, onset FROM incident_origin_results
WHERE org_id = sqlc.arg(org_id) ORDER BY id LIMIT sqlc.arg(lim)::int;

-- StampOriginResults sets each result's event time once (an unstamped row only).
-- name: StampOriginResults :exec
UPDATE incident_origin_results r SET at = u.at
FROM ROWS FROM (unnest(sqlc.arg(ids)::bigint[]), unnest(sqlc.arg(ats)::timestamptz[])) AS u(id, at)
WHERE r.org_id = sqlc.arg(org_id) AND r.id = u.id AND r.at IS NULL;

-- name: DeleteOriginResults :exec
DELETE FROM incident_origin_results WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::bigint[]);

-- name: DeleteAllOriginResults :exec
DELETE FROM incident_origin_results WHERE org_id = sqlc.arg(org_id);

-- RepointMerged is a merge's path compression (#693): every incident merged into from now names
-- into.
-- name: RepointMerged :exec
UPDATE incidents SET merged_into = sqlc.arg(into_id) WHERE org_id = sqlc.arg(org_id) AND merged_into = sqlc.arg(from_id);

-- name: GrouperHealth :many
SELECT failed_at, gap_until FROM incident_grouper_state WHERE org_id = sqlc.arg(org_id);

-- IncidentHistory is the backtest's read (T16 §4.5 step 3): the incidents with a member on one of
-- entities overlapping [from_at, to_at] (both ends inclusive; open ones have no end), each with its
-- distinct member entities sorted, in start order, at most lim; a merged incident is left out (its
-- survivor spans the union, #693).
-- name: IncidentHistory :many
SELECT i.id, i.number, i.opened_at, i.resolved_at,
  ARRAY(SELECT DISTINCT a2.entity_key FROM incident_alerts a2 WHERE a2.org_id = i.org_id
        AND a2.incident_id = i.id AND a2.entity_key IS NOT NULL ORDER BY 1)::text[] AS entities
FROM incidents i
WHERE i.org_id = sqlc.arg(org_id)
  AND i.id IN (SELECT a.incident_id FROM incident_alerts a WHERE a.org_id = sqlc.arg(org_id) AND a.entity_key = ANY(sqlc.arg(entities)::text[]))
  AND i.opened_at <= sqlc.arg(to_at) AND (i.resolved_at IS NULL OR i.resolved_at >= sqlc.arg(from_at)) AND i.merged_into IS NULL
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

-- The incident API (#695 part 1, T16 §4.15, §5.1): the history service's reads in its READ ONLY
-- snapshot, and its human writes in an organisation-bound transaction. R is the members whose
-- rule the caller may read: read_all, or (read_ids[i], read_teams[i]) pinned to the rule head's
-- owner team (T11-024).

-- IncidentPage is one batch of the list's scan: the incidents below number before (number
-- descending) with at least one member of R. The derived status and the window are decided in Go
-- on the members the read check keeps (#695 code review r1 #2); only the open filter is bounded
-- here: a stored-resolved incident has no active member.
-- name: IncidentPage :many
SELECT i.id, i.number
FROM incidents i
WHERE i.org_id = sqlc.arg(org_id) AND i.number < sqlc.arg(before) AND i.merged_into IS NULL
  AND (NOT sqlc.arg(open_only)::boolean OR i.status = 'open')
  AND EXISTS (
    SELECT 1 FROM incident_alerts a
    WHERE a.org_id = i.org_id AND a.incident_id = i.id
      AND (sqlc.arg(read_all)::boolean OR EXISTS (
             SELECT 1 FROM alert_rules r
             JOIN alert_rule_versions rv ON rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version,
             ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
             WHERE r.org_id = a.org_id AND r.id = a.rule_id AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', ''))))
ORDER BY i.number DESC
LIMIT sqlc.arg(lim)::int;

-- IncidentOpenPage is one page of the stored-open incidents below number before, number
-- descending (the feed's snapshot); a merged incident is never open, and is left out (#693).
-- name: IncidentOpenPage :many
SELECT id, number FROM incidents
WHERE org_id = sqlc.arg(org_id) AND status = 'open' AND number < sqlc.arg(before) AND merged_into IS NULL
ORDER BY number DESC LIMIT sqlc.arg(lim)::int;

-- IncidentsOfRule is one page of the stored-open incidents with a member of rule, below number
-- before, number descending (the feed's rule notice).
-- name: IncidentsOfRule :many
SELECT i.id, i.number FROM incidents i
WHERE i.org_id = sqlc.arg(org_id) AND i.status = 'open' AND i.number < sqlc.arg(before) AND i.merged_into IS NULL
  AND EXISTS (SELECT 1 FROM incident_alerts a WHERE a.org_id = i.org_id AND a.incident_id = i.id AND a.rule_id = sqlc.arg(rule_id))
ORDER BY i.number DESC LIMIT sqlc.arg(lim)::int;

-- name: IncidentsByID :many
SELECT id, number, status, resolved_by, acked_at, acked_by, unacked_at, merged_into FROM incidents
WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- IncidentByNumber reads one incident with the number of the incident it merged into (#693: the
-- survivor, always one hop; 0 when not merged).
-- name: IncidentByNumber :many
SELECT i.id, i.number, i.status, i.resolved_by, i.acked_at, i.acked_by, i.unacked_at, i.merged_into,
  coalesce((SELECT r.number FROM incidents r WHERE r.org_id = i.org_id AND r.id = i.merged_into), 0)::bigint AS merged_into_number
FROM incidents i
WHERE i.org_id = sqlc.arg(org_id) AND i.number = sqlc.arg(number);

-- IncidentByNumberForUpdate is IncidentByNumber locking the row to COMMIT (a human write).
-- name: IncidentByNumberForUpdate :many
SELECT id, number, status, resolved_by, acked_at, acked_by, unacked_at, merged_into FROM incidents
WHERE org_id = sqlc.arg(org_id) AND number = sqlc.arg(number) FOR UPDATE;

-- IncidentFactMembers is every member of the incidents ids with its rule (uid, title, owner team,
-- head severity and owner team, deleted) and its instance's state and labels (normal and none
-- without an instance row), in (incident, joined_at, rule, labels_hash) order.
-- name: IncidentFactMembers :many
SELECT a.incident_id, a.rule_id, a.labels_hash, coalesce(a.entity_key, '')::text AS entity, a.joined_at, a.last_enter_at, a.active, a.left_at,
  a.sticky, a.role, r.uid, r.title, r.owner_team_id, (r.deleted_at IS NOT NULL)::boolean AS deleted,
  coalesce(v.spec->>'severity', '')::text AS severity, coalesce(v.spec->>'ownerTeam', '')::text AS spec_team,
  coalesce(n.state, 'normal')::text AS state, coalesce(n.labels::text, '')::text AS labels
FROM incident_alerts a
JOIN alert_rules r ON r.org_id = a.org_id AND r.id = a.rule_id
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
LEFT JOIN alert_instances n ON n.org_id = a.org_id AND n.rule_id = a.rule_id AND n.labels_hash = a.labels_hash
WHERE a.org_id = sqlc.arg(org_id) AND r.org_id = sqlc.arg(org_id) AND v.org_id = sqlc.arg(org_id)
  AND a.incident_id = ANY(sqlc.arg(ids)::uuid[])
ORDER BY a.incident_id, a.joined_at, a.rule_id, a.labels_hash;

-- IncidentLaneTransitions is each member's (rule_ids[i], labels_hashes[i]; ord i + 1) lane rows:
-- its newest state row before from_at (before = true), then its state rows and its human flag rows
-- changing bit 0 (the ack) in [from_at, to_at), oldest first, at most 501 (more: truncated).
-- name: IncidentLaneTransitions :many
SELECT m.ord::bigint AS ord, x.at, x.kind, x.to_state, x.flags_after, x.before
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[])) WITH ORDINALITY AS m(rule_id, labels_hash, ord)
CROSS JOIN LATERAL (
  SELECT b.at, b.kind, b.to_state, b.flags_after, true AS before FROM (
    SELECT t.at, t.kind, t.to_state, t.flags_after FROM alert_transitions t
    WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = m.rule_id AND t.labels_hash = m.labels_hash AND t.kind = 'state'
      AND t.at < sqlc.arg(from_at)
    ORDER BY t.at DESC, t.id DESC LIMIT 1) b
  UNION ALL
  SELECT w.at, w.kind, w.to_state, w.flags_after, false AS before FROM (
    SELECT t.at, t.id, t.kind, t.to_state, t.flags_after FROM alert_transitions t
    WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = m.rule_id AND t.labels_hash = m.labels_hash
      AND t.at >= sqlc.arg(from_at) AND t.at < sqlc.arg(to_at)
      AND (t.kind = 'state' OR (t.actor_kind IS NOT NULL AND (t.flags_before # t.flags_after) & 1 <> 0))
    ORDER BY t.at, t.id LIMIT 501) w
) x
ORDER BY m.ord, x.before DESC, x.at;

-- IncidentLaneNotifications is each member's alert notifications in [from_at, to_at), oldest
-- first, at most 201 (more: truncated), with their job's integration kind and outcome.
-- name: IncidentLaneNotifications :many
SELECT m.ord::bigint AS ord, n.at, n.sent_as, j.integration_kind, j.outcome
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[])) WITH ORDINALITY AS m(rule_id, labels_hash, ord)
CROSS JOIN LATERAL (
  SELECT x.org_id, x.at, x.job_id, x.sent_as FROM alert_notifications x
  WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = m.rule_id AND x.labels_hash = m.labels_hash
    AND x.at >= sqlc.arg(from_at) AND x.at < sqlc.arg(to_at)
  ORDER BY x.at, x.job_id LIMIT 201) n
CROSS JOIN LATERAL (SELECT l.integration_kind, l.outcome FROM notification_job_log l
  WHERE l.org_id = n.org_id AND l.at = n.at AND l.job_id = n.job_id LIMIT 1) j
ORDER BY m.ord, n.at;

-- GrouperStateShare takes the grouper's state row FOR SHARE (a human resolve, #695 §4.3): it waits
-- for a grouper visit in flight, and a later visit waits for the resolve. No row: no grouper.
-- name: GrouperStateShare :many
SELECT 1::int AS one FROM incident_grouper_state WHERE org_id = sqlc.arg(org_id) FOR SHARE;

-- name: AckIncident :exec
UPDATE incidents SET acked_at = sqlc.arg(at), acked_by = sqlc.arg(actor) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- name: UnackIncident :exec
UPDATE incidents SET acked_at = NULL, acked_by = NULL, unacked_at = sqlc.arg(at) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- LeaveIncidentMembers ends every active member of the incident at at (never before its last
-- enter) and returns them.
-- name: LeaveIncidentMembers :many
UPDATE incident_alerts SET active = false, left_at = greatest(sqlc.arg(at)::timestamptz, last_enter_at)
WHERE org_id = sqlc.arg(org_id) AND incident_id = sqlc.arg(id) AND active
RETURNING rule_id, labels_hash;

-- ResolveIncident resolves the incident at at by actor (after its members left: the guard freezes
-- them from here).
-- name: ResolveIncident :exec
UPDATE incidents SET status = 'resolved', resolved_at = sqlc.arg(at), resolved_by = sqlc.arg(actor),
  last_activity_at = greatest(last_activity_at, sqlc.arg(at)::timestamptz)
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- IncidentOriginEntity is the incident's origin entity ('' none) for owner-of-origin routing
-- (#703), in the dispatcher's flush transaction.
-- name: IncidentOriginEntity :one
SELECT coalesce(origin_entity_key, '')::text AS entity FROM incidents WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);
