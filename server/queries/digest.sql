-- Notification rate limits and digests (#633, T16-015, T11 §4.6). The activation row and the
-- backlog are deployment-wide; every other statement runs in an organisation-bound transaction
-- (RLS) and names org_id explicitly (T11-002).

-- LimitsActive reads the activation FOR SHARE, held to COMMIT: a non-capable heartbeat's
-- deactivating UPDATE waits for every transaction that decided to enforce (§4.1).
-- name: LimitsActive :one
SELECT (state = 'active')::bool AS active FROM delivery_activation FOR SHARE;

-- CapActive reads a capability's activation FOR SHARE, held to COMMIT (#602): a heartbeat without
-- the capability waits for every save that read it active.
-- name: CapActive :one
SELECT (state = 'active')::bool AS active FROM capability_activation WHERE cap = $1 FOR SHARE;

-- ActivateCap is Activate for one capability's row (#602): active once no live member lacks the
-- capability and the last member without it was seen more than ttl + lease ago.
-- name: ActivateCap :execrows
UPDATE capability_activation a SET state = 'active', since = public.pulsus_activation_now()
WHERE a.cap = sqlc.arg(cap) AND a.state <> 'active'
  AND (a.last_noncapable_at IS NULL OR a.last_noncapable_at <
       public.pulsus_activation_now() - (sqlc.arg(ttl_ms)::bigint + sqlc.arg(lease_ms)::bigint) * interval '1 millisecond')
  AND NOT EXISTS (SELECT 1 FROM members m
    WHERE m.heartbeat > public.pulsus_activation_now() - sqlc.arg(ttl_ms)::bigint * interval '1 millisecond'
      AND NOT m.capabilities @> ARRAY[sqlc.arg(cap)::text]);

-- CapState is a capability's activation state, read without a lock.
-- name: CapState :one
SELECT state FROM capability_activation WHERE cap = $1;

-- name: ActivationState :one
SELECT a.state, a.since,
  (SELECT count(*) FROM members m WHERE m.heartbeat > now() - sqlc.arg(liveness_ms)::bigint * interval '1 millisecond'
     AND NOT m.capabilities @> '{rate_limits_v1}')::bigint AS non_capable,
  b.open_digests::bigint AS open_digests, b.pending_digest_jobs::bigint AS pending_digest_jobs
FROM delivery_activation a, public.pulsus_digest_backlog() b;

-- Activate turns pending or deactivated into active once eligible (never deactivates). The row's
-- own last_noncapable_at is re-checked on the row this UPDATE locks, so a concurrent non-capable
-- heartbeat is never overtaken.
-- name: Activate :execrows
UPDATE delivery_activation a SET state = 'active', since = public.pulsus_activation_now()
WHERE a.state <> 'active'
  AND (a.last_noncapable_at IS NULL OR a.last_noncapable_at <
       public.pulsus_activation_now() - (sqlc.arg(ttl_ms)::bigint + sqlc.arg(lease_ms)::bigint) * interval '1 millisecond')
  AND public.pulsus_limits_active(sqlc.arg(ttl_ms)::bigint, sqlc.arg(lease_ms)::bigint);

-- EnsureRateBuckets inserts the missing logs (empty) of the sorted keys.
-- name: EnsureRateBuckets :exec
INSERT INTO notify_rate_buckets (org_id, bucket, sent_at, updated_at, fencing)
SELECT sqlc.arg(org_id)::uuid, k, '{}'::timestamptz[], now(), 0 FROM unnest(sqlc.arg(keys)::text[]) AS k
ORDER BY k
ON CONFLICT (org_id, bucket) DO NOTHING;

-- LockRateBuckets locks the logs of the keys in key order.
-- name: LockRateBuckets :many
SELECT bucket, sent_at FROM notify_rate_buckets
WHERE org_id = sqlc.arg(org_id) AND bucket = ANY(sqlc.arg(keys)::text[])
ORDER BY bucket FOR UPDATE;

-- name: PutRateBucket :exec
UPDATE notify_rate_buckets SET sent_at = sqlc.arg(sent_at)::timestamptz[], updated_at = sqlc.arg(now), fencing = sqlc.arg(fencing)
WHERE org_id = sqlc.arg(org_id) AND bucket = sqlc.arg(bucket);

-- name: ClockNow :one
SELECT clock_timestamp()::timestamptz AS now;

-- IntegrationHost is the integration's host while its row is of the contact point's version.
-- name: IntegrationHost :one
SELECT h.host FROM notify_integration_hosts h
JOIN contact_points c ON c.org_id = h.org_id AND c.id = h.contact_point_id
WHERE h.org_id = sqlc.arg(org_id) AND h.contact_point_id = sqlc.arg(contact_point_id) AND h.integration_uid = sqlc.arg(integration_uid)
  AND h.cp_version = c.version;

-- PutIntegrationHost upserts the host; an older version never replaces a newer one.
-- name: PutIntegrationHost :exec
INSERT INTO notify_integration_hosts (org_id, contact_point_id, integration_uid, host, cp_version, updated_at)
VALUES (sqlc.arg(org_id), sqlc.arg(contact_point_id), sqlc.arg(integration_uid), sqlc.arg(host), sqlc.arg(cp_version), now())
ON CONFLICT (org_id, contact_point_id, integration_uid) DO UPDATE
SET host = EXCLUDED.host, cp_version = EXCLUDED.cp_version, updated_at = now()
WHERE notify_integration_hosts.cp_version <= EXCLUDED.cp_version;

-- RestampIntegrationHosts moves the rows of the integrations whose destination a save kept from
-- the version it replaced to the new one.
-- name: RestampIntegrationHosts :exec
UPDATE notify_integration_hosts SET cp_version = sqlc.arg(cp_version), updated_at = now()
WHERE org_id = sqlc.arg(org_id) AND contact_point_id = sqlc.arg(contact_point_id)
  AND integration_uid = ANY(sqlc.arg(uids)::text[]) AND cp_version = sqlc.arg(old_version);

-- name: DeleteIntegrationHosts :exec
DELETE FROM notify_integration_hosts WHERE org_id = sqlc.arg(org_id) AND contact_point_id = sqlc.arg(contact_point_id)
  AND NOT (integration_uid = ANY(sqlc.arg(keep)::text[]));

-- PendingDigests are the rate_limit digests of the integration, or with the host when it is not
-- '': open, or sending while their job is pending with no body yet. The integration's own rows
-- are locked. Those of alerts after a mute (after_mute, ADR-0098) only count for another such message: a new alert doesn't wait for them.
-- name: PendingDigests :many
SELECT d.id, d.job_id, d.contact_point_id, d.integration_uid, d.integration_idx, d.integration_kind, d.cause, d.state,
  coalesce(d.host, '')::text AS host, d.opened_at, d.due_at, d.members, d.sealed
FROM notify_digests d LEFT JOIN delivery_jobs j ON j.org_id = d.org_id AND j.id = d.job_id
WHERE d.org_id = sqlc.arg(org_id) AND (d.cause = 'rate_limit' OR sqlc.arg(after_mute)::boolean AND d.cause = 'after_mute')
  AND ((d.contact_point_id = sqlc.arg(contact_point_id) AND d.integration_uid = sqlc.arg(integration_uid))
       OR (sqlc.arg(host)::text <> '' AND d.host = sqlc.arg(host)::text))
  AND (d.state = 'open' OR (j.id IS NOT NULL AND j.done_at IS NULL AND j.body IS NULL))
ORDER BY d.due_at, d.opened_at, d.id
FOR UPDATE OF d;

-- name: OpenDigest :one
SELECT id, job_id, contact_point_id, integration_uid, integration_idx, integration_kind, cause, state, coalesce(host, '')::text AS host,
  opened_at, due_at, members, sealed
FROM notify_digests WHERE org_id = sqlc.arg(org_id) AND contact_point_id = sqlc.arg(contact_point_id)
  AND integration_uid = sqlc.arg(integration_uid) AND cause = sqlc.arg(cause) AND NOT sealed
FOR UPDATE;

-- SealedDigestsDue is the latest due time of the integration's sealed digests of cause.
-- name: SealedDigestsDue :one
SELECT max(due_at)::timestamptz AS due FROM notify_digests WHERE org_id = sqlc.arg(org_id) AND contact_point_id = sqlc.arg(contact_point_id)
  AND integration_uid = sqlc.arg(integration_uid) AND cause = sqlc.arg(cause) AND sealed;

-- name: CreateDigest :execrows
INSERT INTO notify_digests (org_id, id, job_id, contact_point_id, integration_uid, integration_idx, integration_kind, host, cause, state,
  opened_at, due_at, members, sealed, fencing)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(job_id), sqlc.arg(contact_point_id), sqlc.arg(integration_uid), sqlc.arg(integration_idx),
  sqlc.arg(integration_kind), sqlc.narg(host), sqlc.arg(cause), 'open', sqlc.arg(opened_at), sqlc.arg(due_at), 0, sqlc.arg(sealed), sqlc.arg(fencing))
