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
-- are locked.
-- name: PendingDigests :many
SELECT d.id, d.job_id, d.contact_point_id, d.integration_uid, d.integration_idx, d.integration_kind, d.cause, d.state,
  coalesce(d.host, '')::text AS host, d.opened_at, d.due_at, d.members, d.sealed
FROM notify_digests d LEFT JOIN delivery_jobs j ON j.org_id = d.org_id AND j.id = d.job_id
WHERE d.org_id = sqlc.arg(org_id) AND d.cause = 'rate_limit'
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

-- DueDigests are the open digests to flush: due by now, or every open one while the limits are
-- not active, or one whose limits are gone (a deleted contact point; a rate_limit digest with no
-- rateLimit and no host limit of its host; a schedule digest whose integration has no digest
-- mode); by due time, opening time and id.
-- name: DueDigests :many
SELECT d.id FROM notify_digests d
LEFT JOIN contact_points c ON c.org_id = d.org_id AND c.id = d.contact_point_id AND c.deleted_at IS NULL
WHERE d.org_id = sqlc.arg(org_id) AND d.state = 'open'
  AND (d.due_at <= sqlc.arg(now) OR sqlc.arg(inactive)::bool OR c.id IS NULL
    OR (d.cause = 'rate_limit' AND c.delivery->'rateLimit' IS NULL AND NOT (coalesce(d.host, '') = ANY(sqlc.arg(hosts)::text[])))
    OR (d.cause = 'schedule' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.integrations) i
        WHERE i->>'uid' = d.integration_uid AND jsonb_typeof(i->'settings'->'digest') = 'object')))
ORDER BY d.due_at, d.opened_at, d.id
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

-- NextOrderSeq is a digest member's place in its group's order lane (#789), taken when it is collected, under the
-- dispatcher's group lock, as EnqueueDeliveryJobs takes a job's.
-- name: NextOrderSeq :one
SELECT nextval('delivery_order_seq')::bigint AS seq;

-- TakeOpenMembers deletes the group's members of the integration's open digests and returns them (#789), with
-- their digest's due time. A member without orderSeq (collected by an older dispatcher) stays. The digest
-- keeps its members count: it is the last seq given.
-- name: TakeOpenMembers :many
WITH d AS (SELECT g.id, g.due_at FROM notify_digests g WHERE g.org_id = sqlc.arg(org_id) AND g.contact_point_id = sqlc.arg(contact_point_id)
    AND g.integration_uid = sqlc.arg(integration_uid) AND g.state = 'open' ORDER BY g.id FOR UPDATE),
x AS (DELETE FROM notify_digest_members m WHERE m.org_id = sqlc.arg(org_id) AND m.digest_id IN (SELECT d.id FROM d)
    AND m.payload->>'groupKey' = sqlc.arg(group_key)::text AND m.payload->'orderSeq' IS NOT NULL
  RETURNING m.digest_id, m.seq, m.idem_key, m.payload, m.coalesced_at, m.lineage_id)
SELECT x.seq, x.idem_key, x.payload::text AS payload, x.coalesced_at, x.lineage_id, d.due_at FROM x JOIN d ON d.id = x.digest_id
ORDER BY (x.payload->>'orderSeq')::bigint;

-- name: DeleteDigestMembers :exec
DELETE FROM notify_digest_members WHERE org_id = sqlc.arg(org_id) AND digest_id = sqlc.arg(digest_id) AND seq = ANY(sqlc.arg(seqs)::bigint[]);

-- EarlierInLane is, by position (from 1), the lanes with an unfinished job before the place seqs[i] that no
-- delivered job follows (#789): one that a delivered job follows is skipped. (Not as EXISTS: see PreviousInLane.)
-- name: EarlierInLane :many
SELECT u.ord::bigint AS ord
FROM ROWS FROM (unnest(sqlc.arg(lanes)::bytea[]), unnest(sqlc.arg(seqs)::bigint[])) WITH ORDINALITY AS u(lane, seq, ord)
WHERE (SELECT true FROM delivery_jobs p WHERE p.org_id = sqlc.arg(org_id) AND p.order_key = u.lane AND p.order_seq < u.seq AND p.done_at IS NULL
    AND (SELECT true FROM delivery_jobs n WHERE n.org_id = p.org_id AND n.order_key = p.order_key AND n.order_seq > p.order_seq
      AND n.status = 'delivered' LIMIT 1) IS NULL
  LIMIT 1) IS NOT NULL;
