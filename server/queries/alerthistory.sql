-- The alert state and history read side (#576 part A, T11 §4.13.6, T16 §5.1). Every statement
-- runs in an organisation-bound transaction (RLS, the alert_history floor) and names org_id
-- explicitly (T11-002). The reads run in one READ ONLY snapshot; FreezeJobLog and FreezeMembers run
-- in the delivery worker's freeze transaction.

-- name: RuleAnyByUID :one
-- A rule by uid, deleted or not (uids are never reused): the history routes serve deleted rules.
SELECT id, uid, title, paused, (deleted_at IS NOT NULL)::boolean AS deleted, last_eval_at, coalesce(last_eval_status, '')::text AS last_eval_status
FROM alert_rules WHERE org_id = $1 AND uid = $2;

-- InstanceKeys is one batch of the instance list's scan (#576 review r1 #4): only the keys and the
-- labels (the matchers' input) of the live rules' instances (every uid when rule_uids is empty)
-- whose state is in states, keyset on (rule_id, labels_hash) ascending, strictly after the
-- cursor. The display fields are read for the matching rows only (InstancesByKeys, RuleDisplay).
-- Only the rules the caller may read are scanned (T11-024, #530): read_all, or a (read_ids[i],
-- read_teams[i]) pair matching the rule's id and its head's owner team in this snapshot.
-- name: InstanceKeys :many
SELECT i.rule_id, i.labels_hash, i.labels::text AS labels
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
WHERE i.org_id = sqlc.arg(org_id)
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (cardinality(sqlc.arg(rule_uids)::text[]) = 0 OR r.uid = ANY(sqlc.arg(rule_uids)::text[]))
  AND i.state = ANY(sqlc.arg(states)::text[])
  AND (i.rule_id, i.labels_hash) > (sqlc.arg(after_rule)::uuid, sqlc.arg(after_hash)::bytea)
ORDER BY i.rule_id, i.labels_hash
LIMIT sqlc.arg(lim);

-- ActiveInstanceKeys is InstanceKeys under the default state filter (every state but normal),
-- served by the partial index alert_instances_active.
-- name: ActiveInstanceKeys :many
SELECT i.rule_id, i.labels_hash, i.labels::text AS labels
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
WHERE i.org_id = sqlc.arg(org_id) AND i.state <> 'normal'
  AND (sqlc.arg(read_all)::boolean OR EXISTS (
         SELECT 1 FROM alert_rule_versions rv, ROWS FROM (unnest(sqlc.arg(read_ids)::uuid[]), unnest(sqlc.arg(read_teams)::text[])) AS rs(id, team)
         WHERE rv.org_id = r.org_id AND rv.rule_id = r.id AND rv.version = r.head_version
           AND rs.id = r.id AND rs.team = coalesce(rv.spec->>'ownerTeam', '')))
  AND (cardinality(sqlc.arg(rule_uids)::text[]) = 0 OR r.uid = ANY(sqlc.arg(rule_uids)::text[]))
  AND (i.rule_id, i.labels_hash) > (sqlc.arg(after_rule)::uuid, sqlc.arg(after_hash)::bytea)
ORDER BY i.rule_id, i.labels_hash
LIMIT sqlc.arg(lim);

-- InstancesByKeys reads the display fields of the given instances of live rules (their labels,
-- severity and annotations are read elsewhere: the scan's labels, the rule's head once).
-- name: InstancesByKeys :many
SELECT r.uid, i.rule_id, i.labels_hash, i.is_placeholder, i.state, i.state_since, i.active_at, i.fired_at, i.resolved_at,
       i.last_eval_at, i.last_value, i.flags, coalesce(i.eval_state->>'data', '')::text AS data, i.entity_id, i.acked_by, i.acked_at,
       i.episode, i.acked_episode
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
JOIN ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[])) AS u(rule_id, labels_hash)
  ON i.rule_id = u.rule_id AND i.labels_hash = u.labels_hash
WHERE i.org_id = sqlc.arg(org_id);