ON CONFLICT (org_id, id) DO NOTHING;

-- AddDigestMember appends a member (seq members + 1) unless its key is already a member of any
-- digest; no row means it was. An owner member (#703) names its lineage.
-- name: AddDigestMember :one
INSERT INTO notify_digest_members (org_id, digest_id, seq, idem_key, payload, coalesced_at, lineage_id)
SELECT d.org_id, d.id, d.members + 1, sqlc.arg(idem_key), sqlc.arg(payload)::jsonb, sqlc.arg(at), sqlc.narg(lineage_id)::uuid
FROM notify_digests d WHERE d.org_id = sqlc.arg(org_id) AND d.id = sqlc.arg(digest_id) AND d.members < 100
ON CONFLICT (org_id, idem_key) DO NOTHING
RETURNING seq;

-- name: BumpDigestMembers :exec
UPDATE notify_digests SET members = sqlc.arg(members), sealed = sealed OR sqlc.arg(members)::bigint >= 100
WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- GroupWaits is what waits of a group's messages at an integration (ADR-0098): ordinary, whether one does that isn't after a mute, in the lane, in a digest that is open
-- or in a digest's message; in_lane, whether one of the lane is after a mute or waits for a send token (last_error token), so that the next one follows it there. A schedule digest
-- isn't meant: it has a time of its own.
-- name: GroupWaits :one
SELECT (EXISTS (SELECT 1 FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.order_key = sqlc.arg(order_key)::bytea AND j.done_at IS NULL AND NOT j.after_mute)
    OR EXISTS (SELECT 1 FROM notify_digests d JOIN notify_digest_members m ON m.org_id = d.org_id AND m.digest_id = d.id
      WHERE d.org_id = sqlc.arg(org_id) AND d.contact_point_id = sqlc.arg(contact_point_id) AND d.integration_uid = sqlc.arg(integration_uid) AND d.cause = 'rate_limit'
        AND d.state = 'open' AND m.payload->>'groupKey' = sqlc.arg(group_key)::text)
    OR EXISTS (SELECT 1 FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.contact_point_id = sqlc.arg(contact_point_id) AND j.integration_uid = sqlc.arg(integration_uid)
        AND j.done_at IS NULL AND NOT j.after_mute AND (j.digest_due_at IS NOT NULL OR j.gate_due_at IS NOT NULL) AND j.digest_lifetime IS NOT NULL
        AND j.payload#>>'{digest,cause}' = 'rate_limit'
        AND j.payload#>'{digest,members}' @> jsonb_build_array(jsonb_build_object('groupKey', sqlc.arg(group_key)::text))))::boolean AS ordinary,
  EXISTS (SELECT 1 FROM delivery_jobs j WHERE j.org_id = sqlc.arg(org_id) AND j.order_key = sqlc.arg(order_key)::bytea AND j.done_at IS NULL
    AND (j.after_mute OR j.last_error = sqlc.arg(token)::text))::boolean AS in_lane;

-- TakeAfterMute takes the group's members out of the integration's open after_mute digests, in their order: an ordinary notification of the group follows, and joins a digest
-- of rate_limit behind them (ADR-0098). The digests are locked first, as a flush does.
-- name: LockAfterMuteDigests :many
SELECT id FROM notify_digests WHERE org_id = sqlc.arg(org_id) AND contact_point_id = sqlc.arg(contact_point_id) AND integration_uid = sqlc.arg(integration_uid)
  AND cause = 'after_mute' AND state = 'open' ORDER BY opened_at, id FOR UPDATE;

-- name: TakeAfterMute :many
WITH m AS (DELETE FROM notify_digest_members x WHERE x.org_id = sqlc.arg(org_id) AND x.digest_id = ANY(sqlc.arg(digests)::uuid[])
    AND x.payload->>'groupKey' = sqlc.arg(group_key)::text RETURNING x.digest_id, x.seq, x.idem_key, x.payload, x.coalesced_at, x.lineage_id)
SELECT m.seq, m.idem_key, m.payload::text AS payload, m.coalesced_at, m.lineage_id
FROM m JOIN notify_digests d ON d.org_id = sqlc.arg(org_id) AND d.id = m.digest_id ORDER BY d.opened_at, d.id, m.seq;

-- DropEmptyDigests deletes those of the digests that have no member left.
-- name: DropEmptyDigests :exec
DELETE FROM notify_digests d WHERE d.org_id = sqlc.arg(org_id) AND d.id = ANY(sqlc.arg(digests)::uuid[])
  AND NOT EXISTS (SELECT 1 FROM notify_digest_members m WHERE m.org_id = d.org_id AND m.digest_id = d.id);

-- DueDigests are the open digests to flush: due by now, or every open one while the limits are
-- not active, or one whose limits are gone (a deleted contact point; a rate_limit or after_mute digest with no
-- rateLimit and no host limit of its host; a schedule digest whose integration has no digest
-- mode); by due time, opening time and id, those of alerts after a mute last: a limit may let only one go.
-- name: DueDigests :many
SELECT d.id FROM notify_digests d
LEFT JOIN contact_points c ON c.org_id = d.org_id AND c.id = d.contact_point_id AND c.deleted_at IS NULL
WHERE d.org_id = sqlc.arg(org_id) AND d.state = 'open'
  AND (d.due_at <= sqlc.arg(now) OR sqlc.arg(inactive)::bool OR c.id IS NULL
    OR (d.cause IN ('rate_limit', 'after_mute') AND c.delivery->'rateLimit' IS NULL AND NOT (coalesce(d.host, '') = ANY(sqlc.arg(hosts)::text[])))
    OR (d.cause = 'schedule' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.integrations) i
        WHERE i->>'uid' = d.integration_uid AND jsonb_typeof(i->'settings'->'digest') = 'object')))
ORDER BY d.cause = 'after_mute', d.due_at, d.opened_at, d.id
LIMIT sqlc.arg(n)::int;

-- name: LockDigest :one
SELECT id, job_id, contact_point_id, integration_uid, integration_idx, integration_kind, cause, state, coalesce(host, '')::text AS host,
  opened_at, due_at, members, sealed
FROM notify_digests WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) FOR UPDATE;

