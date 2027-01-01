-- Silences (ALR-077, ALR-078, ADR-0098, T11 §4.6). Every statement runs in an organisation-bound transaction (RLS)
-- and names org_id explicitly (T11-002).

-- LockSilences serialises the saves of the organisation's silences, and with LockSilencesShared a save with the deadlines: once a
-- save has answered, every later decision sees it.
-- name: LockSilences :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.silences:' || sqlc.arg(org_id)::uuid::text, 0));

-- name: LockSilencesShared :exec
SELECT pg_advisory_xact_lock_shared(hashtextextended('pulsus.silences:' || sqlc.arg(org_id)::uuid::text, 0));

-- SilenceClock is the time by which silences begin and end: the database's, read after the lock. now() would be
-- that of the transaction's start.
-- name: SilenceClock :one
SELECT clock_timestamp()::timestamptz AS at;

-- ActiveSilences are those with a window at now, when that window ends, and since when the silence holds as it is now: the start of the
-- window, or its last change after that.
-- name: ActiveSilences :many
SELECT s.id, s.uid, s.etag, s.scope::text AS scope, s.schedule::text AS schedule, s.alert_keys, s.reason, s.created_by_kind, s.created_by,
  w.ends_at::timestamptz AS ends_at, greatest(w.starts_at, s.updated_at)::timestamptz AS since
FROM (SELECT x.silence_id, min(x.starts_at) AS starts_at, max(x.ends_at) AS ends_at FROM silence_windows x WHERE x.org_id = sqlc.arg(org_id)
    AND x.ends_at > sqlc.arg(now)::timestamptz AND x.starts_at <= sqlc.arg(now)::timestamptz GROUP BY x.silence_id) w
JOIN silences s ON s.org_id = sqlc.arg(org_id) AND s.id = w.silence_id AND s.ended_at IS NULL
ORDER BY s.uid COLLATE "C";

-- RuleScopeFacts is where the rules are: the path of their folder, the root for one that is gone, and the live boards
-- they are linked to. What is in a Personal area is left out, so a silence on it matches nothing.
-- name: RuleScopeFacts :many
-- audience: shared
SELECT r.id, coalesce(f.path, '/')::text AS path,
  coalesce((SELECT array_agg(DISTINCT b.uid) FROM alert_rule_links l
    JOIN boards b ON b.org_id = l.org_id AND b.uid = l.board_uid AND b.deleted_at IS NULL AND NOT l.board_gone
    JOIN folders bf ON bf.org_id = b.org_id AND bf.id = b.folder_id AND bf.owner_id IS NULL
    WHERE l.org_id = r.org_id AND l.rule_id = r.id), '{}')::text[] AS boards
FROM alert_rules r LEFT JOIN folders f ON f.org_id = r.org_id AND f.id = r.folder_id AND f.deleted_at IS NULL AND f.owner_id IS NULL
WHERE r.org_id = sqlc.arg(org_id) AND r.id = ANY(sqlc.arg(rule_ids)::uuid[]);

-- The API's reads (ALR-077). now is the database's time.

-- SilencesPage is a batch of the silences after the cursor (after_end, after_uid), with the window in progress at now, else the next one.
-- Those that aren't over come by the end of their last window, the soonest first; with ended those that are, the last to end first.
-- With a uid it is that one alone, whatever ended says.
-- name: SilencesPage :many
SELECT s.id, s.uid, s.etag, s.scope::text AS scope, s.schedule::text AS schedule, s.alert_keys, s.reason, s.last_end, s.created_at, s.created_by_kind,
  s.created_by, s.updated_at, s.updated_by_kind, s.updated_by, s.ended_at, s.ended_by_kind, s.ended_by, w.starts_at, w.ends_at
FROM silences s LEFT JOIN LATERAL (SELECT x.starts_at, x.ends_at FROM silence_windows x WHERE x.org_id = s.org_id AND x.silence_id = s.id
    AND x.ends_at > sqlc.arg(now)::timestamptz ORDER BY x.starts_at LIMIT 1) w ON true