-- RuleDisplay is the title, head severity and annotations of the given rules, read once per rule.
-- name: RuleDisplay :many
SELECT r.id, r.uid, r.title, coalesce(v.spec->>'severity', '')::text AS severity, coalesce(v.spec->'annotations', '{}'::jsonb)::text AS annotations,
       coalesce(v.spec->>'ownerTeam', '')::text AS owner_team, (r.deleted_at IS NOT NULL)::boolean AS deleted
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = sqlc.arg(org_id) AND r.id = ANY(sqlc.arg(rule_ids)::uuid[]);

-- name: GetInstance :one
SELECT r.uid, r.title, i.rule_id, i.labels_hash, i.labels::text AS labels, i.is_placeholder, i.state, i.state_since, i.active_at, i.fired_at,
       i.resolved_at, i.last_eval_at, i.last_value, i.flags, coalesce(i.eval_state->>'data', '')::text AS data, i.entity_id,
       i.acked_by, i.acked_at, coalesce(v.spec->>'severity', '')::text AS severity,
       coalesce(v.spec->'annotations', '{}'::jsonb)::text AS annotations, i.episode, i.acked_episode
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE i.org_id = sqlc.arg(org_id) AND i.rule_id = sqlc.arg(rule_id) AND i.labels_hash = sqlc.arg(labels_hash);

-- RuleTransitions is a rule's transitions in [from, to), newest first, strictly before the cursor
-- (at, id). Served by alert_transitions_rule. A kind filter is applied by the service on bounded
-- batches of these rows (#576 review r1 #5): no index has kind, so a sparse kind is never a scan of
-- the whole window.
-- name: RuleTransitions :many
SELECT t.at, t.id, t.labels_hash, t.kind, t.from_state, t.to_state, t.flags_before, t.flags_after, t.rule_version, t.severity,
       t.data_status, t.value, t.threshold, t.entity_id, t.actor_kind, t.actor_id, t.labels::text AS labels
FROM alert_transitions t
WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id)
  AND t.at >= sqlc.arg(from_at) AND t.at < sqlc.arg(to_at)
  AND (t.at, t.id) < (sqlc.arg(before_at)::timestamptz, sqlc.arg(before_id)::uuid)
ORDER BY t.at DESC, t.id DESC
LIMIT sqlc.arg(lim);

-- InstanceTransitions is RuleTransitions of one instance, served by alert_transitions_instance.
-- name: InstanceTransitions :many
SELECT t.at, t.id, t.labels_hash, t.kind, t.from_state, t.to_state, t.flags_before, t.flags_after, t.rule_version, t.severity,
       t.data_status, t.value, t.threshold, t.entity_id, t.actor_kind, t.actor_id, t.labels::text AS labels
FROM alert_transitions t
WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
  AND t.at >= sqlc.arg(from_at) AND t.at < sqlc.arg(to_at)
  AND (t.at, t.id) < (sqlc.arg(before_at)::timestamptz, sqlc.arg(before_id)::uuid)
ORDER BY t.at DESC, t.id DESC
LIMIT sqlc.arg(lim);