-- name: DigestMembers :many
SELECT seq, idem_key, payload::text AS payload, coalesced_at, lineage_id FROM notify_digest_members
WHERE org_id = sqlc.arg(org_id) AND digest_id = sqlc.arg(digest_id) ORDER BY seq;

-- LockDigestByJob locks the job's sending digest (#703: a digest's freeze, first).
-- name: LockDigestByJob :one
SELECT id FROM notify_digests WHERE org_id = sqlc.arg(org_id) AND job_id = sqlc.arg(job_id) FOR UPDATE;

-- DigestMemberLineages are the digest's owner members (#703) with their lineages and whether each
-- is superseded (a missing lineage reads as live); no lineage is locked.
-- name: DigestMemberLineages :many
SELECT m.idem_key, m.lineage_id, (l.superseded_at IS NOT NULL)::boolean AS superseded
FROM notify_digest_members m LEFT JOIN nflog_lineages l ON l.org_id = m.org_id AND l.id = m.lineage_id
WHERE m.org_id = sqlc.arg(org_id) AND m.digest_id = sqlc.arg(digest_id) AND m.lineage_id IS NOT NULL
ORDER BY m.seq;

-- name: MoveDigest :exec
UPDATE notify_digests SET due_at = sqlc.arg(due_at), fencing = sqlc.arg(fencing) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- name: MarkDigestSending :exec
UPDATE notify_digests SET state = 'sending', sealed = true, fencing = sqlc.arg(fencing) WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- name: DeleteDigest :exec
DELETE FROM notify_digests WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- name: DeleteDigestByJob :exec
DELETE FROM notify_digests WHERE org_id = sqlc.arg(org_id) AND job_id = sqlc.arg(job_id) AND state = 'sending';

