-- The alert events (#792 §3.2, T16-043, T11 §4.13.6): one event is one run of one instance in
-- firing, nodata or error, read from alert_transitions as stored. Every statement runs in the history
-- service's organisation-bound READ ONLY snapshot (RLS, the alert_history floor) and names org_id
-- (T11-002). A state row that enters one of the three states begins an event; the instance's next
-- state row, or a deletion of its rule before that, ends it (the service cuts at deletions).
-- Evaluator rows chain: from_since is the time of the instance's evaluator row before, whatever its
-- kind, so the first one after a time names the state at that time. A human row's from_since is the
-- start of the run it was written in.

-- EventRules is every rule of the organisation, deleted too, with its creation, its newest resume (or restore) and
-- what its head says: the read check is asked about all of them before anything else is read.
-- name: EventRules :many
SELECT r.id, r.uid, r.title, r.paused, r.deleted_at, r.last_eval_at, r.head_version, c.created_at,
       coalesce(v.spec->>'ownerTeam', '')::text AS owner_team, coalesce(v.spec->>'interval', '')::text AS interval,
       coalesce(v.spec->>'severity', '')::text AS severity,
       greatest((SELECT max(s.resumed_at) FROM rule_pause_spans s WHERE s.org_id = r.org_id AND s.rule_id = r.id),
         (SELECT max(d.restored_at) FROM alert_rule_deletions d WHERE d.org_id = r.org_id AND d.rule_id = r.id))::timestamptz AS resumed_at
FROM alert_rules r
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
CROSS JOIN LATERAL (SELECT f.created_at FROM alert_rule_versions f
                    WHERE f.org_id = r.org_id AND f.rule_id = r.id ORDER BY f.version LIMIT 1) c
WHERE r.org_id = sqlc.arg(org_id)
ORDER BY r.id;

-- EventDeletions is the past deletions of every restored rule, which are few (a rule deleted now has
-- its deleted_at).
-- name: EventDeletions :many
SELECT d.rule_id, d.deleted_at, d.restored_at FROM alert_rule_deletions d
WHERE d.org_id = sqlc.arg(org_id);

-- EventStarts is a batch of the rows that begin an event in [from, to), newest first, strictly
-- before (before_at, before_id), of every rule: only what alert_transitions_open serves is filtered
-- here, so a batch reads no more rows than it returns.
-- name: EventStarts :many
SELECT t.at, t.id, t.rule_id, t.labels_hash, t.to_state, t.severity, t.value, t.threshold, t.rule_version, t.labels::text AS labels
FROM alert_transitions t
WHERE t.org_id = sqlc.arg(org_id) AND t.kind = 'state' AND t.to_state IN ('firing','nodata','error')
  AND t.at >= sqlc.arg(from_at) AND t.at < sqlc.arg(to_at)
  AND (t.at, t.id) < (sqlc.arg(before_at)::timestamptz, sqlc.arg(before_id)::uuid)
ORDER BY t.at DESC, t.id DESC
LIMIT sqlc.arg(lim);

-- RuleEventStarts is EventStarts of each given rule, at most lim rows per rule, strictly before the
-- rule's own position (alert_transitions_rule): the service merges the rules, so no row of a rule
-- that the caller may not read is ever counted.
-- name: RuleEventStarts :many
SELECT s.at, s.id, u.rule_id::uuid AS rule_id, s.labels_hash, s.to_state, s.severity, s.value, s.threshold, s.rule_version, s.labels::text AS labels
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(before_ats)::timestamptz[]), unnest(sqlc.arg(before_ids)::uuid[]))
  AS u(rule_id, before_at, before_id)
CROSS JOIN LATERAL (
  SELECT t.at, t.id, t.labels_hash, t.to_state, t.severity, t.value, t.threshold, t.rule_version, t.labels
  FROM alert_transitions t
  WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = u.rule_id AND t.kind = 'state' AND t.to_state IN ('firing','nodata','error')
    AND t.at >= sqlc.arg(from_at) AND t.at < sqlc.arg(to_at) AND t.at <= u.before_at AND (t.at, t.id) < (u.before_at, u.before_id)
  ORDER BY t.at DESC, t.id DESC
  LIMIT sqlc.arg(lim)) s