-- RuleHistorySummary counts, over the window (and one instance when labels_hash is set), the state
-- rows that entered firing and the flap onsets: bit 3 (flapping) set where it was clear, on either
-- kind of row (T16 §4.16); and the MTTA (#640 §4.4): the firing episodes that started in the
-- window and were first acked in it (a human flag row setting bit 0; from_since is the episode's
-- start), with the mean of first ack − start in ms (0 when none).
-- name: RuleHistorySummary :one
WITH w AS (
  SELECT t.kind, t.from_state, t.to_state, t.flags_before, t.flags_after, t.labels_hash, t.from_since, t.at, t.actor_kind
  FROM alert_transitions t
  WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id)
    AND t.at >= sqlc.arg(from_at) AND t.at < sqlc.arg(to_at)
    AND (sqlc.narg(labels_hash)::bytea IS NULL OR t.labels_hash = sqlc.narg(labels_hash)::bytea)
), e AS (
  SELECT w.labels_hash, w.from_since, min(w.at) AS first_ack FROM w
  WHERE w.kind = 'flag' AND w.actor_kind IS NOT NULL AND w.to_state = 'firing' AND w.flags_before & 1 = 0 AND w.flags_after & 1 <> 0
    AND w.from_since >= sqlc.arg(from_at)
  GROUP BY w.labels_hash, w.from_since
)
SELECT (SELECT count(*) FROM w WHERE w.kind = 'state' AND w.to_state = 'firing' AND w.from_state IS DISTINCT FROM 'firing')::bigint AS fired,
       (SELECT count(*) FROM w WHERE w.flags_before & 8 = 0 AND w.flags_after & 8 <> 0)::bigint AS flaps,
       (SELECT count(*) FROM e)::bigint AS acked,
       (SELECT coalesce(floor(avg(extract(epoch FROM e.first_ack - e.from_since) * 1000)), 0) FROM e)::bigint AS mtta_ms;

-- RuleNotifications is a rule's alert notifications in [from, to), newest first, keyset on the
-- primary key (rule_id is fixed), with each one's job log row (by job, in whichever retention
-- class it is: a converge batch moves a job's log row and members together) and contact point: the page is cut first, then each row reads its own log row (one leaf, by index; the
-- LIMIT keeps the lateral read a per-row lookup the planner cannot turn into a join of the log).
-- name: RuleNotifications :many
SELECT n.at, n.job_id, n.labels_hash, n.starts_at, n.sent_as, n.alert_state, j.reason, j.route_id, j.integration_uid,
       j.integration_kind, j.outcome, j.attempts, j.finished_at, j.truncated, coalesce(c.uid, '')::text AS cp_uid,
       coalesce(c.name, '')::text AS cp_name, (c.id IS NULL OR c.deleted_at IS NOT NULL)::boolean AS cp_deleted
FROM (SELECT x.org_id, x.rclass, x.at, x.job_id, x.labels_hash, x.starts_at, x.sent_as, x.alert_state FROM alert_notifications x
      WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = sqlc.arg(rule_id) AND x.at >= sqlc.arg(from_at) AND x.at < sqlc.arg(to_at)
        AND (x.at, x.job_id, x.labels_hash, x.starts_at)
            < (sqlc.arg(before_at)::timestamptz, sqlc.arg(before_job)::uuid, sqlc.arg(before_hash)::bytea, sqlc.arg(before_starts)::timestamptz)
      ORDER BY x.at DESC, x.job_id DESC, x.labels_hash DESC, x.starts_at DESC LIMIT sqlc.arg(lim)) n
CROSS JOIN LATERAL (SELECT l.reason, l.route_id, l.integration_uid, l.integration_kind, l.outcome, l.attempts, l.finished_at, l.truncated,
    l.contact_point_id FROM notification_job_log l
  WHERE l.org_id = n.org_id AND l.at = n.at AND l.job_id = n.job_id LIMIT 1) j
LEFT JOIN contact_points c ON c.org_id = n.org_id AND c.id = j.contact_point_id
ORDER BY n.at DESC, n.job_id DESC, n.labels_hash DESC, n.starts_at DESC;

-- InstanceNotifications is RuleNotifications of one instance, served by
-- alert_notifications_instance.
-- name: InstanceNotifications :many
SELECT n.at, n.job_id, n.labels_hash, n.starts_at, n.sent_as, n.alert_state, j.reason, j.route_id, j.integration_uid,
       j.integration_kind, j.outcome, j.attempts, j.finished_at, j.truncated, coalesce(c.uid, '')::text AS cp_uid,
       coalesce(c.name, '')::text AS cp_name, (c.id IS NULL OR c.deleted_at IS NOT NULL)::boolean AS cp_deleted