WHERE s.org_id = sqlc.arg(org_id) AND CASE WHEN sqlc.arg(uid)::text <> '' THEN s.uid = sqlc.arg(uid)::text
  WHEN sqlc.arg(ended)::boolean THEN s.last_end <= sqlc.arg(now)::timestamptz
    AND (sqlc.arg(after_uid)::text = '' OR (s.last_end, s.uid COLLATE "C") < (sqlc.arg(after_end)::timestamptz, sqlc.arg(after_uid)::text COLLATE "C"))
  ELSE s.last_end > sqlc.arg(now)::timestamptz
    AND (sqlc.arg(after_uid)::text = '' OR (s.last_end, s.uid COLLATE "C") > (sqlc.arg(after_end)::timestamptz, sqlc.arg(after_uid)::text COLLATE "C")) END
ORDER BY CASE WHEN NOT sqlc.arg(ended)::boolean THEN s.last_end END, CASE WHEN NOT sqlc.arg(ended)::boolean THEN s.uid COLLATE "C" END,
  s.last_end DESC, s.uid COLLATE "C" DESC
LIMIT sqlc.arg(n)::int;

-- name: CountOpenSilences :one
SELECT count(*)::bigint AS n FROM silences WHERE org_id = sqlc.arg(org_id) AND last_end > sqlc.arg(now)::timestamptz;

-- SilenceRules are the live rules as a silence sees them.
-- name: SilenceRules :many
SELECT r.id, r.uid, r.title, r.paused, coalesce(v.spec->'labels', '{}'::jsonb)::text AS labels, coalesce(v.spec->>'severity', '')::text AS severity,
  coalesce((v.spec->>'notify')::boolean, true)::boolean AS notify, coalesce(v.spec->>'ownerTeam', '')::text AS owner_team
FROM alert_rules r JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
WHERE r.org_id = sqlc.arg(org_id) AND r.deleted_at IS NULL ORDER BY r.uid COLLATE "C";

-- SilenceAlerts are the instances of the live rules in one of the states (none given: all), of the rule when one is given.
-- name: SilenceAlerts :many
SELECT i.rule_id, i.labels_hash, i.state, i.state_since, i.labels::text AS labels, i.is_placeholder
FROM alert_instances i JOIN alert_rules r ON r.org_id = i.org_id AND r.id = i.rule_id AND r.deleted_at IS NULL
WHERE i.org_id = sqlc.arg(org_id) AND (cardinality(sqlc.arg(states)::text[]) = 0 OR i.state = ANY(sqlc.arg(states)::text[]))
  AND (sqlc.narg(rule_id)::uuid IS NULL OR i.rule_id = sqlc.narg(rule_id)::uuid);

-- SilencedLabels are the labels of the instances that the keys (rule id, labels hash) name.
-- name: SilencedLabels :many
SELECT i.rule_id, i.labels_hash, i.labels::text AS labels
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[])) AS u(rule_id, labels_hash)
JOIN alert_instances i ON i.org_id = sqlc.arg(org_id) AND i.rule_id = u.rule_id AND i.labels_hash = u.labels_hash;

-- SharedPlaces are those of the folders and boards that are live and in Shared: anything else is unknown to a silence.
-- name: SharedPlaces :many
-- audience: shared
SELECT 'folder'::text AS kind, f.uid, f.title FROM folders f
WHERE f.org_id = sqlc.arg(org_id) AND f.uid = ANY(sqlc.arg(folders)::text[]) AND f.deleted_at IS NULL AND f.owner_id IS NULL
UNION ALL
SELECT 'board'::text, b.uid, b.title FROM boards b JOIN folders f ON f.org_id = b.org_id AND f.id = b.folder_id
WHERE b.org_id = sqlc.arg(org_id) AND b.uid = ANY(sqlc.arg(boards)::text[]) AND b.deleted_at IS NULL AND f.owner_id IS NULL;

-- MessagesOnTheirWay counts the notifications that are decided and not finished, those collected in a digest too, and name one of the
-- alerts (keys in hex, as the payloads have them).
-- name: MessagesOnTheirWay :one
WITH m AS (
  SELECT j.id::text AS message, v.value AS payload FROM delivery_jobs j
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.payload#>'{digest,members}') = 'array' THEN j.payload#>'{digest,members}'
    ELSE jsonb_build_array(j.payload) END) AS v(value)
  WHERE j.org_id = sqlc.arg(org_id) AND j.done_at IS NULL AND j.kind = 'notification'
  UNION ALL
  SELECT d.job_id::text, x.payload FROM notify_digests d JOIN notify_digest_members x ON x.org_id = d.org_id AND x.digest_id = d.id
  WHERE d.org_id = sqlc.arg(org_id))