ORDER BY u.rule_id, s.at DESC, s.id DESC;

-- EventsRunningAt is the instances that may be in a run that contains the time at_, at most lim, in key
-- order: those whose first evaluator row after it comes from an active state, and those whose own row
-- is still in a run that began before it (also of a rule deleted since, whose run has no row that ends
-- it). Each has the row that began the run (start_at, the last state row at or before at_) and what it
-- says; when that is past retention, the state's true start (since, from the instance's row) and what
-- its newest carry, or else the first row after at_, still tells. runs is false for a candidate whose
-- run did not begin before at_ after all: it is returned, so that the caller's cap counts it.
-- name: EventsRunningAt :many
WITH c AS (
  SELECT t.rule_id, t.labels_hash, NULL::timestamptz AS since
  FROM alert_transitions t
  WHERE t.org_id = sqlc.arg(org_id) AND t.from_state IN ('firing','nodata','error') AND t.from_since <= sqlc.arg(at_)::timestamptz
    AND t.at > sqlc.arg(at_)::timestamptz AND (sqlc.arg(read_all)::boolean OR t.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]))
  UNION ALL
  SELECT i.rule_id, i.labels_hash, i.state_since
  FROM alert_instances i JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id
  WHERE i.org_id = sqlc.arg(org_id) AND i.state IN ('firing','nodata','error') AND i.state_since < sqlc.arg(at_)::timestamptz
    AND (r.deleted_at IS NULL OR r.deleted_at > sqlc.arg(at_)::timestamptz)
    AND (sqlc.arg(read_all)::boolean OR i.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]))
), k AS (
  SELECT c.rule_id, c.labels_hash, max(c.since)::timestamptz AS since FROM c
  GROUP BY c.rule_id, c.labels_hash ORDER BY c.rule_id, c.labels_hash LIMIT sqlc.arg(lim)
)
SELECT k.rule_id, k.labels_hash, k.since,
       s.at AS start_at, coalesce(s.to_state, n.state, i.state, '')::text AS state,
       coalesce(s.severity, y.severity, n.severity, '')::text AS severity, s.value, s.threshold,
       coalesce(s.rule_version, y.rule_version, n.rule_version, 0)::bigint AS rule_version,
       coalesce(s.labels, y.labels, n.labels, i.labels, '{}'::jsonb)::text AS labels,
       (s.at IS NULL OR (s.to_state IN ('firing','nodata','error') AND s.at < sqlc.arg(at_)::timestamptz))::boolean AS runs
FROM k
LEFT JOIN alert_instances i ON i.org_id = sqlc.arg(org_id) AND i.rule_id = k.rule_id AND i.labels_hash = k.labels_hash AND k.since IS NOT NULL
LEFT JOIN LATERAL (
  SELECT t.at, t.to_state, t.severity, t.value, t.threshold, t.rule_version, t.labels FROM alert_transitions t
  WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = k.rule_id AND t.labels_hash = k.labels_hash AND t.kind = 'state'
    AND t.at <= sqlc.arg(at_)::timestamptz
  ORDER BY t.at DESC, t.id DESC LIMIT 1) s ON true
LEFT JOIN LATERAL (
  SELECT x.severity, x.rule_version, x.labels FROM alert_transition_carries x
  WHERE s.at IS NULL AND k.since IS NOT NULL AND x.org_id = sqlc.arg(org_id) AND x.rule_id = k.rule_id AND x.labels_hash = k.labels_hash
    AND x.state_since = k.since
  ORDER BY x.at DESC LIMIT 1) y ON true