FROM (SELECT x.org_id, x.rclass, x.at, x.job_id, x.labels_hash, x.starts_at, x.sent_as, x.alert_state FROM alert_notifications x
      WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = sqlc.arg(rule_id) AND x.labels_hash = sqlc.arg(labels_hash)
        AND x.at >= sqlc.arg(from_at) AND x.at < sqlc.arg(to_at)
        AND (x.at, x.job_id, x.labels_hash, x.starts_at)
            < (sqlc.arg(before_at)::timestamptz, sqlc.arg(before_job)::uuid, sqlc.arg(before_hash)::bytea, sqlc.arg(before_starts)::timestamptz)
      ORDER BY x.at DESC, x.job_id DESC, x.labels_hash DESC, x.starts_at DESC LIMIT sqlc.arg(lim)) n
CROSS JOIN LATERAL (SELECT l.reason, l.route_id, l.integration_uid, l.integration_kind, l.outcome, l.attempts, l.finished_at, l.truncated,
    l.contact_point_id FROM notification_job_log l
  WHERE l.org_id = n.org_id AND l.at = n.at AND l.job_id = n.job_id LIMIT 1) j
LEFT JOIN contact_points c ON c.org_id = n.org_id AND c.id = j.contact_point_id
ORDER BY n.at DESC, n.job_id DESC, n.labels_hash DESC, n.starts_at DESC;

-- LastInstanceNotification is an instance's newest alert notification, with its job's log row.
-- name: LastInstanceNotification :many
SELECT n.at, n.job_id, n.labels_hash, n.starts_at, n.sent_as, n.alert_state, j.reason, j.route_id, j.integration_uid,
       j.integration_kind, j.outcome, j.attempts, j.finished_at, j.truncated, coalesce(c.uid, '')::text AS cp_uid,
       coalesce(c.name, '')::text AS cp_name, (c.id IS NULL OR c.deleted_at IS NOT NULL)::boolean AS cp_deleted
FROM (SELECT x.org_id, x.rclass, x.at, x.job_id, x.labels_hash, x.starts_at, x.sent_as, x.alert_state FROM alert_notifications x
      WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = sqlc.arg(rule_id) AND x.labels_hash = sqlc.arg(labels_hash)
      ORDER BY x.at DESC, x.job_id DESC, x.starts_at DESC LIMIT 1) n
CROSS JOIN LATERAL (SELECT l.reason, l.route_id, l.integration_uid, l.integration_kind, l.outcome, l.attempts, l.finished_at, l.truncated,
    l.contact_point_id FROM notification_job_log l
  WHERE l.org_id = n.org_id AND l.at = n.at AND l.job_id = n.job_id LIMIT 1) j
LEFT JOIN contact_points c ON c.org_id = n.org_id AND c.id = j.contact_point_id
ORDER BY n.at DESC, n.job_id DESC, n.labels_hash DESC, n.starts_at DESC;

-- name: JobLogAt :many
-- The log row of a notification job: only frozen notification jobs have one.
SELECT at FROM notification_job_log WHERE org_id = $1 AND job_id = $2 LIMIT 1;

-- JobAttempts is a job's sends (attempt ≥ 1; the decision rows, attempt 0, are left out) from its
-- log row's time on, oldest first, strictly after the cursor (at, id).
-- name: JobAttempts :many
SELECT d.at, d.id, d.attempt, d.status, d.response_code, d.latency_ms, coalesce(d.error_class, '')::text AS error_class,
       coalesce(d.reason, '')::text AS reason
FROM notification_deliveries d
WHERE d.org_id = sqlc.arg(org_id) AND d.job_id = sqlc.arg(job_id) AND d.attempt > 0 AND d.at >= sqlc.arg(job_at)
  AND (d.at, d.id) > (sqlc.arg(after_at)::timestamptz, sqlc.arg(after_id)::uuid)
ORDER BY d.at, d.id
LIMIT sqlc.arg(lim);

-- FreezeJobLog writes a notification job's log row in the transaction that freezes its body:
-- the outcome and attempts as the job has them now (a pending job reads retrying, as the trigger
-- maps it), at its created_at, in the organisation's alert_history class. A test job, and a job
-- that already has a log row in any class, writes nothing.
-- name: FreezeJobLog :execrows
INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind, route_id,
  reason, alerts, truncated, outcome, attempts, frozen_at, finished_at)
