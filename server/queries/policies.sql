-- Notification policies (#575, T11 §4.6, ADR-0077). Every statement runs in an organisation-bound
-- transaction (RLS) and names org_id explicitly (T11-002).

-- LockRouting takes the organisation's routing lock for the transaction: a policy save and the
-- in-use trigger of a contact point delete serialise on it.
-- name: LockRouting :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.routing:' || sqlc.arg(org_id)::uuid::text, 0));

-- name: PolicyHead :one
SELECT version, tree::text AS tree, created_at, created_by_kind, created_by FROM notification_policies
WHERE org_id = $1 ORDER BY version DESC LIMIT 1;

-- name: PolicyVersion :one
SELECT version, tree::text AS tree, created_at, created_by_kind, created_by FROM notification_policies
WHERE org_id = $1 AND version = $2;

-- InsertPolicy writes a version; an existing version inserts nothing and returns no row.
-- name: InsertPolicy :one
INSERT INTO notification_policies (org_id, version, tree, created_at, created_by_kind, created_by)
VALUES (sqlc.arg(org_id), sqlc.arg(version), sqlc.arg(tree)::text::jsonb, sqlc.arg(created_at), sqlc.arg(created_by_kind),
  sqlc.narg(created_by))
ON CONFLICT DO NOTHING RETURNING 1::int AS inserted;

-- name: PrunePolicies :execrows
DELETE FROM notification_policies WHERE org_id = $1 AND version < sqlc.arg(below)::bigint;

-- RoutedPolicyVersion is the version the dispatcher routes by (0 before its first switch).
-- name: RoutedPolicyVersion :one
SELECT coalesce((SELECT s.policy_version FROM dispatch_state s WHERE s.org_id = $1), 0)::bigint AS version;

-- LiveContactPoints: sends is whether an integration is not disabled.
-- name: LiveContactPoints :many
SELECT uid, name, is_default, EXISTS (SELECT 1 FROM jsonb_array_elements(integrations) e
  WHERE NOT coalesce((e->>'disabled')::boolean, false))::boolean AS sends
FROM contact_points WHERE org_id = $1 AND deleted_at IS NULL ORDER BY uid;

-- PolicyUse is the state of the organisation's policy versions (#771): the one in use, the newest, the
-- target of a switch that has begun (0 none), whether a dispatcher has begun at all, whether one
-- works now, and whether anything goes by the version in use.
-- name: PolicyUse :one
SELECT coalesce(s.policy_version, 0)::bigint AS routed, (s.org_id IS NOT NULL)::boolean AS begun, coalesce(s.cut_target, 0)::bigint AS cut,
  coalesce((SELECT max(p.version) FROM notification_policies p WHERE p.org_id = o.id), 0)::bigint AS head,
  public.pulsus_dispatching(o.id)::boolean AS dispatching, public.pulsus_policy_waits(o.id)::boolean AS waits
FROM (SELECT sqlc.arg(org_id)::uuid AS id) o LEFT JOIN dispatch_state s ON s.org_id = o.id;

-- PolicyRefsInUse lists what names the contact point uid: the versions in [the one in use,
-- the newest] whose tree names it, and the groups whose receiver reference is it (an owner group's,
-- '@owner:' || uid, included, #703).
-- name: PolicyRefsInUse :one
SELECT coalesce((SELECT array_agg(p.version ORDER BY p.version) FROM notification_policies p WHERE p.org_id = sqlc.arg(org_id)
    AND p.version >= coalesce((SELECT s.policy_version FROM dispatch_state s WHERE s.org_id = sqlc.arg(org_id)), 0)
    AND jsonb_path_exists(p.tree, 'strict $.**.receiver ? (@ == $u)', jsonb_build_object('u', sqlc.arg(uid)::text))),
    '{}')::bigint[] AS versions,
  (SELECT count(*) FROM notify_groups g WHERE g.org_id = sqlc.arg(org_id)
     AND g.receiver_ref IN (sqlc.arg(uid)::text, '@owner:' || sqlc.arg(uid)::text))::bigint AS groups;

-- DispatchIdle is whether no dispatcher works for the organisation, now and until COMMIT: it locks the
-- leader's lease row, so none of its writes runs meanwhile. false too when the lock does not come in 500 ms.
-- name: DispatchIdle :one
SELECT public.pulsus_dispatch_idle(sqlc.arg(org_id)::uuid)::boolean AS idle;

-- TakeOverPolicy is the dispatcher's switch when there is nothing to place (#771): the newest version
-- is in use from now on. No row when something still goes by the one in use, or a switch has begun.
-- name: TakeOverPolicy :execrows
UPDATE dispatch_state s SET policy_version = h.head, switched_at = clock_timestamp()
FROM (SELECT max(p.version) AS head FROM notification_policies p WHERE p.org_id = sqlc.arg(org_id)::uuid) h
WHERE s.org_id = sqlc.arg(org_id)::uuid AND s.policy_version < h.head AND s.cut_target IS NULL AND NOT public.pulsus_policy_waits(s.org_id);

-- RuleIDAnyByUID is the rule's id, deleted or not (the simulator's legacy group key).
-- name: RuleIDAnyByUID :one
SELECT id FROM alert_rules WHERE org_id = $1 AND uid = $2;
