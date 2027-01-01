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
FROM alert_events WHERE org_id = sqlc.arg(org_id) AND consumed_at IS NULL AND id <= sqlc.arg(through)::bigint
ORDER BY id LIMIT sqlc.arg(n)::int FOR UPDATE;

-- name: RuleMaxPending :one
SELECT id FROM alert_events WHERE org_id = $1 AND rule_id = $2 AND consumed_at IS NULL ORDER BY id DESC LIMIT 1;

-- name: RulePendingThrough :one
SELECT EXISTS (SELECT 1 FROM alert_events WHERE org_id = sqlc.arg(org_id) AND rule_id = sqlc.arg(rule_id)
  AND consumed_at IS NULL AND id <= sqlc.arg(cutoff)::bigint)::boolean AS pending;

-- name: ConsumeEvents :exec
UPDATE alert_events SET consumed_at = sqlc.arg(at) WHERE org_id = sqlc.arg(org_id) AND id = ANY(sqlc.arg(ids)::bigint[]);

-- name: DispatchState :one
SELECT enabled_at, policy_version FROM dispatch_state WHERE org_id = $1;

-- name: CreateDispatchState :exec
INSERT INTO dispatch_state (org_id, enabled_at) VALUES ($1, $2);

-- name: EpisodesByKeys :many
SELECT a.group_hash, a.alert_key, a.starts_at, a.state, a.rule_id, a.labels::text AS labels, a.ends_at, a.event_id, a.origin,
  coalesce(a.muted_by, '')::text AS muted_by, coalesce(a.unseen, '')::text AS unseen
FROM notify_alerts a
JOIN ROWS FROM (unnest(sqlc.arg(group_hashes)::bytea[]), unnest(sqlc.arg(alert_keys)::bytea[])) AS u(g, k)
  ON a.group_hash = u.g AND a.alert_key = u.k
WHERE a.org_id = sqlc.arg(org_id)
ORDER BY a.alert_key, a.starts_at FOR UPDATE OF a;

-- name: GroupEpisodes :many
SELECT group_hash, alert_key, starts_at, state, rule_id, labels::text AS labels, ends_at, event_id, origin,
  coalesce(array_to_string(route_ids, ','), '')::text AS route_ids, coalesce(inhibited_by, '')::text AS inhibited_by,
  coalesce(muted_by, '')::text AS muted_by, unmuted_at, coalesce(unseen, '')::text AS unseen
FROM notify_alerts WHERE org_id = $1 AND group_hash = $2
ORDER BY alert_key, starts_at FOR UPDATE;

-- UpsertEpisodes writes new episodes and the changed columns of existing ones; origin is the
-- opening event's and never changes.
-- route_ids are the copy's routes joined by "," ("" for a legacy copy, NULL). muted_bys is the mark that a new copy
-- takes over from the alert's copies in other groups (ADR-0098); an existing one keeps its own.
-- name: UpsertEpisodes :exec
INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, ends_at, event_id, origin, route_ids, muted_by, unseen)
SELECT sqlc.arg(org_id)::uuid, u.g, u.k, u.s, u.st, u.r, u.l::jsonb, u.e, u.ev, u.o, string_to_array(nullif(u.ri, ''), ','), nullif(u.mb, ''), nullif(u.un, '')
FROM ROWS FROM (
    unnest(sqlc.arg(group_hashes)::bytea[]),
    unnest(sqlc.arg(alert_keys)::bytea[]),
    unnest(sqlc.arg(starts)::timestamptz[]),
    unnest(sqlc.arg(states)::text[]),
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels)::text[]),
    unnest(sqlc.arg(ends)::timestamptz[]),
    unnest(sqlc.arg(event_ids)::bigint[]),
    unnest(sqlc.arg(origins)::timestamptz[]),
    unnest(sqlc.arg(route_ids)::text[]),
    unnest(sqlc.arg(muted_bys)::text[]),
    unnest(sqlc.arg(unseens)::text[])) AS u(g, k, s, st, r, l, e, ev, o, ri, mb, un)
ON CONFLICT (org_id, group_hash, alert_key, starts_at) DO UPDATE SET state = EXCLUDED.state, labels = EXCLUDED.labels,
  ends_at = EXCLUDED.ends_at, event_id = EXCLUDED.event_id, route_ids = EXCLUDED.route_ids,
  unseen = EXCLUDED.unseen;