SELECT j.org_id, pulsus_rclass('alert_history'), j.created_at, j.id, j.contact_point_id, j.integration_uid, sqlc.arg(integration_kind)::text,
  sqlc.arg(route_id)::text, sqlc.arg(reason)::text, sqlc.arg(alerts)::bigint, sqlc.arg(truncated)::bigint,
  CASE j.status WHEN 'pending' THEN 'retrying' ELSE j.status END, j.attempt, now(), j.done_at
FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.id = sqlc.arg(job_id) AND j.kind = 'notification'
  AND NOT EXISTS (SELECT 1 FROM notification_job_log l WHERE l.org_id = j.org_id AND l.job_id = j.id)
ON CONFLICT DO NOTHING;

-- FreezeMembers writes one chunk of a frozen job's members at its log row's time.
-- name: FreezeMembers :execrows
INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
SELECT j.org_id, pulsus_rclass('alert_history'), j.created_at, j.id, u.rule_id, u.labels_hash, u.starts_at, u.sent_as, u.alert_state
FROM delivery_jobs j, ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(starts_ats)::timestamptz[]),
    unnest(sqlc.arg(sent_as)::text[]),
    unnest(sqlc.arg(alert_states)::text[])) AS u(rule_id, labels_hash, starts_at, sent_as, alert_state)
WHERE j.org_id = sqlc.arg(org_id) AND j.id = sqlc.arg(job_id) AND j.kind = 'notification'
ON CONFLICT DO NOTHING;

-- ToldAlerts is, by position (from 1) in the arrays, the alerts that a delivered body of the integration
-- carried as firing since their run began (#783 §3). x.at is the database's time and run_start the
-- evaluator's: the hour allows for their skew and still prunes the partitions. As in
-- InstanceNotifications, LATERAL … LIMIT 1 makes the planner walk alert_notifications_instance newest
-- first, per alert, and probe the log per row, never join the whole job log.
-- name: ToldAlerts :many
SELECT u.ord::bigint AS ord
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(run_starts)::timestamptz[])) WITH ORDINALITY AS u(rule_id, labels_hash, run_start, ord)
CROSS JOIN LATERAL (SELECT 1 FROM alert_notifications x
  CROSS JOIN LATERAL (SELECT 1 FROM notification_job_log l
    WHERE l.org_id = x.org_id AND l.at = x.at AND l.job_id = x.job_id AND l.outcome = 'delivered'
      AND l.contact_point_id = sqlc.arg(contact_point_id) AND l.integration_uid = sqlc.arg(integration_uid)
    LIMIT 1) j
  WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = u.rule_id AND x.labels_hash = u.labels_hash
    AND x.at >= u.run_start - interval '1 hour' AND x.starts_at >= u.run_start AND x.sent_as = 'firing'
  ORDER BY x.at DESC LIMIT 1) t;

-- ToldInGroup is ToldAlerts for one group (#757): only messages with a delivered attempt under the group's key (its
-- SHA-256) count. The group's messages are read first, once, from its attempts since the earliest run began: its own
-- alone, however many the contact point's other groups made (notification_deliveries_group, #851). Each alert's rows
-- are then matched against them in memory: an alert that has just joined was often told many times elsewhere, and
-- probing the attempts for each of those rows takes seconds at 2,000 alerts. With told_since only messages that were decided since
-- then count (x.at is their transaction's time): what was told before a mute is news again at its end (ADR-0098).
-- name: ToldInGroup :many
WITH g AS MATERIALIZED (SELECT DISTINCT d.job_id FROM notification_deliveries d
  WHERE d.org_id = sqlc.arg(org_id) AND d.contact_point_id = sqlc.arg(contact_point_id) AND d.group_key = sqlc.arg(group_key)
    AND d.status = 'delivered' AND d.at >= sqlc.arg(since)::timestamptz - interval '1 hour')
SELECT u.ord::bigint AS ord
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(run_starts)::timestamptz[]), unnest(sqlc.arg(told_sinces)::timestamptz[])) WITH ORDINALITY AS u(rule_id, labels_hash, run_start, told_since, ord)
CROSS JOIN LATERAL (SELECT 1 FROM alert_notifications x
  WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = u.rule_id AND x.labels_hash = u.labels_hash
    AND x.at >= greatest(u.run_start - interval '1 hour', u.told_since) AND x.starts_at >= u.run_start AND x.sent_as = 'firing'
    AND x.job_id IN (SELECT g.job_id FROM g)
    AND EXISTS (SELECT 1 FROM notification_job_log l
      WHERE l.org_id = x.org_id AND l.at = x.at AND l.job_id = x.job_id AND l.outcome = 'delivered'
        AND l.contact_point_id = sqlc.arg(contact_point_id) AND l.integration_uid = sqlc.arg(integration_uid))
  LIMIT 1) t;