LEFT JOIN LATERAL (
  SELECT t.from_state AS state, t.severity, t.rule_version, t.labels FROM alert_transitions t
  WHERE s.at IS NULL AND t.org_id = sqlc.arg(org_id) AND t.rule_id = k.rule_id AND t.labels_hash = k.labels_hash
    AND t.at > sqlc.arg(at_)::timestamptz
  ORDER BY t.at, t.id LIMIT 1) n ON true
ORDER BY k.rule_id, k.labels_hash;

-- EventEnds is, by position (from 1) in the arrays, each run's end: the first state row after its
-- start (or after the time after_at, when the start is past retention), with the flags before it.
-- name: EventEnds :many
SELECT u.ord::bigint AS ord, e.at, e.to_state, e.flags_before
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[]), unnest(sqlc.arg(after_ats)::timestamptz[]))
  WITH ORDINALITY AS u(rule_id, labels_hash, after_at, ord)
CROSS JOIN LATERAL (
  SELECT t.at, t.to_state, t.flags_before FROM alert_transitions t
  WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = u.rule_id AND t.labels_hash = u.labels_hash AND t.kind = 'state' AND t.at > u.after_at
  ORDER BY t.at, t.id LIMIT 1) e;

-- EventAcks is, by position, the last ack or unack written in each run: a human row whose from_since
-- lies in [since_from, since_to] (both the run's start; from the beginning to the floor when the
-- start is past retention), whatever its own time, which a late tick can put after the run's end. An
-- ack is never an hour before the start that it names (the clocks' skew), which prunes the leaves.
-- name: EventAcks :many
SELECT u.ord::bigint AS ord, a.at, (a.flags_after & 1 <> 0)::boolean AS acked, a.actor_id
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[]), unnest(sqlc.arg(since_froms)::timestamptz[]),
    unnest(sqlc.arg(since_tos)::timestamptz[])) WITH ORDINALITY AS u(rule_id, labels_hash, since_from, since_to, ord)
CROSS JOIN LATERAL (
  SELECT t.at, t.flags_after, t.actor_id FROM alert_transitions t
  WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = u.rule_id AND t.labels_hash = u.labels_hash AND t.kind = 'flag' AND t.actor_kind IS NOT NULL
    AND t.from_since >= u.since_from AND t.from_since <= u.since_to AND t.at >= u.since_from - interval '1 hour'
  ORDER BY t.at DESC, t.id DESC LIMIT 1) a;

-- EventInstances is the instances' own rows, for the runs that no state row ends.
-- name: EventInstances :many
SELECT i.rule_id, i.labels_hash, i.state, i.state_since, i.flags, i.acked_by, i.acked_at, i.episode, i.acked_episode
FROM alert_instances i
JOIN ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[])) AS u(rule_id, labels_hash)
  ON i.rule_id = u.rule_id AND i.labels_hash = u.labels_hash
WHERE i.org_id = sqlc.arg(org_id);

-- EventsLive is a batch of the alerts that fire now, of live rules, begun before to, newest first,
-- strictly before the position: each with the row that began it, else its newest carry (the start is
-- past retention), else nothing (the rule's head then tells the severity). A run that a past
-- deletion of its rule has cut is over, although the restored rule has not been evaluated yet.
-- name: EventsLive :many
SELECT i.rule_id, i.labels_hash, i.state_since, s.at AS start_at, coalesce(s.severity, y.severity, '')::text AS severity, s.value, s.threshold,
       coalesce(s.rule_version, y.rule_version, 0)::bigint AS rule_version, coalesce(s.labels, y.labels, i.labels)::text AS labels
FROM (
  SELECT x.org_id, x.rule_id, x.labels_hash, x.state_since, x.labels
  FROM alert_instances x JOIN alert_rules r ON r.org_id = x.org_id AND r.id = x.rule_id AND r.deleted_at IS NULL
  WHERE x.org_id = sqlc.arg(org_id) AND x.state = 'firing' AND x.state_since < sqlc.arg(to_at)::timestamptz
    AND (sqlc.arg(read_all)::boolean OR x.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]))
    AND (x.state_since, x.rule_id, x.labels_hash) < (sqlc.arg(before_since)::timestamptz, sqlc.arg(before_rule)::uuid, sqlc.arg(before_hash)::bytea)
    AND NOT EXISTS (SELECT 1 FROM alert_rule_deletions d WHERE d.org_id = x.org_id AND d.rule_id = x.rule_id AND d.restored_at > x.state_since)
  ORDER BY x.state_since DESC, x.rule_id DESC, x.labels_hash DESC
  LIMIT sqlc.arg(lim)) i
