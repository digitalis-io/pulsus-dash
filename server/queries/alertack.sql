-- The ack write and the live alert feed's reads (#640 §3.3, T11 §4.6, T16 §4.3, §4.15). Every
-- statement runs in an organisation-bound transaction (RLS) and names org_id (T11-002). The ack
-- runs in one read-write transaction (statement_timeout 2 s, lock_timeout 1 s) on any API
-- replica, unfenced: it writes the ack columns only.

-- LockInstanceForAck locks one instance of a live rule (it waits for a leader tick in flight) and
-- reads it with the head version, severity and annotations of its rule.
-- name: LockInstanceForAck :one
SELECT r.uid, r.title, i.rule_id, i.labels_hash, i.labels::text AS labels, i.is_placeholder, i.state, i.state_since, i.active_at, i.fired_at,
       i.resolved_at, i.last_eval_at, i.last_value, i.flags, coalesce(i.eval_state->>'data', '')::text AS data, i.entity_id,
       i.acked_by, i.acked_at, i.episode, i.acked_episode, r.head_version, coalesce(v.spec->>'severity', '')::text AS severity,
       coalesce(v.spec->'annotations', '{}'::jsonb)::text AS annotations
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE i.org_id = sqlc.arg(org_id) AND i.rule_id = sqlc.arg(rule_id) AND i.labels_hash = sqlc.arg(labels_hash)
FOR NO KEY UPDATE OF i;

-- InstanceBinding is the tenant binding of the instance's newest transition (served by
-- alert_transitions_instance).
-- name: InstanceBinding :many
SELECT t.tenant_binding_id FROM alert_transitions t
WHERE t.org_id = sqlc.arg(org_id) AND t.rule_id = sqlc.arg(rule_id) AND t.labels_hash = sqlc.arg(labels_hash)
ORDER BY t.at DESC LIMIT 1;

-- SetAck writes the ack columns of one instance: bit 0 and the ack's actor, time and episode, or
-- NULLs (unack). It never writes state, so the episode does not move.
-- name: SetAck :exec
UPDATE alert_instances SET flags = (flags & ~1::smallint) | sqlc.arg(bit)::smallint, acked_by = sqlc.narg(acked_by)::uuid,
  acked_at = sqlc.narg(acked_at)::timestamptz, acked_episode = sqlc.narg(acked_episode)::bigint
WHERE org_id = sqlc.arg(org_id) AND rule_id = sqlc.arg(rule_id) AND labels_hash = sqlc.arg(labels_hash);

-- NextAckSeq takes the organisation's next ack number. The row stays locked to COMMIT, so a second
-- ack waits and seq order is commit order.
-- name: NextAckSeq :one
INSERT INTO alert_ack_seq (org_id, seq) VALUES (sqlc.arg(org_id), 1)
ON CONFLICT (org_id) DO UPDATE SET seq = alert_ack_seq.seq + 1
RETURNING seq;

-- name: InsertAckLog :exec
INSERT INTO alert_ack_log (org_id, seq, at, rule_id, labels_hash, acked, actor_kind, actor_id)
VALUES (sqlc.arg(org_id), sqlc.arg(seq), sqlc.arg(at), sqlc.arg(rule_id), sqlc.arg(labels_hash), sqlc.arg(acked), sqlc.arg(actor_kind),
  sqlc.arg(actor_id));

-- AckSeqNow is the organisation's last ack number and prune watermark (no row: no ack ever).
-- name: AckSeqNow :many
SELECT seq, pruned_through FROM alert_ack_seq WHERE org_id = sqlc.arg(org_id);

