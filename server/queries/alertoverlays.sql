-- The board overlay read (#526 part A, T16-035): every statement runs in the request's
-- organisation-bound READ ONLY snapshot (RLS, the alert_history floor) and names org_id
-- explicitly (T11-002).

-- BoardLinkBatch is one batch of a board's links to live rules (unlinked links are not shown on
-- any board), each with its rule's head fields, keyset on (rule_id, panel_id) ascending. The
-- query refs are the head spec's queries' refs in spec order.
-- name: BoardLinkBatch :many
SELECT l.rule_id, l.panel_id, l.refs, l.link_state, coalesce(l.drift, '')::text AS drift,
       r.uid, r.kind, r.title, r.paused,
       (r.kind <> 'absence' AND coalesce(r.last_eval_status, '') IN ('noData', 'noLines'))::boolean AS missing, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team,
       coalesce(v.spec->>'severity', '')::text AS severity, coalesce(v.spec->>'for', '0')::text AS for_dur,
       coalesce(v.spec->'condition', '{}'::jsonb)::text AS condition,
       coalesce(ARRAY(SELECT q.value->>'ref' FROM jsonb_array_elements(coalesce(v.spec->'queries', '[]'::jsonb)) WITH ORDINALITY AS q(value, n)
                      ORDER BY q.n), '{}')::text[] AS query_refs
FROM alert_rule_links l
JOIN alert_rules r ON r.org_id = l.org_id AND r.id = l.rule_id AND r.deleted_at IS NULL
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE l.org_id = sqlc.arg(org_id) AND l.board_uid = sqlc.arg(board_uid) AND l.link_state <> 'unlinked'
  AND (l.rule_id, l.panel_id) > (sqlc.arg(after_rule)::uuid, sqlc.arg(after_panel)::text)
ORDER BY l.rule_id, l.panel_id
LIMIT sqlc.arg(lim);

-- RuleInstanceCounts counts the live instances of the given rules by state and the silenced and
-- maintenance bits (flags & 6), and of each how many of those that fire have no data any more, since when the first (as ListRules does).
-- name: RuleInstanceCounts :many
SELECT i.rule_id, i.state, (i.flags & 6)::smallint AS flags, count(*)::bigint AS n,
       count(*) FILTER (WHERE i.state IN ('firing', 'error') AND i.eval_state->>'missed' = '3' AND (i.state = 'firing' OR coalesce(i.eval_state->>'openSince', '0') <> '0'))::bigint AS stopped,
       coalesce(min((i.eval_state->>'noDataSince')::bigint)
         FILTER (WHERE i.state IN ('firing', 'error') AND i.eval_state->>'missed' = '3' AND (i.state = 'firing' OR coalesce(i.eval_state->>'openSince', '0') <> '0')), 0)::bigint AS stopped_since
FROM alert_instances i
WHERE i.org_id = sqlc.arg(org_id) AND i.rule_id = ANY(sqlc.arg(rule_ids)::uuid[])
GROUP BY i.rule_id, i.state, (i.flags & 6);

-- RuleWindowRows is each given rule's rows of either kind in [from, to), newest first, at most
-- lim per rule (one more than the caller's cap; served by alert_transitions_rule). One statement
-- for every rule of the board, each rule's own scan bounded by its LIMIT.
-- name: RuleWindowRows :many
SELECT u.rule_id::uuid AS rule_id, t.at, t.labels_hash, t.from_state, t.to_state, t.flags_before, t.flags_after
FROM unnest(sqlc.arg(rule_ids)::uuid[]) AS u(rule_id)
CROSS JOIN LATERAL (
  SELECT x.at, x.id, x.labels_hash, x.from_state, x.to_state, x.flags_before, x.flags_after
  FROM alert_transitions x
  WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = u.rule_id AND x.at >= sqlc.arg(from_at) AND x.at < sqlc.arg(to_at)
  ORDER BY x.at DESC, x.id DESC
  LIMIT sqlc.arg(lim)) t
ORDER BY u.rule_id, t.at DESC, t.id DESC;

-- RuleBoundaryRows is the raw scan of each given rule's rows of either kind at to or later,
-- oldest first, at most lim per rule; the caller keeps each key's first row and reads one more
-- than its cap to know the scan was complete.
-- name: RuleBoundaryRows :many
SELECT u.rule_id::uuid AS rule_id, t.at, t.labels_hash, t.from_state, t.to_state, t.flags_before, t.flags_after
FROM unnest(sqlc.arg(rule_ids)::uuid[]) AS u(rule_id)
CROSS JOIN LATERAL (
  SELECT x.at, x.id, x.labels_hash, x.from_state, x.to_state, x.flags_before, x.flags_after
  FROM alert_transitions x
  WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = u.rule_id AND x.at >= sqlc.arg(to_at)
  ORDER BY x.at, x.id
  LIMIT sqlc.arg(lim)) t
ORDER BY u.rule_id, t.at, t.id;

-- RuleLiveInstances is the given rules' live instances: key, state, flags and the time of the
-- last row.
-- name: RuleLiveInstances :many
SELECT i.rule_id, i.labels_hash, i.state, i.flags, i.history_since, i.is_placeholder
FROM alert_instances i
WHERE i.org_id = sqlc.arg(org_id) AND i.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]);

-- HistoryFloor is the transaction's alert history floor: rows before it are hidden by RLS.
-- name: HistoryFloor :one
SELECT pulsus_floor('alert_history')::timestamptz AS floor;

-- LiveRuleQueryBatch is one batch of the organisation's live rules (#647, the Explore overlay
-- read), each with its head's fields, condition and queries (JSON), keyset on the rule id
-- ascending (the primary key: no new index). The batch's rules are chosen before the join, so
-- each statement reads the head specs of its own rules only.
-- name: LiveRuleQueryBatch :many
SELECT r.id AS rule_id, r.uid, r.kind, r.title, r.paused,
       (r.kind <> 'absence' AND coalesce(r.last_eval_status, '') IN ('noData', 'noLines'))::boolean AS missing,
       coalesce(v.spec->>'ownerTeam', '')::text AS owner_team, coalesce(v.spec->>'severity', '')::text AS severity,
       coalesce(v.spec->>'for', '0')::text AS for_dur, coalesce(v.spec->>'tenant', '')::text AS tenant,
       coalesce(v.spec->'condition', '{}'::jsonb)::text AS condition, coalesce(v.spec->'queries', '[]'::jsonb)::text AS queries
FROM (SELECT x.org_id, x.id, x.uid, x.kind, x.title, x.paused, x.last_eval_status, x.head_version
      FROM alert_rules x
      WHERE x.org_id = sqlc.arg(org_id) AND x.deleted_at IS NULL AND x.id > sqlc.arg(after_rule)::uuid
      ORDER BY x.id
      LIMIT sqlc.arg(lim)) r
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
ORDER BY r.id;