-- name: DeleteEpisodes :exec
DELETE FROM notify_alerts a
USING ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[])) AS u(k, s)
WHERE a.org_id = sqlc.arg(org_id) AND a.group_hash = sqlc.arg(group_hash) AND a.alert_key = u.k AND a.starts_at = u.s;

-- EnsureNotifyGroup creates the group when it does not exist; an existing group keeps its
-- deadline.
-- name: EnsureNotifyGroup :exec
INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, rule_id, next_flush_at, receiver, notify_revision,
  route_revision, created_at, fencing, receiver_ref, group_labels, decided)
VALUES (sqlc.arg(org_id), sqlc.arg(group_hash), sqlc.arg(route_id), sqlc.arg(group_key), sqlc.narg(rule_id), sqlc.arg(next_flush_at),
  sqlc.narg(receiver), sqlc.narg(notify_revision), sqlc.narg(route_revision), sqlc.arg(created_at), sqlc.arg(fencing),
  sqlc.narg(receiver_ref), sqlc.narg(group_labels)::text::jsonb, sqlc.arg(decided))
ON CONFLICT (org_id, group_hash) DO NOTHING;

-- PlaceGroup creates a routed group with its first deadline, or lowers the deadline of an
-- undecided one to it (N4); a decided group keeps its deadline.
-- name: PlaceGroup :exec
INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, next_flush_at, created_at, fencing, receiver_ref,
  group_labels, decided)
VALUES (sqlc.arg(org_id), sqlc.arg(group_hash), sqlc.arg(route_id), sqlc.arg(group_key), sqlc.arg(next_flush_at), sqlc.arg(created_at),
  sqlc.arg(fencing), sqlc.arg(receiver_ref), sqlc.arg(group_labels)::text::jsonb, false)
ON CONFLICT (org_id, group_hash) DO UPDATE SET next_flush_at = least(notify_groups.next_flush_at, EXCLUDED.next_flush_at)
WHERE NOT notify_groups.decided;

-- DueNotifyGroups: due at now and, while a cut is pending, before its boundary B.
-- name: DueNotifyGroups :many
SELECT group_hash FROM notify_groups
WHERE org_id = sqlc.arg(org_id) AND next_flush_at <= sqlc.arg(now) AND next_flush_at < sqlc.arg(before)
  AND NOT (group_hash = ANY(sqlc.arg(skip)::bytea[]))
ORDER BY next_flush_at LIMIT sqlc.arg(n)::int;

-- name: LockNotifyGroup :one
SELECT group_hash, route_id, group_key, rule_id, next_flush_at, cutoff_event_id, receiver, notify_revision, route_revision,
  created_at, receiver_ref, coalesce(group_labels::text, '')::text AS group_labels, receiver_revision, cutoff_holds, cutoff_deadline, decided,
  effective_ref, routing_entity_key, look_at, muted_by, regular_at
FROM notify_groups WHERE org_id = $1 AND group_hash = $2 FOR UPDATE;

-- name: UpdateNotifyGroup :exec
UPDATE notify_groups SET next_flush_at = sqlc.arg(next_flush_at), cutoff_event_id = sqlc.narg(cutoff_event_id),
  receiver = sqlc.narg(receiver), notify_revision = sqlc.narg(notify_revision), route_revision = sqlc.narg(route_revision),
  fencing = sqlc.arg(fencing), receiver_revision = sqlc.narg(receiver_revision), cutoff_holds = sqlc.narg(cutoff_holds)::uuid[],
  cutoff_deadline = sqlc.narg(cutoff_deadline),
  decided = sqlc.arg(decided), effective_ref = sqlc.narg(effective_ref), routing_entity_key = sqlc.narg(routing_entity_key),
  look_at = sqlc.narg(look_at), muted_by = sqlc.narg(muted_by)::uuid[], regular_at = sqlc.narg(regular_at)
WHERE org_id = sqlc.arg(org_id) AND group_hash = sqlc.arg(group_hash);

-- name: DeleteNotifyGroup :exec
DELETE FROM notify_groups WHERE org_id = $1 AND group_hash = $2;