LEFT JOIN LATERAL (
  SELECT t.at, t.severity, t.value, t.threshold, t.rule_version, t.labels FROM alert_transitions t
  WHERE t.org_id = i.org_id AND t.rule_id = i.rule_id AND t.labels_hash = i.labels_hash AND t.at = i.state_since AND t.kind = 'state'
  LIMIT 1) s ON true
LEFT JOIN LATERAL (
  SELECT c.severity, c.rule_version, c.labels FROM alert_transition_carries c
  WHERE s.at IS NULL AND c.org_id = i.org_id AND c.rule_id = i.rule_id AND c.labels_hash = i.labels_hash AND c.state_since = i.state_since
  ORDER BY c.at DESC LIMIT 1) y ON true
ORDER BY i.state_since DESC, i.rule_id DESC, i.labels_hash DESC;

-- EventsFiringNow counts the alerts that fire now of the live rules given, by EventsLive's rule.
-- name: EventsFiringNow :one
SELECT count(*)::bigint AS n
FROM alert_instances x JOIN alert_rules r ON r.org_id = x.org_id AND r.id = x.rule_id AND r.deleted_at IS NULL
WHERE x.org_id = sqlc.arg(org_id) AND x.state = 'firing' AND (sqlc.arg(read_all)::boolean OR x.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]))
  AND NOT EXISTS (SELECT 1 FROM alert_rule_deletions d WHERE d.org_id = x.org_id AND d.rule_id = x.rule_id AND d.restored_at > x.state_since);

-- EventRuleLabels is the names of the labels that the given versions of rules set themselves.
-- name: EventRuleLabels :many
SELECT v.rule_id, v.version, ARRAY(SELECT jsonb_object_keys(CASE jsonb_typeof(v.spec->'labels') WHEN 'object' THEN v.spec->'labels' ELSE '{}'::jsonb END))::text[] AS names
FROM alert_rule_versions v
JOIN ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(versions)::bigint[])) AS u(rule_id, version)
  ON v.rule_id = u.rule_id AND v.version = u.version
WHERE v.org_id = sqlc.arg(org_id);

-- EvalGaps is the runs of whole hours in [lo, hi) without a recorded evaluation (alert_replay_hours),
-- newest first; since is the organisation's first recorded hour (EventCoverage).
-- name: EvalGaps :many
WITH m AS (
  SELECT g.h, g.h + row_number() OVER (ORDER BY g.h DESC) * interval '1 hour' AS island
  FROM generate_series(sqlc.arg(lo)::timestamptz, sqlc.arg(hi)::timestamptz - interval '1 hour', interval '1 hour') AS g(h)
  WHERE NOT EXISTS (SELECT 1 FROM alert_replay_hours x WHERE x.org_id = sqlc.arg(org_id) AND x.hour = g.h))
SELECT min(m.h)::timestamptz AS from_at, (max(m.h) + interval '1 hour')::timestamptz AS to_at FROM m
GROUP BY m.island ORDER BY 1 DESC LIMIT sqlc.arg(lim);

-- EventCoverage is the start of the organisation's recorded evaluation hours (no row: none).
-- name: EventCoverage :many
SELECT c.since FROM alert_replay_coverage c WHERE c.org_id = sqlc.arg(org_id);