SELECT count(DISTINCT m.message)::bigint AS n FROM m
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.payload->'alerts') = 'array' THEN m.payload->'alerts' ELSE '[]'::jsonb END) AS a(value)
WHERE a.value->>'key' = ANY(sqlc.arg(keys)::text[]);

-- InsertSilence writes nothing when the uid is taken.
-- name: InsertSilence :execrows
INSERT INTO silences (org_id, id, uid, scope, schedule, alert_keys, reason, last_end, created_at, created_by_kind, created_by,
  updated_at, updated_by_kind, updated_by)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(uid), sqlc.arg(scope)::text::jsonb, sqlc.arg(schedule)::text::jsonb, sqlc.arg(alert_keys)::bytea[],
  sqlc.arg(reason), sqlc.arg(last_end), sqlc.arg(at), sqlc.arg(by_kind), sqlc.narg(by_id), sqlc.arg(at), sqlc.arg(by_kind), sqlc.narg(by_id))
ON CONFLICT (org_id, uid) DO NOTHING;

-- SilenceForUpdate locks the silence to COMMIT.
-- name: SilenceForUpdate :one
SELECT id, uid, etag, scope::text AS scope, schedule::text AS schedule, alert_keys, reason, last_end, created_at, created_by_kind, created_by,
  updated_at, updated_by_kind, updated_by, ended_at, ended_by_kind, ended_by
FROM silences WHERE org_id = $1 AND uid = $2 FOR UPDATE;

-- UpdateSilence writes what can change; wake asks the leader to look at the groups that the silence mutes, and never takes back
-- an earlier wish. ended_at is set once.
-- name: UpdateSilence :one
UPDATE silences SET etag = etag + 1, scope = sqlc.arg(scope)::text::jsonb, schedule = sqlc.arg(schedule)::text::jsonb,
  alert_keys = sqlc.arg(alert_keys)::bytea[], reason = sqlc.arg(reason), last_end = sqlc.arg(last_end),
  updated_at = sqlc.arg(at)::timestamptz, updated_by_kind = sqlc.arg(by_kind)::text, updated_by = sqlc.narg(by_id)::uuid,
  ended_at = CASE WHEN sqlc.arg(ended)::boolean THEN sqlc.arg(at)::timestamptz END,
  ended_by_kind = CASE WHEN sqlc.arg(ended)::boolean THEN sqlc.arg(by_kind)::text END, ended_by = CASE WHEN sqlc.arg(ended)::boolean THEN sqlc.narg(by_id)::uuid END,
  wake_pending = wake_pending OR sqlc.arg(wake)::boolean
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) AND etag = sqlc.arg(etag) AND ended_at IS NULL
RETURNING etag;

-- name: SilenceWindows :many
SELECT starts_at, ends_at, planned_end, ended_by_kind, ended_by FROM silence_windows
WHERE org_id = $1 AND silence_id = $2 ORDER BY starts_at;

-- DropSilenceWindows deletes the windows that aren't in keep, but never one that was ended by hand.
-- name: DropSilenceWindows :exec
DELETE FROM silence_windows WHERE org_id = sqlc.arg(org_id) AND silence_id = sqlc.arg(silence_id) AND planned_end IS NULL
  AND starts_at <> ALL(sqlc.arg(keep)::timestamptz[]);

-- PutSilenceWindows writes the windows; one that was ended by hand stays as it is.
-- name: PutSilenceWindows :exec
INSERT INTO silence_windows AS w (org_id, silence_id, starts_at, ends_at, planned_end, ended_by_kind, ended_by)
SELECT sqlc.arg(org_id)::uuid, sqlc.arg(silence_id)::uuid, u.s, u.e, u.p, nullif(u.k, ''), u.b
FROM ROWS FROM (unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(ends)::timestamptz[]), unnest(sqlc.arg(planned)::timestamptz[]),
  unnest(sqlc.arg(by_kinds)::text[]), unnest(sqlc.arg(by_ids)::uuid[])) AS u(s, e, p, k, b)