-- PruneRateBuckets deletes the logs not written for 24 hours.
-- name: PruneRateBuckets :execrows
DELETE FROM notify_rate_buckets WHERE org_id = sqlc.arg(org_id) AND updated_at < sqlc.arg(before);

-- PruneSendingDigests deletes the sending digests whose job is done, gone or has a body: no
-- longer pending (never an open digest).
-- name: PruneSendingDigests :execrows
DELETE FROM notify_digests d WHERE d.org_id = sqlc.arg(org_id) AND d.state = 'sending'
  AND NOT EXISTS (SELECT 1 FROM delivery_jobs j WHERE j.org_id = d.org_id AND j.id = d.job_id AND j.done_at IS NULL AND j.body IS NULL);

-- name: LimitsState :one
SELECT state FROM delivery_activation;

-- name: ActivationNow :one
SELECT state FROM delivery_activation;

-- ToldNewer are the alerts of a digest job's members, by index of both, that a newer message of the member's group makes old,
-- delivered or waiting (#806, ADR-0098): one that fires, as each message lists what fires, and an ended one that it names. In a digest after a mute one that fires is old only if the newest of
-- them doesn't have it, neither as firing in the same state nor as muted (carried): else nobody might hear of it. Newer is by the
-- database's clock: queued, or as a digest's member collected, after the member was collected.
-- name: ToldNewer :many
WITH m AS MATERIALIZED (SELECT i, v->>'groupKey' AS grp, v->'alerts' AS alerts, coalesce((v->>'collectedAt')::timestamptz, '-infinity') AS at,
    coalesce(j.payload#>>'{digest,cause}' = 'after_mute', false) AS muted
  FROM delivery_jobs j, jsonb_array_elements(j.payload#>'{digest,members}') WITH ORDINALITY AS e(v, i) WHERE j.org_id = sqlc.arg(org_id) AND j.id = sqlc.arg(id)),
x AS MATERIALIZED (SELECT v->>'groupKey' AS grp, v->'alerts' AS alerts, coalesce(v->'carried', '[]') AS carried, coalesce((v->>'collectedAt')::timestamptz, j.created_at) AS at
  FROM delivery_jobs d JOIN delivery_jobs j ON j.org_id = d.org_id AND j.contact_point_id = d.contact_point_id AND j.integration_uid = d.integration_uid
    AND j.id <> d.id AND j.kind = 'notification' AND j.status IN ('pending', 'delivered') AND j.created_at > (SELECT min(at) FROM m)
  CROSS JOIN LATERAL jsonb_array_elements(coalesce(j.payload#>'{digest,members}', jsonb_build_array(j.payload))) v
  WHERE d.org_id = sqlc.arg(org_id) AND d.id = sqlc.arg(id)),
n AS (SELECT x.*, rank() OVER (PARTITION BY x.grp ORDER BY x.at DESC) = 1 AS newest FROM x)
SELECT DISTINCT (m.i - 1)::bigint AS member, (a.k - 1)::bigint AS alert
FROM m JOIN n ON n.grp = m.grp AND n.at > m.at CROSS JOIN LATERAL jsonb_array_elements(m.alerts) WITH ORDINALITY AS a(v, k)
WHERE CASE WHEN a.v->>'status' = 'firing' THEN NOT m.muted OR n.newest
    AND NOT n.alerts @> jsonb_build_array(jsonb_build_object('status', 'firing', 'key', a.v->'key', 'labels', jsonb_build_object('pulsus_state', a.v#>'{labels,pulsus_state}')))
    AND NOT n.carried @> jsonb_build_array(jsonb_build_object('key', a.v->'key', 'state', a.v#>'{labels,pulsus_state}'))
  ELSE n.alerts @> jsonb_build_array(jsonb_build_object('key', a.v->'key')) END;