-- EventRuleByUID is EventRules of one rule, for the page of one event.
-- name: EventRuleByUID :many
SELECT r.id, r.uid, r.title, r.paused, r.deleted_at, r.last_eval_at, r.head_version, c.created_at,
       coalesce(v.spec->>'ownerTeam', '')::text AS owner_team, coalesce(v.spec->>'interval', '')::text AS interval,
       coalesce(v.spec->>'severity', '')::text AS severity,
       greatest((SELECT max(s.resumed_at) FROM rule_pause_spans s WHERE s.org_id = r.org_id AND s.rule_id = r.id),
         (SELECT max(d.restored_at) FROM alert_rule_deletions d WHERE d.org_id = r.org_id AND d.rule_id = r.id))::timestamptz AS resumed_at
FROM alert_rules r
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
CROSS JOIN LATERAL (SELECT f.created_at FROM alert_rule_versions f
                    WHERE f.org_id = r.org_id AND f.rule_id = r.id ORDER BY f.version LIMIT 1) c
WHERE r.org_id = sqlc.arg(org_id) AND r.uid = sqlc.arg(uid)::text;

-- EventAt is what the stored rows say of an instance at the time at_: the last state row at or before
-- it (start_at, …); without one, the state row after it (next_at, whose from_state is the state then)
-- and the instance's own row with its newest carry (since), which still know a run whose start is past
-- retention.
-- name: EventAt :one
SELECT s.at AS start_at, coalesce(s.id, '00000000-0000-0000-0000-000000000000'::uuid)::uuid AS start_id, coalesce(s.to_state, '')::text AS start_state,
       n.at AS next_at, coalesce(n.from_state, '')::text AS next_from, i.state_since AS since, coalesce(i.state, '')::text AS state,
       coalesce(s.severity, n.severity, y.severity, '')::text AS severity, s.value, s.threshold,
       coalesce(s.rule_version, n.rule_version, y.rule_version, 0)::bigint AS rule_version,
       coalesce(s.labels, n.labels, y.labels, i.labels, '{}'::jsonb)::text AS labels
FROM (SELECT 1) AS one
LEFT JOIN LATERAL (
  SELECT t.at, t.id, t.to_state, t.severity, t.value, t.threshold, t.rule_version, t.labels FROM alert_transitions t
  WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash) AND t.kind = 'state'
    AND t.at <= sqlc.arg(at_)::timestamptz
  ORDER BY t.at DESC, t.id DESC LIMIT 1) s ON true
LEFT JOIN LATERAL (
  SELECT t.at, t.from_state, t.severity, t.rule_version, t.labels FROM alert_transitions t
  WHERE s.at IS NULL AND t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash) AND t.kind = 'state'
    AND t.at > sqlc.arg(at_)::timestamptz
  ORDER BY t.at, t.id LIMIT 1) n ON true
LEFT JOIN alert_instances i ON s.at IS NULL AND n.at IS NULL AND i.org_id = sqlc.arg(org_id) AND i.rule_id = sqlc.arg(rule_id)
  AND i.labels_hash = sqlc.arg(labels_hash)
LEFT JOIN LATERAL (
  SELECT c.severity, c.rule_version, c.labels FROM alert_transition_carries c
  WHERE i.state_since IS NOT NULL AND c.org_id = i.org_id AND c.rule_id = i.rule_id AND c.labels_hash = i.labels_hash AND c.state_since = i.state_since
  ORDER BY c.at DESC LIMIT 1) y ON true;