ON CONFLICT (org_id, silence_id, starts_at) DO UPDATE SET ends_at = EXCLUDED.ends_at, planned_end = EXCLUDED.planned_end,
  ended_by_kind = EXCLUDED.ended_by_kind, ended_by = EXCLUDED.ended_by
WHERE w.planned_end IS NULL AND (w.ends_at, w.planned_end) IS DISTINCT FROM (EXCLUDED.ends_at, EXCLUDED.planned_end);

-- The dispatcher's (ADR-0098, T16 §4.8). test_now, in tests only, stands for the database's clock.

-- SetMutedBy records what mutes each copy of the group ('' nothing), and when it was told after an earlier mute, for a copy that
-- takes over from the alert's last one.
-- name: SetMutedBy :exec
UPDATE notify_alerts a SET muted_by = nullif(u.v, ''), unmuted_at = coalesce(u.t, a.unmuted_at)
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(vals)::text[]),
  unnest(sqlc.arg(unmuted)::timestamptz[])) AS u(k, s, v, t)
WHERE a.org_id = sqlc.arg(org_id) AND a.group_hash = sqlc.arg(group_hash) AND a.alert_key = u.k AND a.starts_at = u.s;

-- ToldAfterMute clears the mark of the copies that a message of this transaction tells, and keeps its time, which is that of its jobs.
-- name: ToldAfterMute :exec
UPDATE notify_alerts a SET muted_by = NULL, unmuted_at = now()
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[])) AS u(k, s)
WHERE a.org_id = sqlc.arg(org_id) AND a.group_hash = sqlc.arg(group_hash) AND a.alert_key = u.k AND a.starts_at = u.s;

-- TxNow is the time of the transaction: that of its jobs, and of ToldAfterMute.
-- name: TxNow :one
SELECT now()::timestamptz AS at;

-- CopiesElsewhere are the copies, in other groups, of the episodes that run at w. told: the latest row of the group's open lineage has it. can_tell:
-- the group's contact point, as it was decided last, has an integration that is enabled; true as long as the group was never decided. due is when
-- the group is decided or looked at next. waiting_since: when the group's latest row was decided, if its message to an integration still waits its turn, so nobody there has
-- heard of it yet. members name the episodes as nflog does.
-- A message is found by its key (notify.JobKey), which the row's key and the integration's index at that time give: all indexes are tried (a contact point has at most 20
-- integrations), since the contact point may have been edited. In a lane it waits as long as it, one before it or its own part is put behind others (after_mute) or was put off or
-- tried by the worker (last_error): an ordinary one that is due now counts as sent, as everywhere. In a digest that a rate limit made it waits until that was sent. The digest's
-- members have the key until the worker freezes its body, then the digest's message names it, its short form too (digests).
-- name: CopiesElsewhere :many
WITH digests AS MATERIALIZED (SELECT decode(k, 'hex') AS key FROM delivery_jobs j, jsonb_array_elements_text(j.payload#>'{digest,keys}') k
  WHERE j.org_id = sqlc.arg(org_id) AND j.done_at IS NULL AND j.order_key IS NULL AND j.payload#>>'{digest,cause}' <> 'schedule')
SELECT a.group_hash, a.alert_key, a.starts_at, (a.muted_by IS NOT NULL)::boolean AS marked,
  least(g.next_flush_at, coalesce(g.look_at, g.next_flush_at))::timestamptz AS due,
  EXISTS (SELECT 1 FROM nflog_lineages l JOIN nflog n ON n.org_id = l.org_id AND n.lineage_id = l.id AND n.seq = l.last_seq
    WHERE l.org_id = a.org_id AND l.receiver = g.receiver AND l.group_hash = a.group_hash AND l.closed_at IS NULL
      AND (n.firing @> u.m::jsonb OR n.carried @> u.m::jsonb))::boolean AS told,
  (NOT g.decided OR EXISTS (SELECT 1 FROM contact_points p, jsonb_array_elements(p.integrations) i
    WHERE p.org_id = a.org_id AND p.id = g.receiver AND p.deleted_at IS NULL AND i->'disabled' IS DISTINCT FROM 'true'::jsonb))::boolean AS can_tell,
  (SELECT max(n.sent_at) FROM nflog_lineages l JOIN nflog n ON n.org_id = l.org_id AND n.lineage_id = l.id AND n.seq = l.last_seq
    CROSS JOIN LATERAL generate_series(0, 19) i
    CROSS JOIN LATERAL (SELECT sha256('d1'::bytea || int4send(32) || n.idem_key || int2send(i::smallint)) AS key) k
    WHERE l.org_id = a.org_id AND l.receiver = g.receiver AND l.group_hash = a.group_hash AND l.closed_at IS NULL
      AND (EXISTS (SELECT 1 FROM delivery_jobs j JOIN delivery_jobs p ON p.org_id = j.org_id AND p.order_key = j.order_key AND p.order_seq <= j.order_seq
          WHERE j.org_id = l.org_id AND j.idem_key = k.key AND j.status <> 'delivered' AND p.done_at IS NULL AND (p.after_mute OR p.last_error IS NOT NULL))
        OR EXISTS (SELECT 1 FROM notify_digest_members m JOIN notify_digests d ON d.org_id = m.org_id AND d.id = m.digest_id
          WHERE m.org_id = l.org_id AND m.idem_key = k.key AND d.state = 'open' AND d.cause <> 'schedule')
        OR EXISTS (SELECT 1 FROM digests x WHERE x.key = k.key)))::timestamptz AS waiting_since
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]), unnest(sqlc.arg(members)::text[])) AS u(k, s, m)
JOIN notify_alerts a ON a.org_id = sqlc.arg(org_id) AND a.alert_key = u.k AND a.starts_at = u.s
JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
WHERE a.group_hash <> sqlc.arg(group_hash)::bytea AND (a.ends_at IS NULL OR a.ends_at > sqlc.arg(w)::timestamptz);