-- ToldSince is, by position (from 1) in the arrays, the alerts of a digest's members that a later message told (#789):
-- one to the same integration and group, delivered, queued after since, that carried the alert in the same state
-- and says something at least as new about it. An alert that fires is told by the same or a later start; one
-- that ended by its end, or by a later start. named is how many alerts a message can have for its text to name each: with
-- more, the history says that it carried them, but not that it named them. As ToldAlerts, it walks
-- alert_notifications_instance per alert, here from since on only.
-- name: ToldSince :many
SELECT u.ord::bigint AS ord
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[]), unnest(sqlc.arg(states)::text[]),
    unnest(sqlc.arg(starts_ats)::timestamptz[]), unnest(sqlc.arg(ended)::boolean[]), unnest(sqlc.arg(group_keys)::bytea[]),
    unnest(sqlc.arg(sinces)::timestamptz[])) WITH ORDINALITY AS u(rule_id, labels_hash, state, starts_at, ended, group_key, since, ord)
CROSS JOIN LATERAL (SELECT 1 FROM alert_notifications x
  CROSS JOIN LATERAL (SELECT 1 FROM notification_job_log l
    WHERE l.org_id = x.org_id AND l.at = x.at AND l.job_id = x.job_id AND l.outcome = 'delivered'
      AND l.contact_point_id = sqlc.arg(contact_point_id) AND l.integration_uid = sqlc.arg(integration_uid) AND l.alerts <= sqlc.arg(named)::bigint
    LIMIT 1) j
  CROSS JOIN LATERAL (SELECT 1 FROM notification_deliveries d
    WHERE d.org_id = x.org_id AND d.job_id = x.job_id AND d.status = 'delivered' AND d.group_key = u.group_key
    LIMIT 1) g
  WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = u.rule_id AND x.labels_hash = u.labels_hash AND x.at > u.since AND x.alert_state = u.state
    AND (x.starts_at > u.starts_at OR (x.starts_at = u.starts_at AND (x.sent_as = 'resolved' OR NOT u.ended)))
  LIMIT 1) t;

-- name: SetStatementTimeout :exec
SELECT set_config('statement_timeout', sqlc.arg(timeout)::text, true);