-- EventBeside is the instance's rows around a run that began at start_at (or, when that is past
-- retention, that is under way at it): the state row before it, the last active one before it, its oldest
-- visible state row, the next active one, and the next in the run's own state.
-- name: EventBeside :one
SELECT (SELECT t.at FROM alert_transitions t WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
          AND t.kind = 'state' AND t.at < sqlc.arg(start_at)::timestamptz ORDER BY t.at DESC, t.id DESC LIMIT 1)::timestamptz AS before_at,
       coalesce((SELECT t.to_state FROM alert_transitions t WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
          AND t.kind = 'state' AND t.at < sqlc.arg(start_at)::timestamptz ORDER BY t.at DESC, t.id DESC LIMIT 1), '')::text AS before_state,
       (SELECT t.at FROM alert_transitions t WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
          AND t.kind = 'state' AND t.to_state IN ('firing','nodata','error') AND t.at < sqlc.arg(start_at)::timestamptz ORDER BY t.at DESC, t.id DESC LIMIT 1)::timestamptz AS previous_at,
       (SELECT t.at FROM alert_transitions t WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
          AND t.kind = 'state' AND t.at <= sqlc.arg(start_at)::timestamptz ORDER BY t.at, t.id LIMIT 1)::timestamptz AS oldest_at,
       (SELECT t.at FROM alert_transitions t WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
          AND t.kind = 'state' AND t.to_state IN ('firing','nodata','error') AND t.at > sqlc.arg(start_at)::timestamptz ORDER BY t.at, t.id LIMIT 1)::timestamptz AS next_at,
       (SELECT t.at FROM alert_transitions t WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
          AND t.kind = 'state' AND t.to_state = sqlc.arg(state)::text AND t.at > sqlc.arg(start_at)::timestamptz ORDER BY t.at, t.id LIMIT 1)::timestamptz AS next_same_at;

-- EventLog is the rows of a run, newest first: the evaluator's from log_from (its start, or the pending
-- row before it) up to its end, the state row that ended it with them; and the acks written in it, by the
-- start that they name (since_from to since_to), whatever their own time.
-- name: EventLog :many
SELECT t.at, t.id, t.labels_hash, t.kind, t.from_state, t.to_state, t.flags_before, t.flags_after, t.rule_version, t.severity,
       t.data_status, t.value, t.threshold, t.entity_id, t.actor_kind, t.actor_id, t.labels::text AS labels
FROM alert_transitions t
WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
  AND t.at >= least(sqlc.arg(log_from)::timestamptz, sqlc.arg(since_from)::timestamptz - interval '1 hour')
  AND CASE WHEN t.actor_kind IS NULL
      THEN t.at >= sqlc.arg(log_from)::timestamptz AND (sqlc.narg(end_at)::timestamptz IS NULL OR t.at < sqlc.narg(end_at)::timestamptz
        OR (t.at = sqlc.narg(end_at)::timestamptz AND t.kind = 'state'))
      ELSE t.from_since >= sqlc.arg(since_from)::timestamptz AND t.from_since <= sqlc.arg(since_to)::timestamptz END
ORDER BY t.at DESC, t.id DESC
LIMIT sqlc.arg(lim);

-- EventPanels is the panels of live boards that a rule's head is linked to and that are still there,
-- with their titles.
-- name: EventPanels :many
-- audience: shared
SELECT l.board_uid, b.title AS board_title, l.panel_id, coalesce(p.panel->>'title', '')::text AS panel_title
FROM alert_rule_links l
JOIN boards b ON b.org_id = l.org_id AND b.uid = l.board_uid AND b.deleted_at IS NULL AND NOT l.board_gone
JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id AND f.owner_id IS NULL
JOIN board_versions v ON v.org_id = b.org_id AND v.board_id = b.id AND v.version = b.head_version
CROSS JOIN LATERAL (SELECT coalesce(
    jsonb_path_query_first(v.spec, '$.panels[*] ? (@.id == $id)', jsonb_build_object('id', l.panel_id)),
    jsonb_path_query_first(v.spec, '$.sections[*].panels[*] ? (@.id == $id)', jsonb_build_object('id', l.panel_id))) AS panel) p
WHERE l.org_id = sqlc.arg(org_id) AND l.rule_id = sqlc.arg(rule_id) AND p.panel IS NOT NULL
ORDER BY b.title, l.board_uid, l.panel_id;