-- RouteSnapshot reads, in one statement and so one snapshot, the route revision, the live default
-- contact point and the group's rule with its head spec's title, severity, annotations and notify
-- (default true), and its pause flag (#616): a default switch and a rule edit are seen whole or not at all, and in their
-- commit order. found and rule_found are false when there is no default or no rule.
-- name: RouteSnapshot :one
WITH s AS (SELECT r.revision FROM notify_route_state r WHERE r.org_id = $1),
  c AS (SELECT p.id, p.name, p.delivery, p.integrations FROM contact_points p
        WHERE p.org_id = $1 AND p.is_default AND p.deleted_at IS NULL),
  h AS (SELECT a.uid, a.title, a.deleted_at, a.notify_revision, a.paused, v.spec FROM alert_rules a
        JOIN alert_rule_versions v ON v.org_id = a.org_id AND v.rule_id = a.id AND v.version = a.head_version
        WHERE a.org_id = $1 AND a.id = sqlc.arg(rule_id)::uuid)
SELECT coalesce((SELECT revision FROM s), 0)::bigint AS revision, (c.id IS NOT NULL)::boolean AS found,
  coalesce(c.id, '00000000-0000-0000-0000-000000000000'::uuid)::uuid AS receiver, coalesce(c.name, '')::text AS name,
  coalesce(c.delivery::text, '{}')::text AS delivery, coalesce(c.integrations::text, '[]')::text AS integrations,
  (h.uid IS NOT NULL)::boolean AS rule_found, coalesce(h.uid, '')::text AS rule_uid, coalesce(h.title, '')::text AS rule_title,
  h.deleted_at AS rule_deleted_at, coalesce(h.notify_revision, 0)::bigint AS notify_revision,
  coalesce(h.spec->>'severity', '')::text AS severity, coalesce(h.spec->'annotations', '{}'::jsonb)::text AS annotations,
  coalesce((h.spec->>'notify')::boolean, true)::boolean AS notify, coalesce(h.paused, false)::boolean AS paused
FROM (SELECT 1) AS one LEFT JOIN c ON true LEFT JOIN h ON true;

-- RulePauseSpans (#616) are the rule's pause spans that can still hold a deadline at or after w:
-- open, unsettled, or settled after w; with the rule's deleted_at, which ends every span (a deleted
-- rule's deadlines at or after its deletion are decided, and its episodes ended, by closeDeleted).
-- name: RulePauseSpans :many
SELECT s.paused_at, s.resumed_at, s.settled_at, a.deleted_at FROM rule_pause_spans s
JOIN alert_rules a ON a.org_id = s.org_id AND a.id = s.rule_id
WHERE s.org_id = $1 AND s.rule_id = sqlc.arg(rule_id)::uuid AND (s.settled_at IS NULL OR s.settled_at > sqlc.arg(w)::timestamptz);

-- PrunePauseSpans (#616) deletes spans settled (or ended by the rule's deletion) longer than keep
-- ago that no deadline can still reach: no group of the rule, and no routed group holding a copy of
-- it, is due (or has a deferred deadline) before the span's end, and no
-- unconsumed outbox event of the rule became visible before it (folding one could create a group
-- whose first deadline falls inside the span).
-- name: PrunePauseSpans :execrows
DELETE FROM rule_pause_spans s USING alert_rules a
WHERE s.org_id = $1 AND a.org_id = s.org_id AND a.id = s.rule_id
  AND coalesce(s.settled_at, a.deleted_at) < now() - make_interval(secs => sqlc.arg(keep_s)::bigint)
  AND NOT EXISTS (SELECT 1 FROM notify_groups g WHERE g.org_id = s.org_id AND g.rule_id = s.rule_id
                  AND g.next_flush_at < coalesce(s.settled_at, a.deleted_at))
  -- A routed group (rule_id NULL) holding a copy of the rule, with its next or deferred deadline
  -- before the span's end (#575).
  AND NOT EXISTS (SELECT 1 FROM notify_alerts c JOIN notify_groups g ON g.org_id = c.org_id AND g.group_hash = c.group_hash
                  WHERE c.org_id = s.org_id AND c.rule_id = s.rule_id
                    AND least(g.next_flush_at, coalesce(g.cutoff_deadline, g.next_flush_at)) < coalesce(s.settled_at, a.deleted_at))
  AND NOT EXISTS (SELECT 1 FROM alert_events e WHERE e.org_id = s.org_id AND e.rule_id = s.rule_id AND e.consumed_at IS NULL
                  AND coalesce(e.visible_at, e.created_at) < coalesce(s.settled_at, a.deleted_at));

-- name: OpenLineage :one
SELECT id, last_seq, msgid_domain FROM nflog_lineages
WHERE org_id = $1 AND receiver = $2 AND group_hash = $3 AND closed_at IS NULL FOR UPDATE;

-- CreateLineage opens a lineage with its Message-ID domain (#574), never changed.
-- name: CreateLineage :exec
INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq, msgid_domain) VALUES ($1, $2, $3, $4, 0, $5);

-- name: BumpLineage :one
UPDATE nflog_lineages SET last_seq = last_seq + 1 WHERE org_id = $1 AND id = $2 AND closed_at IS NULL RETURNING last_seq;

-- name: CloseLineage :exec
UPDATE nflog_lineages SET closed_at = sqlc.arg(closed_at) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND closed_at IS NULL;

-- SupersedeLineage marks a lineage superseded (#703: an owner change, in the deadline's fenced
-- transaction that retires it), once.
-- name: SupersedeLineage :exec
UPDATE nflog_lineages SET superseded_at = sqlc.arg(at) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND superseded_at IS NULL;

-- LineageGate reads an owner job's lineage FOR SHARE in the mark transaction (#703 §4.2): an owner
-- change waits for the mark, or the mark sees it. No row reads as live.
-- name: LineageGate :many
SELECT (superseded_at IS NOT NULL)::boolean AS superseded FROM nflog_lineages WHERE org_id = $1 AND id = $2 FOR SHARE;

-- name: LastNflog :one
SELECT seq, firing::text AS firing, sent_at, reason, carried::text AS carried FROM nflog WHERE org_id = $1 AND lineage_id = $2 ORDER BY seq DESC LIMIT 1;

-- InsertNflog writes one row; a replayed (lineage, seq) or key inserts nothing and returns no row.
-- name: InsertNflog :one
INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved, firing_set_hash,
  resolved_set_hash, reason, jobs, window_start, sent_at, fence, carried)
VALUES (sqlc.arg(org_id), sqlc.arg(lineage_id), sqlc.arg(seq), sqlc.arg(idem_key), sqlc.arg(route_id), sqlc.arg(group_key),
  sqlc.arg(firing)::jsonb, sqlc.arg(resolved)::jsonb, sqlc.arg(firing_set_hash), sqlc.arg(resolved_set_hash), sqlc.arg(reason),
  sqlc.arg(jobs), sqlc.arg(window_start), sqlc.arg(sent_at), sqlc.arg(fence), sqlc.arg(carried)::jsonb)
ON CONFLICT DO NOTHING RETURNING 1::int AS inserted;

-- The retention run (24 h): consumed events older than keep; the rows of open lineages but the
-- latest, sent before cut; dead lineages with their rows; the episodes of deleted groups. The
-- caller shares one allowance of nflog rows across the three nflog statements.
-- A transition event above the incident grouper's cursor (#678 §4.4) is kept until the grouper read
-- it, unless the grouper is marked failed (MarkGrouperFailed); no grouper row keeps them all. The
-- other kinds are never read by the grouper.
-- name: PruneConsumedEvents :execrows
DELETE FROM alert_events d WHERE d.org_id = $1 AND d.id IN (
  SELECT e.id FROM alert_events e WHERE e.org_id = $1 AND e.consumed_at < sqlc.arg(before)
    AND (e.kind <> 'transition' OR e.rule_id IS NULL
         OR e.id <= (SELECT g.after_id FROM incident_grouper_state g WHERE g.org_id = $1)
         OR EXISTS (SELECT 1 FROM incident_grouper_state g WHERE g.org_id = $1 AND g.failed_at IS NOT NULL))
  LIMIT sqlc.arg(n)::int);

-- LockGrouperState waits for the incident grouper's visit in flight (its FOR UPDATE) and holds the
-- row to COMMIT (#678 §4.4).
-- name: LockGrouperState :exec
SELECT 1 FROM incident_grouper_state WHERE org_id = $1 FOR UPDATE;

-- MarkGrouperFailed sets failed_at to the Postgres time (test_now in tests only; production
-- passes null) when a consumed transition event above the grouper's cursor (0 without a row) was
-- consumed more than cap_s seconds before it: the prune would otherwise keep it forever. An absent
-- row is inserted with cursor 0. It returns 1 when it marked the grouper.
-- name: MarkGrouperFailed :execrows
WITH t AS (SELECT coalesce(sqlc.narg(test_now)::timestamptz, now()) AS now_at)
INSERT INTO incident_grouper_state AS s (org_id, after_id, fencing, updated_at, failed_at)
SELECT $1, 0, 0, t.now_at, t.now_at FROM t
WHERE EXISTS (SELECT 1 FROM alert_events e WHERE e.org_id = $1 AND e.kind = 'transition' AND e.rule_id IS NOT NULL
  AND e.consumed_at < t.now_at - make_interval(secs => sqlc.arg(cap_s)::bigint)
  AND e.id > coalesce((SELECT g.after_id FROM incident_grouper_state g WHERE g.org_id = $1), 0))
ON CONFLICT (org_id) DO UPDATE SET failed_at = excluded.failed_at WHERE s.failed_at IS NULL;

-- name: PruneNflogRows :execrows
DELETE FROM nflog d WHERE d.org_id = $1 AND (d.lineage_id, d.seq) IN (
  SELECT x.lineage_id, x.seq FROM nflog x JOIN nflog_lineages l ON l.org_id = x.org_id AND l.id = x.lineage_id
  WHERE x.org_id = $1 AND l.closed_at IS NULL AND x.seq < l.last_seq AND x.sent_at < sqlc.arg(cut)
  LIMIT sqlc.arg(n)::int);

-- A dead lineage is closed, or its latest row is all_resolved, and that row (or the close) is
-- older than cut. PruneDeadNflogRows deletes at most n of its rows but the latest;
-- PruneDeadLineages then removes at most n dead lineages whose latest row is their only one, with
-- it: the latest row stays until its lineage goes. A superseded lineage (#703) stays while an owner
-- job or digest member of it is pending: a missing lineage would read as live at the send gate.
-- name: PruneDeadNflogRows :execrows
DELETE FROM nflog d WHERE d.org_id = $1 AND (d.lineage_id, d.seq) IN (
  SELECT x.lineage_id, x.seq FROM nflog x JOIN nflog_lineages l ON l.org_id = x.org_id AND l.id = x.lineage_id
  LEFT JOIN nflog y ON y.org_id = l.org_id AND y.lineage_id = l.id AND y.seq = l.last_seq
  WHERE x.org_id = $1 AND x.seq < l.last_seq AND (l.closed_at IS NOT NULL OR y.reason = 'all_resolved')
    AND coalesce(y.sent_at, l.closed_at) < sqlc.arg(cut)
  LIMIT sqlc.arg(n)::int);

-- name: PruneDeadLineages :one
WITH dead AS (SELECT l.id FROM nflog_lineages l
    LEFT JOIN nflog y ON y.org_id = l.org_id AND y.lineage_id = l.id AND y.seq = l.last_seq
    WHERE l.org_id = $1 AND (l.closed_at IS NOT NULL OR y.reason = 'all_resolved')
      AND coalesce(y.sent_at, l.closed_at) < sqlc.arg(cut)
      AND NOT EXISTS (SELECT 1 FROM nflog o WHERE o.org_id = l.org_id AND o.lineage_id = l.id AND o.seq < l.last_seq)
      AND (l.superseded_at IS NULL
           OR (NOT EXISTS (SELECT 1 FROM delivery_jobs j WHERE j.org_id = l.org_id AND j.lineage_id = l.id AND j.done_at IS NULL)
               AND NOT EXISTS (SELECT 1 FROM notify_digest_members m WHERE m.org_id = l.org_id AND m.lineage_id = l.id)))
    LIMIT sqlc.arg(n)::int),
  gone AS (DELETE FROM nflog n USING dead WHERE n.org_id = $1 AND n.lineage_id = dead.id RETURNING 1),
  lin AS (DELETE FROM nflog_lineages z USING dead WHERE z.org_id = $1 AND z.id = dead.id RETURNING 1)
SELECT (SELECT count(*) FROM gone)::bigint AS rows, (SELECT count(*) FROM lin)::bigint AS lineages;

-- name: PruneOrphanEpisodes :execrows
DELETE FROM notify_alerts d WHERE d.org_id = $1 AND (d.group_hash, d.alert_key, d.starts_at) IN (
  SELECT a.group_hash, a.alert_key, a.starts_at FROM notify_alerts a WHERE a.org_id = $1
    AND NOT EXISTS (SELECT 1 FROM notify_groups g WHERE g.org_id = a.org_id AND g.group_hash = a.group_hash)
  LIMIT sqlc.arg(n)::int);

-- MarkDispatcher marks the transaction as this release's dispatcher: the guard trigger lets its
-- writes to a routed organisation's state through (#575, N2).
-- name: MarkDispatcher :exec
SELECT set_config('pulsus.dispatcher', '3', true), set_config('pulsus.dispatch_writer', 'sources_v1', true);

-- OrgPolicyState is the routed version and the head of the organisation's policy.
-- name: OrgPolicyState :one
SELECT coalesce((SELECT s.policy_version FROM dispatch_state s WHERE s.org_id = $1), 0)::bigint AS routed,
  coalesce((SELECT max(p.version) FROM notification_policies p WHERE p.org_id = $1), 0)::bigint AS head;

-- name: OrgMaxEventID :one
SELECT coalesce(max(id), 0)::bigint AS id FROM alert_events WHERE org_id = $1;

-- name: OrgMaxPending :one
SELECT id FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL ORDER BY id DESC LIMIT 1;

-- name: OrgPendingThrough :one
SELECT EXISTS (SELECT 1 FROM alert_events WHERE org_id = sqlc.arg(org_id) AND consumed_at IS NULL
  AND id <= sqlc.arg(through)::bigint)::boolean AS pending;

-- name: OrgDueBefore :one
SELECT EXISTS (SELECT 1 FROM notify_groups WHERE org_id = sqlc.arg(org_id) AND next_flush_at < sqlc.arg(before))::boolean AS due;

-- EpisodesByAlertKeys locks every copy of the fingerprints, with its group's receiver reference
-- (NULL on a legacy group: @default); copies of deleted groups are not read.
-- name: EpisodesByAlertKeys :many
SELECT a.group_hash, a.alert_key, a.starts_at, a.state, a.rule_id, a.labels::text AS labels, a.ends_at, a.event_id, a.origin,
  coalesce(array_to_string(a.route_ids, ','), '')::text AS route_ids, coalesce(g.receiver_ref, '@default')::text AS ref,
  coalesce(a.muted_by, '')::text AS muted_by, coalesce(a.unseen, '')::text AS unseen
FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
WHERE a.org_id = sqlc.arg(org_id) AND a.alert_key = ANY(sqlc.arg(alert_keys)::bytea[])
ORDER BY a.alert_key, a.starts_at, a.group_hash FOR UPDATE OF a;

-- OrgOpenEpisodes locks every open copy of the organisation, in alert-key order.
-- name: OrgOpenEpisodes :many
SELECT a.group_hash, a.alert_key, a.starts_at, a.state, a.rule_id, a.labels::text AS labels, a.ends_at, a.event_id, a.origin,
  coalesce(array_to_string(a.route_ids, ','), '')::text AS route_ids, coalesce(g.receiver_ref, '@default')::text AS ref,
  coalesce(a.muted_by, '')::text AS muted_by
FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
WHERE a.org_id = $1 AND a.ends_at IS NULL
ORDER BY a.alert_key, a.starts_at, a.group_hash FOR UPDATE OF a;

-- name: LockDispatchState :one
SELECT enabled_at, policy_version FROM dispatch_state WHERE org_id = $1 FOR UPDATE;

-- OrgGroups locks every group of the organisation in group-hash order (the switch).
-- name: OrgGroups :many
SELECT group_hash FROM notify_groups WHERE org_id = $1 ORDER BY group_hash FOR UPDATE;

-- name: ClearCutoffs :exec
UPDATE notify_groups SET cutoff_event_id = NULL, cutoff_holds = NULL, cutoff_deadline = NULL
WHERE org_id = $1 AND (cutoff_event_id IS NOT NULL OR cutoff_holds IS NOT NULL OR cutoff_deadline IS NOT NULL);

-- name: SwitchPolicy :exec
INSERT INTO dispatch_state (org_id, enabled_at, policy_version, switched_at)
VALUES (sqlc.arg(org_id), sqlc.arg(enabled_at), sqlc.arg(policy_version), sqlc.arg(switched_at))
ON CONFLICT (org_id) DO UPDATE SET policy_version = EXCLUDED.policy_version, switched_at = EXCLUDED.switched_at;

-- DeleteCopies deletes episode copies named by (group, alert key, start).
-- name: DeleteCopies :exec
DELETE FROM notify_alerts a
USING ROWS FROM (unnest(sqlc.arg(group_hashes)::bytea[]), unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[])) AS u(g, k, s)
WHERE a.org_id = sqlc.arg(org_id) AND a.group_hash = u.g AND a.alert_key = u.k AND a.starts_at = u.s;

-- RuleHeads are the rules' head fields that routing labels need, with their deletion and whether they tell anybody.
-- name: RuleHeads :many
SELECT a.id, a.uid, a.title, a.deleted_at, coalesce(v.spec->>'severity', '')::text AS severity, coalesce((v.spec->>'notify')::boolean, true)::boolean AS notify
FROM alert_rules a JOIN alert_rule_versions v ON v.org_id = a.org_id AND v.rule_id = a.id AND v.version = a.head_version
WHERE a.org_id = $1 AND a.id = ANY(sqlc.arg(rule_ids)::uuid[]);

-- RulePauseHolds (#616, #575) are the pause spans of the rules that can still hold a deadline at
-- or after w, with each rule's deleted_at.
-- name: RulePauseHolds :many
SELECT s.rule_id, s.paused_at, s.resumed_at, s.settled_at, a.deleted_at FROM rule_pause_spans s
JOIN alert_rules a ON a.org_id = s.org_id AND a.id = s.rule_id
WHERE s.org_id = $1 AND s.rule_id = ANY(sqlc.arg(rule_ids)::uuid[]) AND (s.settled_at IS NULL OR s.settled_at > sqlc.arg(w)::timestamptz);

-- RoutedSnapshot reads, in one statement and so one snapshot (§3.5): the receiver reference's
-- contact point (the live default for @default, else the live contact point of that uid) with its
-- receiver revision, the organisation's route revision, and the heads of the rules (notify,
-- notify_revision, paused, deleted_at, title, severity, annotations) as a JSON array.
-- name: RoutedSnapshot :one
WITH s AS (SELECT r.revision FROM notify_route_state r WHERE r.org_id = $1),
  c AS (SELECT p.id, p.uid, p.name, p.delivery, p.integrations, p.receiver_revision FROM contact_points p
        WHERE p.org_id = $1 AND p.deleted_at IS NULL
          AND CASE WHEN sqlc.arg(ref)::text = '@default' THEN p.is_default ELSE p.uid = sqlc.arg(ref)::text END),
  h AS (SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'uid', a.uid, 'title', a.title, 'deletedAt', a.deleted_at,
          'notifyRevision', a.notify_revision, 'paused', a.paused, 'severity', coalesce(v.spec->>'severity', ''),
          'annotations', coalesce(v.spec->'annotations', '{}'::jsonb), 'notify', coalesce((v.spec->>'notify')::boolean, true))), '[]'::jsonb) AS rules
        FROM alert_rules a JOIN alert_rule_versions v ON v.org_id = a.org_id AND v.rule_id = a.id AND v.version = a.head_version
        WHERE a.org_id = $1 AND a.id = ANY(sqlc.arg(rule_ids)::uuid[]))