-- The state at a past time (#666, T11 §5.3, T16 §4.15). Each runs in the read's organisation-bound
-- READ ONLY snapshot; the window scan (stateAtWindowSQL, internal/store/stateat.go) is streamed.

-- RulesAt lists the organisation's rules created at or before t and not deleted at t (all, or the
-- given uids), with their creation (version 1's time) and the owner team and severity of their head
-- at t (the newest version created at or before t). A rule is deleted at t when its deleted_at is
-- at or before t, or a recorded past deletion covers t (#666 review r1 #1); unresolved is a rule
-- restored more often (eval_epoch) than its recorded deletions, whose head version is newer than t:
-- a restore before which its deletions are unknown. Metadata only: no spec leaves the database.
-- name: RulesAt :many
SELECT r.id, r.uid, c.created_at, coalesce(h.spec->>'ownerTeam', '')::text AS owner_team,
       coalesce(h.spec->>'severity', '')::text AS severity,
       (r.eval_epoch > (SELECT count(*) FROM alert_rule_deletions d WHERE d.org_id = r.org_id AND d.rule_id = r.id)
        AND (SELECT v.created_at FROM alert_rule_versions v WHERE v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version)
            > sqlc.arg(t)::timestamptz)::boolean AS unresolved
FROM alert_rules r
CROSS JOIN LATERAL (SELECT v.created_at FROM alert_rule_versions v
                    WHERE v.org_id = r.org_id AND v.rule_id = r.id ORDER BY v.version LIMIT 1) c
CROSS JOIN LATERAL (SELECT v.spec FROM alert_rule_versions v
                    WHERE v.org_id = r.org_id AND v.rule_id = r.id AND v.created_at <= sqlc.arg(t)::timestamptz
                    ORDER BY v.version DESC LIMIT 1) h
WHERE r.org_id = sqlc.arg(org_id) AND c.created_at <= sqlc.arg(t)::timestamptz
  AND (r.deleted_at IS NULL OR r.deleted_at > sqlc.arg(t)::timestamptz)
  AND NOT EXISTS (SELECT 1 FROM alert_rule_deletions d WHERE d.org_id = r.org_id AND d.rule_id = r.id
                  AND d.deleted_at <= sqlc.arg(t)::timestamptz AND d.restored_at > sqlc.arg(t)::timestamptz)
  AND (cardinality(sqlc.arg(uids)::text[]) = 0 OR r.uid = ANY(sqlc.arg(uids)::text[]))
ORDER BY r.id;

-- ReplayCoverage is the organisation's coverage start (NULL: none recorded) and the longest run of
-- [lo, t], in seconds, that no recorded hour covers (an hour row covers [hour, hour + 1 h); the
-- edges lo and t count). At most 49 hour rows are read.
-- name: ReplayCoverage :one
WITH h AS (
  SELECT greatest(x.hour, sqlc.arg(lo)::timestamptz) AS s, least(x.hour + interval '1 hour', sqlc.arg(t)::timestamptz) AS e
  FROM alert_replay_hours x
  WHERE x.org_id = sqlc.arg(org_id) AND x.hour > sqlc.arg(lo)::timestamptz - interval '1 hour' AND x.hour <= sqlc.arg(t)::timestamptz),
g AS (
  SELECT h.s - lag(h.e, 1, sqlc.arg(lo)::timestamptz) OVER (ORDER BY h.s) AS gap FROM h
  UNION ALL
  SELECT sqlc.arg(t)::timestamptz - coalesce((SELECT max(h.e) FROM h), sqlc.arg(lo)::timestamptz))
SELECT (SELECT c.since FROM alert_replay_coverage c WHERE c.org_id = sqlc.arg(org_id)) AS since,
       extract(epoch FROM coalesce(max(g.gap), interval '0'))::float8 AS longest_s
FROM g;

-- RuleEvalGaps reports whether any of the given rules has a run longer than max_gap_s seconds in
-- [greatest(lo, its creation), t] without an evaluated hour of rule_eval_stats (a row covers
-- [hour, hour + 1 h)): a rule not evaluated then (deleted and restored, stuck, or evaluated more
-- rarely). At most 49 stats rows are read per rule.
-- name: RuleEvalGaps :one
WITH w AS (
  SELECT v.rule_id, greatest(sqlc.arg(lo)::timestamptz, min(v.created_at)) AS lo
  FROM alert_rule_versions v
  WHERE v.org_id = sqlc.arg(org_id) AND v.rule_id = ANY(sqlc.arg(ids)::uuid[])
  GROUP BY v.rule_id),
h AS (
  SELECT s.rule_id, greatest(s.hour, w.lo) AS s, least(s.hour + interval '1 hour', sqlc.arg(t)::timestamptz) AS e, w.lo
  FROM rule_eval_stats s JOIN w ON w.rule_id = s.rule_id
  WHERE s.org_id = sqlc.arg(org_id) AND s.rule_id = ANY(sqlc.arg(ids)::uuid[]) AND s.evals > 0
    AND s.hour >= date_trunc('hour', sqlc.arg(lo)::timestamptz, 'UTC') AND s.hour <= sqlc.arg(t)::timestamptz
    AND s.hour + interval '1 hour' > w.lo),
g AS (
  SELECT h.s - lag(h.e, 1, h.lo) OVER (PARTITION BY h.rule_id ORDER BY h.s) AS gap FROM h
  UNION ALL
  SELECT sqlc.arg(t)::timestamptz - coalesce((SELECT max(h.e) FROM h WHERE h.rule_id = w.rule_id), w.lo) FROM w)
SELECT coalesce(bool_or(g.gap > make_interval(secs => sqlc.arg(max_gap_s)::float8)), false)::boolean AS gap FROM g;

-- StateAtOpening reads the opening rows the window scan chose, by (src, rule, labels_hash, at, id):
-- an evaluator transition (src 0) or a carry (src 1), in (rule, labels_hash) order.
-- name: StateAtOpening :many
SELECT u.src::int AS src, u.rule_id::uuid AS rule_id, u.labels_hash::bytea AS labels_hash, o.state::text AS state,
       coalesce(o.from_state, '')::text AS from_state, o.flags::smallint AS flags, o.data_status::text AS data_status,
       o.state_since::timestamptz AS state_since, o.active_at::timestamptz AS active_at, o.fired_at::timestamptz AS fired_at,
       o.resolved_at::timestamptz AS resolved_at, o.labels::jsonb AS labels, o.entity_id::uuid AS entity_id
FROM ROWS FROM (
    unnest(sqlc.arg(srcs)::int[]),
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(hashes)::bytea[]),
    unnest(sqlc.arg(ats)::timestamptz[]),
    unnest(sqlc.arg(ids)::uuid[])) AS u(src, rule_id, labels_hash, at, id)
CROSS JOIN LATERAL (
  SELECT t.to_state AS state, t.from_state, t.flags_after AS flags, t.data_status, t.state_since, t.active_at, t.fired_at,
         t.resolved_at, t.labels, t.entity_id
  FROM alert_transitions t
  WHERE u.src = 0 AND t.org_id = sqlc.arg(org_id) AND t.rule_id = u.rule_id AND t.at = u.at AND t.id = u.id
  UNION ALL
  SELECT c.state, NULL::text, c.flags, c.data_status, c.state_since, c.active_at, c.fired_at, c.resolved_at, c.labels, c.entity_id
  FROM alert_transition_carries c
  WHERE u.src = 1 AND c.org_id = sqlc.arg(org_id) AND c.rule_id = u.rule_id AND c.at = u.at AND c.id = u.id) o
ORDER BY u.rule_id, u.labels_hash;

-- PruneReplayHours deletes the organisation's recorded hours older than its alert history floor
-- less 3 days (#666): no read reaches them. The coverage start is kept.
-- name: PruneReplayHours :execrows
DELETE FROM alert_replay_hours WHERE org_id = sqlc.arg(org_id) AND hour < pulsus_floor('alert_history') - interval '3 days';

-- StateAtFloor is the oldest time whose history a state-at read can prove (#666): the later of the
-- alert history floor (the rows) and the evaluation health floor (the evaluated hours the read
-- checks); NULL when neither is bound.
-- name: StateAtFloor :one
SELECT greatest(pulsus_floor('alert_history'), pulsus_floor('eval_health'))::timestamptz AS floor;

-- JobFrozenAlerts is a frozen job's members (#709): the alerts its body carried, at its log row's
-- time, for the rules of its payload.
-- name: JobFrozenAlerts :many
SELECT rule_id, labels_hash, starts_at, sent_as FROM alert_notifications
WHERE org_id = sqlc.arg(org_id) AND rule_id = ANY(sqlc.arg(rule_ids)::uuid[]) AND at = sqlc.arg(at) AND job_id = sqlc.arg(job_id);