-- MarkCopies marks copies of several groups that have no mark yet.
-- name: MarkCopies :exec
UPDATE notify_alerts a SET muted_by = sqlc.arg(mark)::text
FROM ROWS FROM (unnest(sqlc.arg(group_hashes)::bytea[]), unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[])) AS u(g, k, s)
WHERE a.org_id = sqlc.arg(org_id) AND a.group_hash = u.g AND a.alert_key = u.k AND a.starts_at = u.s AND a.muted_by IS NULL;

-- LookSoon makes groups due for a look. One that was never decided waits for its first deadline.
-- name: LookSoon :exec
UPDATE notify_groups g SET look_at = coalesce(sqlc.narg(test_now)::timestamptz, clock_timestamp())
WHERE g.org_id = sqlc.arg(org_id) AND g.group_hash = ANY(sqlc.arg(group_hashes)::bytea[]) AND g.decided
  AND (g.look_at IS NULL OR g.look_at > coalesce(sqlc.narg(test_now)::timestamptz, clock_timestamp()));

-- WakeSilenced makes the groups that a changed or ended silence mutes due for a look, and takes back the silences' wish. A silence
-- that is being saved is left for the next time.
-- name: WakeSilenced :one
WITH w AS (UPDATE silences s SET wake_pending = false WHERE s.org_id = sqlc.arg(org_id) AND s.id IN (
    SELECT x.id FROM silences x WHERE x.org_id = sqlc.arg(org_id) AND x.wake_pending FOR UPDATE SKIP LOCKED) RETURNING s.id),
  g AS (UPDATE notify_groups n SET look_at = coalesce(sqlc.narg(test_now)::timestamptz, clock_timestamp())
    WHERE n.org_id = sqlc.arg(org_id) AND n.muted_by && (SELECT coalesce(array_agg(w.id), '{}') FROM w)
      AND n.look_at > coalesce(sqlc.narg(test_now)::timestamptz, clock_timestamp()) RETURNING 1)
SELECT (SELECT count(*) FROM g)::bigint AS groups;

