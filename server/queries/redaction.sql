-- The tenant redaction policy (#604, T18-024). Every statement runs in an organisation-bound
-- transaction (RLS) and names org_id explicitly (T11-002).

-- RedactionPolicyIfChanged is the render path's one read: the version, and the document only
-- when the version is not the caller's (empty text otherwise; a jsonb document never is).
-- name: RedactionPolicyIfChanged :one
SELECT version, CASE WHEN version = sqlc.arg(known)::bigint THEN ''::text ELSE doc::text END AS doc
FROM redaction_policies WHERE org_id = sqlc.arg(org_id);

-- name: RedactionPolicy :one
SELECT version, schema_version, doc::text AS doc, updated_at, updated_by_kind, updated_by
FROM redaction_policies WHERE org_id = $1;

-- name: RedactionPolicyForUpdate :one
SELECT version, schema_version, doc::text AS doc, updated_at, updated_by_kind, updated_by
FROM redaction_policies WHERE org_id = $1 FOR UPDATE;

-- name: InsertRedactionPolicy :execrows
INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind, updated_by)
VALUES (sqlc.arg(org_id), sqlc.arg(version), sqlc.arg(schema_version), sqlc.arg(doc)::jsonb, sqlc.arg(updated_at),
  sqlc.arg(updated_by_kind), sqlc.narg(updated_by))
ON CONFLICT (org_id) DO NOTHING;

-- name: UpdateRedactionPolicy :execrows
UPDATE redaction_policies SET version = version + 1, schema_version = sqlc.arg(schema_version), doc = sqlc.arg(doc)::jsonb,
  updated_at = sqlc.arg(updated_at), updated_by_kind = sqlc.arg(updated_by_kind), updated_by = sqlc.narg(updated_by)
WHERE org_id = sqlc.arg(org_id) AND version = sqlc.arg(prev);
