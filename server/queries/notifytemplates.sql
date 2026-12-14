-- The template library (#628, T16 §4.11). Every statement runs in an organisation-bound
-- transaction (RLS) and names org_id explicitly.

-- LockTemplateLibrary serialises the organisation's library writes with every contact point
-- save that checks its overrides against the library: a transaction-scoped advisory lock on
-- 'pulsus.tpllib:' ‖ org, exclusive for a library write.
-- name: LockTemplateLibrary :exec
SELECT pg_advisory_xact_lock(hashtextextended('pulsus.tpllib:' || sqlc.arg(org_id)::uuid::text, 0));

-- ShareTemplateLibrary is the same lock, shared: a contact point save's.
-- name: ShareTemplateLibrary :exec
SELECT pg_advisory_xact_lock_shared(hashtextextended('pulsus.tpllib:' || sqlc.arg(org_id)::uuid::text, 0));

-- name: NotificationTemplateBodies :many
SELECT name, id, version, body, created_at, updated_at FROM notification_templates WHERE org_id = $1 ORDER BY name;

-- ContactPointForRender is the render's one read (#628 §4.1): the live contact point (the
-- columns of ContactPointByID) and, when it has overrides, every library entry, in one snapshot.
-- One row with NULL entry columns when there are none.
-- name: ContactPointForRender :many
SELECT cp.id, cp.uid, cp.name, cp.integrations::text AS integrations, cp.delivery::text AS delivery, cp.is_default, cp.is_fallback,
  cp.version, cp.managed_by, cp.created_at, cp.updated_at, cp.deleted_at, COALESCE(cp.templates::text, '')::text AS templates,
  t.name AS template_name, t.id AS template_id, t.version AS template_version, t.body AS template_body
FROM contact_points cp
LEFT JOIN notification_templates t ON t.org_id = cp.org_id AND cp.templates IS NOT NULL
WHERE cp.org_id = $1 AND cp.id = $2 AND cp.deleted_at IS NULL
ORDER BY t.name;

-- name: NotificationTemplateByName :one
SELECT name, id, version, body, created_at, updated_at FROM notification_templates WHERE org_id = $1 AND name = $2;

-- name: InsertNotificationTemplate :execrows
INSERT INTO notification_templates (org_id, name, id, body, version) VALUES ($1, $2, $3, $4, 1)
ON CONFLICT (org_id, name) DO NOTHING;

-- name: UpdateNotificationTemplate :execrows
UPDATE notification_templates SET body = sqlc.arg(body), version = version + 1, updated_at = now()
WHERE org_id = sqlc.arg(org_id) AND name = sqlc.arg(name) AND id = sqlc.arg(id) AND version = sqlc.arg(version);

-- name: DeleteNotificationTemplate :execrows
DELETE FROM notification_templates WHERE org_id = $1 AND name = $2 AND id = $3 AND version = $4;

-- name: ContactPointOverrides :many
SELECT uid, templates::text AS templates FROM contact_points
WHERE org_id = $1 AND deleted_at IS NULL AND templates IS NOT NULL ORDER BY uid;