-- AckLogPage is one page of the ack log in (after, high], driven by the seq row so the watermark
-- comes with every page, also an empty one, in the same snapshot (#640 r6 #1). A row with seq 0
-- is the empty page's (log seqs start at 1); with no seq row there is no row at all.
-- name: AckLogPage :many
SELECT s.pruned_through, coalesce(l.seq, 0)::bigint AS seq, coalesce(l.at, 'epoch'::timestamptz)::timestamptz AS at,
       coalesce(l.rule_id, '00000000-0000-0000-0000-000000000000'::uuid)::uuid AS rule_id, coalesce(l.labels_hash, '\x'::bytea)::bytea AS labels_hash,
       coalesce(l.acked, false)::boolean AS acked, coalesce(l.actor_kind, '')::text AS actor_kind,
       coalesce(l.actor_id, '00000000-0000-0000-0000-000000000000'::uuid)::uuid AS actor_id, coalesce(l.uid, '')::text AS uid,
       coalesce(l.deleted, true)::boolean AS deleted
FROM alert_ack_seq s
LEFT JOIN LATERAL (
  SELECT a.seq, a.at, a.rule_id, a.labels_hash, a.acked, a.actor_kind, a.actor_id, r.uid, (r.id IS NULL OR r.deleted_at IS NOT NULL) AS deleted
  FROM alert_ack_log a LEFT JOIN alert_rules r ON r.org_id = a.org_id AND r.id = a.rule_id
  WHERE a.org_id = s.org_id AND a.seq > sqlc.arg(after)::bigint AND a.seq <= sqlc.arg(high)::bigint
  ORDER BY a.seq LIMIT sqlc.arg(lim)) l ON true
WHERE s.org_id = sqlc.arg(org_id)
ORDER BY l.seq;

-- LockAckSeq locks the seq row for a prune: it waits for every ack in flight.
-- name: LockAckSeq :many
SELECT seq FROM alert_ack_seq WHERE org_id = sqlc.arg(org_id) FOR UPDATE;

-- AckPrunePoint is the end P of the prunable prefix: the newest seq older than the cutoff, but
-- below the oldest seq not older (rows past a younger one stay, whatever the order of at and seq).
-- name: AckPrunePoint :one
SELECT least((SELECT max(a.seq) FROM alert_ack_log a WHERE a.org_id = sqlc.arg(org_id) AND a.at < sqlc.arg(cutoff)),
             coalesce((SELECT min(a.seq) FROM alert_ack_log a WHERE a.org_id = sqlc.arg(org_id) AND a.at >= sqlc.arg(cutoff)),
                      sqlc.arg(high)::bigint + 1) - 1)::bigint AS p;

-- name: DeleteAckLogThrough :execrows
DELETE FROM alert_ack_log WHERE org_id = sqlc.arg(org_id) AND seq <= sqlc.arg(through)::bigint;

-- name: MoveAckPruned :exec
UPDATE alert_ack_seq SET pruned_through = greatest(pruned_through, sqlc.arg(through)::bigint) WHERE org_id = sqlc.arg(org_id);

-- InsertHumanTransition writes the flag row of an ack or unack (#640 §4.1 step 6, T11 §4.13.1):
-- the actor set, fencing 0, from_since the start of the instance's episode.
-- name: InsertHumanTransition :exec
INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
  from_since, flags_before, flags_after, active_at, value, severity, entity_id, tenant_binding_id, labels, fencing, data_status,
  actor_kind, actor_id)
VALUES (sqlc.arg(org_id), 13, sqlc.arg(at), sqlc.arg(id), sqlc.arg(rule_id), sqlc.arg(rule_version), sqlc.arg(labels_hash), 'flag',
  sqlc.arg(state), sqlc.arg(state), sqlc.arg(from_since), sqlc.arg(flags_before), sqlc.arg(flags_after), sqlc.narg(active_at),
  sqlc.narg(value), sqlc.arg(severity), sqlc.narg(entity_id), sqlc.arg(binding), sqlc.arg(labels)::jsonb, 0, sqlc.arg(data_status),
  sqlc.arg(actor_kind), sqlc.arg(actor_id));

-- InsertHumanEvent writes the outbox event of an ack or unack (#640 §4.1 step 7): kind flag,
-- fencing NULL, visible at the ack's time.
-- name: InsertHumanEvent :one
INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, fencing, body, visible_at)
VALUES (sqlc.arg(org_id), sqlc.arg(rule_id), sqlc.arg(labels_hash), 'flag', sqlc.arg(idem_key), NULL, sqlc.arg(body)::jsonb, sqlc.arg(visible_at))
RETURNING id;

-- name: ClockTimestamp :one
SELECT clock_timestamp()::timestamptz AS t;

-- FeedInstancesByKeys is InstancesByKeys with the labels: the feed's re-read of changed keys.
-- name: FeedInstancesByKeys :many
SELECT r.uid, i.rule_id, i.labels_hash, i.labels::text AS labels, i.is_placeholder, i.state, i.state_since, i.active_at, i.fired_at,
       i.resolved_at, i.last_eval_at, i.last_value, i.flags, coalesce(i.eval_state->>'data', '')::text AS data, i.entity_id,
       i.acked_by, i.acked_at, i.episode, i.acked_episode,
       coalesce((SELECT n.number FROM incident_alerts ia JOIN incidents n ON n.org_id = ia.org_id AND n.id = ia.incident_id
        WHERE ia.org_id = i.org_id AND ia.rule_id = i.rule_id AND ia.labels_hash = i.labels_hash AND ia.active
        ORDER BY ia.joined_at DESC LIMIT 1), 0)::bigint AS incident_number
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
JOIN ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[])) AS u(rule_id, labels_hash)
  ON i.rule_id = u.rule_id AND i.labels_hash = u.labels_hash
WHERE i.org_id = sqlc.arg(org_id);