-- EventNotifications is InstanceNotifications of one run (T16-043): the messages with the run's alert
-- state that name a start inside it; and those that name an earlier start and were sent from its start
-- until the next run in that state began (the alert went on from an earlier run). One of the latter sent
-- as resolved counts only when this run had ended by then, and not when it closes an earlier run: the
-- run at the start it names ended by itself, and it was not sent as firing again since the run after
-- that one began. With damping one message can close several runs, which the rows don't tell apart.
-- name: EventNotifications :many
SELECT n.at, n.job_id, n.labels_hash, n.starts_at, n.sent_as, n.alert_state, j.reason, j.route_id, j.integration_uid,
       j.integration_kind, j.outcome, j.attempts, j.finished_at, j.truncated, coalesce(c.uid, '')::text AS cp_uid,
       coalesce(c.name, '')::text AS cp_name, (c.id IS NULL OR c.deleted_at IS NOT NULL)::boolean AS cp_deleted
FROM (SELECT x.org_id, x.rclass, x.at, x.job_id, x.labels_hash, x.starts_at, x.sent_as, x.alert_state FROM alert_notifications x
      WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = sqlc.arg(rule_id) AND x.labels_hash = sqlc.arg(labels_hash)
        AND x.alert_state = sqlc.arg(state)::text AND x.at >= sqlc.arg(start_at)::timestamptz - interval '1 hour'
        AND (x.at, x.job_id, x.labels_hash, x.starts_at)
            < (sqlc.arg(before_at)::timestamptz, sqlc.arg(before_job)::uuid, sqlc.arg(before_hash)::bytea, sqlc.arg(before_starts)::timestamptz)
        AND CASE WHEN x.starts_at >= sqlc.arg(start_at)::timestamptz
            THEN sqlc.narg(end_at)::timestamptz IS NULL OR x.starts_at < sqlc.narg(end_at)::timestamptz
            ELSE x.at >= sqlc.arg(start_at)::timestamptz AND (sqlc.narg(next_at)::timestamptz IS NULL OR x.at < sqlc.narg(next_at)::timestamptz)
              AND (x.sent_as = 'firing' OR (sqlc.narg(end_at)::timestamptz IS NOT NULL AND x.at >= sqlc.narg(end_at)::timestamptz
                AND (sqlc.arg(damping)::boolean
                  OR coalesce((SELECT e.to_state NOT IN ('resolved','normal') FROM alert_transitions e
                       WHERE e.org_id = x.org_id AND e.rule_id = x.rule_id AND e.labels_hash = x.labels_hash AND e.kind = 'state' AND e.at > x.starts_at
                       ORDER BY e.at, e.id LIMIT 1), true)
                  OR EXISTS (SELECT 1 FROM alert_notifications f WHERE f.org_id = x.org_id AND f.rule_id = x.rule_id AND f.labels_hash = x.labels_hash
                       AND f.alert_state = x.alert_state AND f.sent_as = 'firing' AND f.starts_at = x.starts_at
                       AND f.at >= (SELECT r.at FROM alert_transitions r
                         WHERE r.org_id = x.org_id AND r.rule_id = x.rule_id AND r.labels_hash = x.labels_hash AND r.kind = 'state' AND r.to_state = x.alert_state
                           AND r.at > x.starts_at ORDER BY r.at, r.id LIMIT 1)))))
            END
      ORDER BY x.at DESC, x.job_id DESC, x.labels_hash DESC, x.starts_at DESC LIMIT sqlc.arg(lim)) n
CROSS JOIN LATERAL (SELECT l.reason, l.route_id, l.integration_uid, l.integration_kind, l.outcome, l.attempts, l.finished_at, l.truncated,
    l.contact_point_id FROM notification_job_log l
  WHERE l.org_id = n.org_id AND l.at = n.at AND l.job_id = n.job_id LIMIT 1) j
