-- The evaluator's statements (#569, T11 §4.6, §4.13.1). Every statement runs in an
-- organisation-bound transaction (RLS); the writes run in the leader's fenced transaction and take
-- the organisation from pulsus_org(). rules_for_eval is the only cross-organisation read: a
-- definer that returns ids, versions and metadata, never a spec.

-- name: RulesForEval :many
SELECT org_id::uuid AS org_id, rule_id::uuid AS rule_id, uid::text AS uid, head_version::bigint AS head_version,
       paused::boolean AS paused, owner_sa_id::uuid AS owner_sa_id, owner_team_id::uuid AS owner_team_id,
       last_eval_at::timestamptz AS last_eval_at
FROM public.rules_for_eval(1, 0);

-- name: RuleSpecsAt :many
SELECT v.rule_id, v.version, v.spec, v.schema_version
FROM alert_rule_versions v
JOIN ROWS FROM (
    unnest(sqlc.arg(ids)::uuid[]),
    unnest(sqlc.arg(vers)::bigint[])) AS u(id, ver) ON v.rule_id = u.id AND v.version = u.ver
WHERE v.org_id = sqlc.arg(org_id);

-- RuleTickState is a rule's pause flag (#616) and evaluation epoch (#682) as a tick starts: the
-- tick does not trust the cached rule, whose refresh is debounced. A deleted rule reads as not
-- paused, with its epoch; no row reads as (false, 0).
-- name: RuleTickState :one
SELECT coalesce(bool_or(paused AND deleted_at IS NULL), false)::boolean AS paused, coalesce(max(eval_epoch), 0)::bigint AS epoch
FROM alert_rules WHERE org_id = $1 AND id = $2;

-- name: RuleEvalMarks :many
SELECT id, last_eval_at FROM alert_rules WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- MarkEvaluated moves each rule's mark forward only, and only while the rule's evaluation epoch is
-- the one its tick read as it started (#682; -1 skips the check); the rules it returns are the
-- ones whose other rows the batch writes (a batch committed twice writes nothing the second time).
-- An UPDATE waits on a restore holding the rule's row and then re-checks its epoch.
-- name: MarkEvaluated :many
UPDATE alert_rules r SET last_eval_at = u.at, last_eval_status = u.st
FROM ROWS FROM (
    unnest(sqlc.arg(ids)::uuid[]),
    unnest(sqlc.arg(ats)::timestamptz[]),
    unnest(sqlc.arg(sts)::text[]),
    unnest(sqlc.arg(eps)::bigint[])) AS u(id, at, st, ep)
WHERE r.org_id = pulsus_org() AND r.id = u.id AND (r.last_eval_at IS NULL OR r.last_eval_at < u.at)
  AND (u.ep < 0 OR r.eval_epoch = u.ep)
RETURNING r.id;

-- UpsertInstances writes the leader's columns; it never writes acked_by, acked_at, incident_id or
-- entity_id, and keeps the API's ack bit (T16 §4.3). flap_ring comes as a JSON array of unix ms.
-- SettlePauseSpans (#616) settles each given rule's resumed, unsettled pause spans at its tick: the
-- tick ran unpaused after the resume and left no instance Paused or awaiting damping confirmation.
-- name: SettlePauseSpans :exec
UPDATE rule_pause_spans s SET settled_at = u.at
FROM ROWS FROM (unnest(sqlc.arg(ids)::uuid[]), unnest(sqlc.arg(ats)::timestamptz[])) AS u(id, at)
WHERE s.org_id = pulsus_org() AND s.rule_id = u.id AND s.settled_at IS NULL AND s.resumed_at IS NOT NULL AND s.resumed_at < u.at;

-- name: UpsertInstances :exec
INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, is_placeholder, state, state_since, active_at,
  last_eval_at, last_value, fired_at, resolved_at, flags, flap_ring, fencing, eval_state, history_since, idle_since)
SELECT pulsus_org(), u.rule_id, u.labels_hash, u.labels::jsonb, u.series_labels::jsonb, u.is_placeholder, u.state, u.state_since, u.active_at,
  u.last_eval_at, CASE WHEN u.has_value THEN u.last_value END, u.fired_at, u.resolved_at, u.flags,
  ARRAY(SELECT to_timestamp(x::bigint / 1000.0) FROM jsonb_array_elements_text(u.flap_ring::jsonb) AS x),
  sqlc.arg(fencing)::bigint, u.eval_state::jsonb, u.history_since, u.idle_since
FROM ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(labels)::text[]),
    unnest(sqlc.arg(series_labels)::text[]),
    unnest(sqlc.arg(placeholders)::boolean[]),
    unnest(sqlc.arg(states)::text[]),
    unnest(sqlc.arg(state_sinces)::timestamptz[]),
    unnest(sqlc.arg(active_ats)::timestamptz[]),
    unnest(sqlc.arg(last_eval_ats)::timestamptz[]),
    unnest(sqlc.arg(last_values)::float8[]),
    unnest(sqlc.arg(has_values)::boolean[]),
    unnest(sqlc.arg(fired_ats)::timestamptz[]),
    unnest(sqlc.arg(resolved_ats)::timestamptz[]),
    unnest(sqlc.arg(flags)::smallint[]),
    unnest(sqlc.arg(flap_rings)::text[]),
    unnest(sqlc.arg(eval_states)::text[]),
    unnest(sqlc.arg(history_sinces)::timestamptz[]),
    unnest(sqlc.arg(idle_sinces)::timestamptz[]))
  AS u(rule_id, labels_hash, labels, series_labels, is_placeholder, state, state_since, active_at, last_eval_at, last_value, has_value,
       fired_at, resolved_at, flags, flap_ring, eval_state, history_since, idle_since)