-- LookState is whether a silence wishes a wake, and by how many seconds the oldest look is late (-1: none is due). A group whose regular
-- deadline is due needs no look.
-- name: LookState :one
SELECT EXISTS (SELECT 1 FROM silences s WHERE s.org_id = sqlc.arg(org_id) AND s.wake_pending)::boolean AS wake,
  coalesce((SELECT extract(epoch FROM coalesce(sqlc.narg(test_now)::timestamptz, clock_timestamp()) - min(g.look_at)) FROM notify_groups g
    WHERE g.org_id = sqlc.arg(org_id) AND g.look_at <= coalesce(sqlc.narg(test_now)::timestamptz, clock_timestamp())
      AND g.next_flush_at > sqlc.arg(due)::timestamptz), -1)::float8 AS late;

-- DueLooks are the groups to look at, the oldest first, but those whose regular deadline is due.
-- name: DueLooks :many
SELECT group_hash FROM notify_groups
WHERE org_id = sqlc.arg(org_id) AND look_at <= coalesce(sqlc.narg(test_now)::timestamptz, clock_timestamp()) AND next_flush_at > sqlc.arg(due)::timestamptz
  AND NOT (group_hash = ANY(sqlc.arg(skip)::bytea[]))
ORDER BY look_at LIMIT sqlc.arg(n)::int;

-- SetLook is all that a look writes when no mute has gone.
-- name: SetLook :exec
UPDATE notify_groups SET look_at = sqlc.narg(look_at), muted_by = sqlc.narg(muted_by)::uuid[]
WHERE org_id = sqlc.arg(org_id) AND group_hash = sqlc.arg(group_hash);

-- NextEpisodes are the episodes that follow those of the alerts that end at ends without a break, however many, in whatever group they have
-- a copy, each once.
-- name: NextEpisodes :many
WITH RECURSIVE f(k, at) AS (
  SELECT u.k, u.e FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(ends)::timestamptz[])) AS u(k, e)
  UNION SELECT a.alert_key, a.ends_at FROM f JOIN notify_alerts a ON a.org_id = sqlc.arg(org_id) AND a.alert_key = f.k AND a.starts_at = f.at
    AND a.ends_at IS NOT NULL)
SELECT DISTINCT a.alert_key, a.starts_at, a.state FROM f JOIN notify_alerts a ON a.org_id = sqlc.arg(org_id) AND a.alert_key = f.k AND a.starts_at = f.at;

-- The marks of silenced alerts: what people see. No decision reads them.

-- OpenEpisodes are the alerts that run, each once, as the dispatcher knows them.
-- name: OpenEpisodes :many
SELECT DISTINCT ON (a.alert_key) a.alert_key, a.starts_at, a.state, a.labels FROM notify_alerts a
WHERE a.org_id = sqlc.arg(org_id) AND a.ends_at IS NULL ORDER BY a.alert_key, a.starts_at DESC;

-- OpenMarks are the marks without an end, with the end of the window that each began in.
-- name: OpenMarks :many
SELECT m.rule_id, m.labels_hash, m.starts_at, m.state, m.silence_id, m.muted_from,
  (SELECT w.ends_at FROM silence_windows w WHERE w.org_id = m.org_id AND w.silence_id = m.silence_id AND w.starts_at <= m.muted_from
    ORDER BY w.starts_at DESC LIMIT 1) AS window_end
FROM silenced_alerts m WHERE m.org_id = sqlc.arg(org_id) AND m.muted_to IS NULL;

-- RunEnds are the ends of runs of alerts in one state: by their copies, or by the history once no group has one any more; NULL for one that lasts, or that ends
-- after before. A pause ends none.
-- name: RunEnds :many
SELECT u.n::bigint AS n, (CASE WHEN c.n > 0 THEN c.at ELSE
  (SELECT min(t.at) FROM (SELECT x.at FROM alert_transitions x WHERE x.org_id = sqlc.arg(org_id) AND x.rule_id = u.r AND x.labels_hash = u.h
    AND x.at > u.s AND x.at < u.b AND x.kind = 'state' AND x.to_state <> u.st AND x.to_state <> 'paused' OFFSET 0) t) END)::timestamptz AS ends_at
FROM ROWS FROM (unnest(sqlc.arg(alert_keys)::bytea[]), unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]),
  unnest(sqlc.arg(states)::text[]), unnest(sqlc.arg(befores)::timestamptz[])) WITH ORDINALITY AS u(k, r, h, s, st, b, n)