LEFT JOIN contact_points c ON c.org_id = n.org_id AND c.id = j.contact_point_id
ORDER BY n.at DESC, n.job_id DESC, n.labels_hash DESC, n.starts_at DESC;

-- JobEnds is what is known of the given jobs, made at the given times, beyond their outcome: the reason and
-- text of the decision row that ended one (that of the transaction that finished it: a digest writes one
-- for a member that it drops too, but earlier); whether a try of it has no known outcome, as its worker died, or
-- it timed out or lost its connection, so that the receiver may have taken it all the same (#840); and whether it is
-- held now, with nobody trying to send it (its last_error is held_for).
-- name: JobEnds :many
SELECT u.job_id::uuid AS job_id, coalesce(d.reason, '')::text AS reason, coalesce(d.error, '')::text AS error,
       EXISTS (SELECT 1 FROM notification_deliveries t WHERE t.org_id = sqlc.arg(org_id) AND t.job_id = u.job_id AND t.at >= u.made_at
         AND t.attempt > 0 AND (t.status = 'unknown' OR t.error_class IN ('timeout', 'connection_reset', 'canceled')))::boolean AS unknown,
       EXISTS (SELECT 1 FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.id = u.job_id AND j.done_at IS NULL
         AND j.last_error = sqlc.arg(held_for)::text)::boolean AS held
FROM ROWS FROM (unnest(sqlc.arg(job_ids)::uuid[]), unnest(sqlc.arg(made_ats)::timestamptz[]), unnest(sqlc.arg(finished_ats)::timestamptz[]))
  AS u(job_id, made_at, finished_at)
LEFT JOIN LATERAL (
  SELECT x.reason, x.error FROM notification_deliveries x
  WHERE x.org_id = sqlc.arg(org_id) AND x.job_id = u.job_id AND x.at = u.finished_at AND x.attempt = 0 AND x.status = 'expired'
  ORDER BY x.id LIMIT 1) d ON true;

-- StatesBefore is an instance's state rows before a time, newest first.
-- name: StatesBefore :many
SELECT t.at, t.to_state FROM alert_transitions t
WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash) AND t.kind = 'state'
  AND t.at < sqlc.arg(before_at)::timestamptz
ORDER BY t.at DESC, t.id DESC LIMIT sqlc.arg(lim);

-- LastTold is the last delivered message that carried an instance in a state as firing, sent in [from_at,
-- to_at) and naming a start in the same range; over: people were told after it, and before to_at, that the
-- alert it names was over.
-- name: LastTold :many
SELECT x.starts_at, x.at, coalesce(j.finished_at, x.at)::timestamptz AS delivered_at,
  EXISTS (SELECT 1 FROM alert_notifications r JOIN notification_job_log l ON l.org_id = r.org_id AND l.at = r.at AND l.job_id = r.job_id
    WHERE r.org_id = x.org_id AND r.rule_id = x.rule_id AND r.labels_hash = x.labels_hash AND r.alert_state = x.alert_state AND r.starts_at = x.starts_at
      AND r.sent_as = 'resolved' AND r.at > x.at AND r.at < sqlc.arg(to_at)::timestamptz AND l.outcome = 'delivered')::boolean AS over
FROM alert_notifications x
CROSS JOIN LATERAL (SELECT l.finished_at FROM notification_job_log l
  WHERE l.org_id = x.org_id AND l.at = x.at AND l.job_id = x.job_id AND l.outcome = 'delivered' LIMIT 1) j
WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = sqlc.arg(rule_id) AND x.labels_hash = sqlc.arg(labels_hash) AND x.alert_state = sqlc.arg(state)::text
  AND x.sent_as = 'firing' AND x.at >= sqlc.arg(from_at)::timestamptz AND x.at < sqlc.arg(to_at)::timestamptz
  AND x.starts_at >= sqlc.arg(from_at)::timestamptz AND x.starts_at < sqlc.arg(to_at)::timestamptz
ORDER BY x.at DESC, x.job_id DESC LIMIT 1;