ON CONFLICT (org_id, rule_id, labels_hash) DO UPDATE SET labels = EXCLUDED.labels,
  series_labels = EXCLUDED.series_labels, is_placeholder = EXCLUDED.is_placeholder,
  state = EXCLUDED.state, state_since = EXCLUDED.state_since, active_at = EXCLUDED.active_at,
  last_eval_at = EXCLUDED.last_eval_at, last_value = EXCLUDED.last_value, fired_at = EXCLUDED.fired_at,
  resolved_at = EXCLUDED.resolved_at, flags = (alert_instances.flags & 1) | EXCLUDED.flags,
  flap_ring = EXCLUDED.flap_ring, fencing = EXCLUDED.fencing, eval_state = EXCLUDED.eval_state,
  history_since = EXCLUDED.history_since, idle_since = EXCLUDED.idle_since;

-- DeleteInstances deletes Normal rows only (never effectively acked, #640 §4.2: a stale ack bit
-- does not pin a row); it returns the keys it deleted.
-- name: DeleteInstances :many
DELETE FROM alert_instances i
USING ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[])) AS u(rule_id, labels_hash)
WHERE i.org_id = pulsus_org() AND i.rule_id = u.rule_id AND i.labels_hash = u.labels_hash
  AND i.state = 'normal'
RETURNING i.rule_id, i.labels_hash;

-- name: InsertTransitions :exec
INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
  from_since, flags_before, flags_after, active_at, value, threshold, severity, tenant_binding_id, labels, fencing, data_status)
SELECT pulsus_org(), pulsus_rclass('alert_history'), u.at, u.id, u.rule_id, u.rule_version, u.labels_hash, u.kind, u.from_state, u.to_state,
  u.from_since, u.flags_before, u.flags_after, u.active_at, CASE WHEN u.has_value THEN u.value END,
  CASE WHEN u.has_threshold THEN u.threshold END, u.severity, u.binding, u.labels::jsonb,
  sqlc.arg(fencing)::bigint, u.data_status
FROM ROWS FROM (
    unnest(sqlc.arg(ats)::timestamptz[]),
    unnest(sqlc.arg(ids)::uuid[]),
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(rule_versions)::bigint[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(kinds)::text[]),
    unnest(sqlc.arg(from_states)::text[]),
    unnest(sqlc.arg(to_states)::text[]),
    unnest(sqlc.arg(from_sinces)::timestamptz[]),
    unnest(sqlc.arg(flags_befores)::smallint[]),
    unnest(sqlc.arg(flags_afters)::smallint[]),
    unnest(sqlc.arg(active_ats)::timestamptz[]),
    unnest(sqlc.arg(vals)::float8[]),
    unnest(sqlc.arg(has_values)::boolean[]),
    unnest(sqlc.arg(thresholds)::float8[]),
    unnest(sqlc.arg(has_thresholds)::boolean[]),
    unnest(sqlc.arg(severities)::text[]),
    unnest(sqlc.arg(bindings)::uuid[]),
    unnest(sqlc.arg(labels)::text[]),
    unnest(sqlc.arg(data_statuses)::text[]))
  AS u(at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state, from_since, flags_before, flags_after,
       active_at, value, has_value, threshold, has_threshold, severity, binding, labels, data_status)
ON CONFLICT DO NOTHING;

-- InsertEvents returns the ids it inserted (a replayed idem_key inserts nothing): the tick
-- transaction stamps them visible last (StampEventsVisible).
-- name: InsertEvents :many
INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body)
SELECT pulsus_org(), u.rule_id, u.labels_hash, u.kind, u.idem_key, sqlc.arg(fencing)::bigint, u.body::jsonb
FROM ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(kinds)::text[]),
    unnest(sqlc.arg(idem_keys)::bytea[]),
    unnest(sqlc.arg(bodies)::text[])) AS u(rule_id, labels_hash, kind, idem_key, body)
ON CONFLICT (org_id, idem_key) DO NOTHING
RETURNING id;

-- StampEventsVisible is the tick transaction's last statement before COMMIT (ADR-0076): the
-- dispatcher's GroupWait runs from this stamp. clock_timestamp(), not now(): now() is the
-- transaction's start.
-- name: StampEventsVisible :exec
UPDATE alert_events SET visible_at = clock_timestamp() WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::bigint[]);

-- UpsertEvalStat adds one rule tick to the row of its hour (the organisation's eval_health class): the counters and the
-- duration sum add, the maximum is kept, and a missed range is appended (never truncated).
-- name: UpsertEvalStat :batchexec
INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, missed_ranges, dur_sum_ms, dur_max_ms)
VALUES (pulsus_org(), pulsus_rclass('eval_health'), sqlc.arg(hour), sqlc.arg(rule_id), 1, sqlc.arg(errors)::int, sqlc.arg(late)::int, sqlc.arg(missed)::int,
  sqlc.arg(ranges)::jsonb, sqlc.arg(dur_ms)::bigint, sqlc.arg(dur_max_ms)::int)
ON CONFLICT (org_id, rclass, hour, rule_id) DO UPDATE SET evals = rule_eval_stats.evals + 1,
  errors = rule_eval_stats.errors + EXCLUDED.errors, late = rule_eval_stats.late + EXCLUDED.late,
  missed = rule_eval_stats.missed + EXCLUDED.missed, missed_ranges = rule_eval_stats.missed_ranges || EXCLUDED.missed_ranges,
  dur_sum_ms = rule_eval_stats.dur_sum_ms + EXCLUDED.dur_sum_ms,
  dur_max_ms = greatest(rule_eval_stats.dur_max_ms, EXCLUDED.dur_max_ms);