-- The feed reads name each instance's incident (#695): the number of its active membership,
-- newest joined (0: none), by the follow-up index incident_alerts_member_active.

-- FeedLiveInstances is one page of a snapshot: the live instances (state other than normal, the
-- partial index alert_instances_active) of the given live rules (every live rule when rule_ids is
-- empty), keyset on (rule_id, labels_hash).
-- name: FeedLiveInstances :many
SELECT r.uid, i.rule_id, i.labels_hash, i.labels::text AS labels, i.is_placeholder, i.state, i.state_since, i.active_at, i.fired_at,
       i.resolved_at, i.last_eval_at, i.last_value, i.flags, coalesce(i.eval_state->>'data', '')::text AS data, i.entity_id,
       i.acked_by, i.acked_at, i.episode, i.acked_episode,
       coalesce((SELECT n.number FROM incident_alerts ia JOIN incidents n ON n.org_id = ia.org_id AND n.id = ia.incident_id
        WHERE ia.org_id = i.org_id AND ia.rule_id = i.rule_id AND ia.labels_hash = i.labels_hash AND ia.active
        ORDER BY ia.joined_at DESC LIMIT 1), 0)::bigint AS incident_number
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
WHERE i.org_id = sqlc.arg(org_id) AND i.state <> 'normal'
  AND (cardinality(sqlc.arg(rule_ids)::uuid[]) = 0 OR i.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]))
  AND (i.rule_id, i.labels_hash) > (sqlc.arg(after_rule)::uuid, sqlc.arg(after_hash)::bytea)
ORDER BY i.rule_id, i.labels_hash
LIMIT sqlc.arg(lim);

-- FeedRangeBound is a snapshot's span bound (#670): the key skip rows after (after_rule,
-- after_hash) among the live instances' keys (alert_instances_active), keys only. A deleted rule's
-- keys are not excluded: a bound only splits the key space, and its span reads none of them.
-- name: FeedRangeBound :many
SELECT i.rule_id, i.labels_hash FROM alert_instances i
WHERE i.org_id = sqlc.arg(org_id) AND i.state <> 'normal'
  AND (cardinality(sqlc.arg(rule_ids)::uuid[]) = 0 OR i.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]))
  AND (i.rule_id, i.labels_hash) > (sqlc.arg(after_rule)::uuid, sqlc.arg(after_hash)::bytea)
ORDER BY i.rule_id, i.labels_hash OFFSET sqlc.arg(skip) LIMIT 1;

-- FeedLiveRange is one page of a closed span (after, to] of a snapshot (#670): FeedLiveInstances
-- with an inclusive upper bound. The open final span runs FeedLiveInstances itself; neither has a
-- "to IS NULL OR" form, so both keep (rule_id, labels_hash) as index conditions.
-- name: FeedLiveRange :many
SELECT r.uid, i.rule_id, i.labels_hash, i.labels::text AS labels, i.is_placeholder, i.state, i.state_since, i.active_at, i.fired_at,
       i.resolved_at, i.last_eval_at, i.last_value, i.flags, coalesce(i.eval_state->>'data', '')::text AS data, i.entity_id,
       i.acked_by, i.acked_at, i.episode, i.acked_episode,
       coalesce((SELECT n.number FROM incident_alerts ia JOIN incidents n ON n.org_id = ia.org_id AND n.id = ia.incident_id
        WHERE ia.org_id = i.org_id AND ia.rule_id = i.rule_id AND ia.labels_hash = i.labels_hash AND ia.active
        ORDER BY ia.joined_at DESC LIMIT 1), 0)::bigint AS incident_number
FROM alert_instances i
JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
WHERE i.org_id = sqlc.arg(org_id) AND i.state <> 'normal'
  AND (cardinality(sqlc.arg(rule_ids)::uuid[]) = 0 OR i.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]))
  AND (i.rule_id, i.labels_hash) > (sqlc.arg(after_rule)::uuid, sqlc.arg(after_hash)::bytea)
  AND (i.rule_id, i.labels_hash) <= (sqlc.arg(to_rule)::uuid, sqlc.arg(to_hash)::bytea)
ORDER BY i.rule_id, i.labels_hash
LIMIT sqlc.arg(lim);

-- FeedRules is the uid and the deleted flag of the given rules.
-- name: FeedRules :many
SELECT id, uid, (deleted_at IS NOT NULL)::boolean AS deleted FROM alert_rules WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::uuid[]);

-- FeedRuleIDs resolves live rule uids (a subscription's filter).
-- name: FeedRuleIDs :many
SELECT uid, id FROM alert_rules WHERE org_id = sqlc.arg(org_id) AND uid = ANY(sqlc.arg(uids)::text[]) AND deleted_at IS NULL;