SELECT coalesce((SELECT revision FROM s), 0)::bigint AS route_revision, (c.id IS NOT NULL)::boolean AS found,
  coalesce(c.id, '00000000-0000-0000-0000-000000000000'::uuid)::uuid AS receiver, coalesce(c.uid, '')::text AS uid,
  coalesce(c.name, '')::text AS name, coalesce(c.delivery::text, '{}')::text AS delivery,
  coalesce(c.integrations::text, '[]')::text AS integrations, coalesce(c.receiver_revision, 0)::bigint AS receiver_revision,
  (SELECT rules FROM h)::text AS rules
FROM (SELECT 1) AS one LEFT JOIN c ON true;

-- Incident routing (#694 §3.4). Every statement runs in the dispatcher's organisation-bound,
-- fenced ingest or flush transaction.

-- GrouperGate is the grouper's progress the ingest gate needs: its cursor, its lowest held event
-- (0: none), whether it failed, and its gap; no row: the grouper never visited.
-- name: GrouperGate :many
SELECT s.after_id,
  coalesce((SELECT min(p.event_id) FROM incident_grouper_pending p WHERE p.org_id = sqlc.arg(org_id)), 0)::bigint AS min_pending,
  (s.failed_at IS NOT NULL)::boolean AS failed, s.gap_until
FROM incident_grouper_state s WHERE s.org_id = sqlc.arg(org_id);

-- FirstVisibleAbove is the id and visibility of the first unconsumed transition event (the kind
-- the grouper folds) above g.
-- name: FirstVisibleAbove :many
SELECT id, coalesce(visible_at, created_at)::timestamptz AS visible FROM alert_events
WHERE org_id = sqlc.arg(org_id) AND consumed_at IS NULL AND id > sqlc.arg(g)::bigint
  AND kind = 'transition' AND rule_id IS NOT NULL ORDER BY id LIMIT 1;

-- IncidentsAt is, per (rule, hash, start), the newest stamped state transition at or before start
-- (its time, incident and state) and the incident whose membership of the alert covers start
-- (joined at or before it and not left before it; written by every release since #678), null
-- when none or more than one does (#694 review r2).
-- name: IncidentsAt :many
SELECT k.rule_id::uuid AS rule_id, k.labels_hash::bytea AS labels_hash, k.at::timestamptz AS at, t.at AS stamp_at, t.incident_id,
  coalesce(t.to_state, '')::text AS to_state,
  (SELECT CASE WHEN count(*) = 1 THEN (array_agg(m.incident_id))[1] END FROM incident_alerts m
     WHERE m.org_id = sqlc.arg(org_id) AND m.rule_id = k.rule_id AND m.labels_hash = k.labels_hash
       AND m.joined_at <= k.at AND (m.left_at IS NULL OR m.left_at >= k.at))::uuid AS member
FROM ROWS FROM (
    unnest(sqlc.arg(rule_ids)::uuid[]),
    unnest(sqlc.arg(labels_hashes)::bytea[]),
    unnest(sqlc.arg(ats)::timestamptz[])) AS k(rule_id, labels_hash, at)
LEFT JOIN LATERAL (SELECT x.at, x.incident_id, x.to_state FROM alert_transitions x
  WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = k.rule_id AND x.labels_hash = k.labels_hash AND x.at <= k.at
    AND x.kind = 'state' AND x.incident_id IS NOT NULL ORDER BY x.at DESC LIMIT 1) t ON true;

-- name: IncidentRoute :many
SELECT group_key FROM incident_routes WHERE org_id = sqlc.arg(org_id) AND incident_id = sqlc.arg(incident_id) AND ref = sqlc.arg(ref);

-- name: InsertIncidentRoute :exec
INSERT INTO incident_routes (org_id, incident_id, ref, group_key, created_at, fencing)
VALUES (sqlc.arg(org_id), sqlc.arg(incident_id), sqlc.arg(ref), sqlc.arg(group_key), sqlc.arg(created_at), sqlc.arg(fencing))
ON CONFLICT (org_id, incident_id, ref) DO NOTHING;

-- name: InsertRouteFallback :exec
INSERT INTO incident_route_fallbacks (org_id, rule_id, labels_hash, starts_at, ref, group_key, created_at)
VALUES (sqlc.arg(org_id), sqlc.arg(rule_id), sqlc.arg(labels_hash), sqlc.arg(starts_at), sqlc.arg(ref), sqlc.arg(group_key), sqlc.arg(created_at))
ON CONFLICT (org_id, rule_id, labels_hash, starts_at, ref) DO NOTHING;

-- MemberFallbacks is the fallback placements at ref of the members of an incident, by start.
-- name: MemberFallbacks :many
SELECT f.rule_id, f.labels_hash, f.starts_at, f.group_key FROM incident_route_fallbacks f
JOIN incident_alerts a ON a.org_id = f.org_id AND a.rule_id = f.rule_id AND a.labels_hash = f.labels_hash
WHERE f.org_id = sqlc.arg(org_id) AND a.org_id = sqlc.arg(org_id) AND a.incident_id = sqlc.arg(incident_id) AND f.ref = sqlc.arg(ref)
ORDER BY f.starts_at, f.rule_id, f.labels_hash;

-- name: PruneRouteFallbacks :execrows
DELETE FROM incident_route_fallbacks WHERE org_id = sqlc.arg(org_id) AND created_at < sqlc.arg(before);

-- name: IncidentNumber :many
SELECT number FROM incidents WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- FirstUnsettledOpen is the first transition event in (g, eb], consumed or not, of an alert with an
-- open episode: the cut to an incident route waits for the grouper to settle it (#694 review r1 #1).
-- name: FirstUnsettledOpen :many
SELECT e.id, coalesce(e.visible_at, e.created_at)::timestamptz AS visible FROM alert_events e
WHERE e.org_id = sqlc.arg(org_id) AND e.kind = 'transition' AND e.rule_id IS NOT NULL
  AND e.id > sqlc.arg(g)::bigint AND e.id <= sqlc.arg(eb)::bigint
  AND EXISTS (SELECT 1 FROM notify_alerts a WHERE a.org_id = sqlc.arg(org_id) AND a.ends_at IS NULL
    AND a.alert_key = uuid_send(e.rule_id) || e.labels_hash)
ORDER BY e.id LIMIT 1;

-- GroupKeyOf is the key of a group (no row: there is no such group).
-- name: GroupKeyOf :many
SELECT group_key FROM notify_groups WHERE org_id = sqlc.arg(org_id) AND group_hash = sqlc.arg(group_hash);