CROSS JOIN LATERAL (SELECT count(*) AS n, max(a.ends_at) AS at FROM notify_alerts a
  WHERE a.org_id = sqlc.arg(org_id) AND a.alert_key = u.k AND a.starts_at = u.s AND a.state = u.st) c;

-- CloseMark ends a mark; one statement for each, so that the plan doesn't depend on how many there are. IS TRUE: see OpenNewMarks.
-- name: CloseMark :batchexec
UPDATE silenced_alerts SET muted_to = sqlc.arg(muted_to)::timestamptz WHERE org_id = sqlc.arg(org_id) AND rule_id = sqlc.arg(rule_id) AND labels_hash = sqlc.arg(labels_hash)
  AND (silence_id = sqlc.arg(silence_id)) IS TRUE AND starts_at = sqlc.arg(starts_at) AND state = sqlc.arg(state) AND muted_from = sqlc.arg(muted_from);

-- DropMark deletes a mark that has no time in it.
-- name: DropMark :batchexec
DELETE FROM silenced_alerts WHERE org_id = sqlc.arg(org_id) AND rule_id = sqlc.arg(rule_id) AND labels_hash = sqlc.arg(labels_hash)
  AND (silence_id = sqlc.arg(silence_id)) IS TRUE AND starts_at = sqlc.arg(starts_at) AND state = sqlc.arg(state) AND muted_from = sqlc.arg(muted_from);

-- OpenNewMarks writes marks that begin at froms, but never before the end of the last one of the same alert and silence: under a leader whose clock is
-- behind the last one's a run can take the place, and the start, of the one before. IS TRUE keeps the planner to the primary key: for a table that it
-- has no statistics of it would take the index by silence, and read all marks of a broad one for each new one.
-- name: OpenNewMarks :exec
INSERT INTO silenced_alerts (org_id, rule_id, labels_hash, starts_at, state, silence_id, muted_from)
SELECT sqlc.arg(org_id)::uuid, u.r, u.h, u.s, u.st, u.i, greatest(u.f, (SELECT max(m.muted_to) FROM silenced_alerts m WHERE m.org_id = sqlc.arg(org_id)
  AND m.rule_id = u.r AND m.labels_hash = u.h AND (m.silence_id = u.i) IS TRUE))
FROM ROWS FROM (unnest(sqlc.arg(rule_ids)::uuid[]), unnest(sqlc.arg(labels_hashes)::bytea[]), unnest(sqlc.arg(starts)::timestamptz[]),
  unnest(sqlc.arg(states)::text[]), unnest(sqlc.arg(silence_ids)::uuid[]), unnest(sqlc.arg(froms)::timestamptz[])) AS u(r, h, s, st, i, f)
ON CONFLICT DO NOTHING;

-- PruneMarks deletes at most n marks that ended before the organisation's alert history begins.
-- name: PruneMarks :execrows
DELETE FROM silenced_alerts d WHERE d.org_id = sqlc.arg(org_id) AND (d.rule_id, d.labels_hash, d.silence_id, d.starts_at, d.state, d.muted_from) IN (
  SELECT m.rule_id, m.labels_hash, m.silence_id, m.starts_at, m.state, m.muted_from FROM silences s
  JOIN silenced_alerts m ON m.org_id = s.org_id AND m.silence_id = s.id AND m.muted_from < pulsus_floor('alert_history') AND m.muted_to < pulsus_floor('alert_history')
  WHERE s.org_id = sqlc.arg(org_id) LIMIT sqlc.arg(n)::int);

-- PruneSilences deletes, with their windows, at most n silences whose last window ended before that and that no mark names. One that waits for
-- the leader's wake stays.
-- name: PruneSilences :execrows
DELETE FROM silences d WHERE d.org_id = sqlc.arg(org_id) AND d.last_end < pulsus_floor('alert_history') AND NOT d.wake_pending AND d.id IN (
  SELECT s.id FROM silences s WHERE s.org_id = sqlc.arg(org_id) AND s.last_end < pulsus_floor('alert_history') AND NOT s.wake_pending
    AND NOT EXISTS (SELECT 1 FROM silenced_alerts m WHERE m.org_id = s.org_id AND m.silence_id = s.id)
  ORDER BY s.last_end LIMIT sqlc.arg(n)::int);
