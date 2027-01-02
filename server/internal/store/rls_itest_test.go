//go:build itest

package store

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func testSeed() (core.BootstrapSeed, error) {
	return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
		Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
}

// migrated returns a new database at the latest schema, seeded.
func migrated(t *testing.T, c storetest.Cluster) *storetest.TestDB {
	t.Helper()
	db := storetest.NewDB(t, c)
	if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{Seed: testSeed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return db
}

// rlsFixture says how to insert one row of a tenant table for an org, and which column holds the org.
type rlsFixture struct {
	orgColumn string
	insert    string // $1 = org id, $2 = a fresh row id, $3 = a label
}

// fixtures has one entry per tenant table. A new tenant table without an entry fails I1.
var fixtures = map[string]rlsFixture{
	"orgs":                 {"id", "INSERT INTO orgs (id, slug, name) VALUES ($1, $3, $3 || ' ' || $2::text)"},
	"tenant_bindings":      {"org_id", "INSERT INTO tenant_bindings (org_id, id, slug, datasource_url) VALUES ($1, $2, $3, 'http://localhost:9')"},
	"folders":              {"org_id", "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, $2, $3, $3, '/')"},
	"boards":               {"org_id", "INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag) SELECT $1, $2, $3, f.id, $3, 1, 1 FROM folders f WHERE f.org_id = $1"},
	"board_versions":       {"org_id", "INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source) SELECT $1, b.id, 1, '{}', 1, sha256($3::text::bytea), 'local', 'ui' FROM boards b WHERE b.org_id = $1 AND $2::uuid IS NOT NULL"},
	"board_imports":        {"org_id", "INSERT INTO board_imports (org_id, board_id, version, source_key, source_hash, source_name, converter, report) SELECT $1, v.board_id, v.version, $3, sha256($3::text::bytea), $3, 1, '{}' FROM board_versions v WHERE v.org_id = $1 AND $2::uuid IS NOT NULL"},
	"board_events":         {"org_id", "INSERT INTO board_events (org_id, board_id, id, kind, version, uid, author_kind, private, live) SELECT $1, b.id, $2, 'move', 1, $3, 'local', false, true FROM boards b WHERE b.org_id = $1"},
	"audit_events":         {"org_id", "INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, hash) VALUES ($1, 13, now(), $2, 'local', 'test ' || $3, sha256($3::text::bytea))"},
	"stars":                {"org_id", "INSERT INTO stars (org_id, user_id, kind, object_id) SELECT $1, $2, 'board', $2 WHERE $3::text IS NOT NULL"},
	"recent_views":         {"org_id", "INSERT INTO recent_views (org_id, user_id, kind, id, viewed_at) SELECT $1, $2, 'board', $2, now() WHERE $3::text IS NOT NULL"},
	"audit_chain_heads":    {"org_id", "INSERT INTO audit_chain_heads (org_id, last_at, last_id, last_hash) VALUES ($1, now(), $2, sha256($3::text::bytea))"},
	"audit_chain_cuts":     {"org_id", "INSERT INTO audit_chain_cuts (org_id, at, hash) SELECT $1, now(), sha256($3::text::bytea) WHERE $2::uuid IS NOT NULL"},
	"audit_export_cursors": {"org_id", "INSERT INTO audit_export_cursors (org_id, sink, last_at, last_id, from_at) SELECT $1, 'pulsusdb', now(), $2, now() WHERE $3::text IS NOT NULL"},
	"annotations":          {"org_id", "INSERT INTO annotations (org_id, id, at, kind, text, author_kind) VALUES ($1, $2, now(), 'deploy', $3, 'local')"},
	// The alert rule store (#524 Part A).
	"alert_rules":                  {"org_id", "INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard) SELECT $1, $2, $3, f.id, $2, $3, 'threshold', 1, 1, 0 FROM folders f WHERE f.org_id = $1"},
	"alert_rule_versions":          {"org_id", "INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source) SELECT $1, r.id, 1, '{}', 1, sha256($3::text::bytea), 'local', 'ui' FROM alert_rules r WHERE r.org_id = $1 AND $2::uuid IS NOT NULL"},
	"alert_rule_batch_idempotency": {"org_id", "INSERT INTO alert_rule_batch_idempotency (org_id, idem_key, request_hash) SELECT $1, $3 || '-' || $2::uuid::text, sha256($3::text::bytea)"},
	"alert_rule_idempotency":       {"org_id", "INSERT INTO alert_rule_idempotency (org_id, idem_key, request_hash, rule_id) SELECT $1, $3 || '-' || $2::uuid::text, sha256($3::text::bytea), r.id FROM alert_rules r WHERE r.org_id = $1"},
	"alert_rule_links":             {"org_id", "INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash) SELECT $1, r.id, $3, 'p-1', '{A}', true, 1, sha256($3::text::bytea), sha256($3::text::bytea) FROM alert_rules r WHERE r.org_id = $1 AND $2::uuid IS NOT NULL"},
	// The evaluator's tables (#569).
	"alert_instances":          {"org_id", "INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fencing, eval_state, history_since) SELECT $1, r.id, substring(sha256($3::text::bytea) from 1 for 8), '{}', '{}', 'normal', now(), 1, '{}', now() FROM alert_rules r WHERE r.org_id = $1 AND $2::uuid IS NOT NULL"},
	"alert_transitions":        {"org_id", "INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status) SELECT $1, 13, now(), $2, r.id, 1, '\\x0102030405060708', 'state', 'normal', 'firing', now(), 0, 0, 'SEV2', $2, '{}', 1, 'ok' FROM alert_rules r WHERE r.org_id = $1 AND $3::text IS NOT NULL"},
	"alert_events":             {"org_id", "INSERT INTO alert_events (org_id, rule_id, kind, idem_key, fencing, body) SELECT $1, $2::uuid, 'transition', sha256($3::text::bytea || $2::uuid::text::bytea), 1, '{}'"},
	"rule_eval_stats":          {"org_id", "INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, dur_sum_ms, dur_max_ms) SELECT $1, 30, date_trunc('hour', now()), $2, 1, 0, 0, 0, 0, 0 WHERE $3::text IS NOT NULL"},
	"alert_transition_carries": {"org_id", "INSERT INTO alert_transition_carries (org_id, rclass, at, id, rule_id, rule_version, labels_hash, reason, state, state_since, flags, data_status, severity, labels, tenant_binding_id, fencing) SELECT $1, 13, now(), $2, r.id, 1, '\\x0102030405060708', 'interval', 'firing', now(), 0, 'ok', 'SEV2', '{}', $2, 1 FROM alert_rules r WHERE r.org_id = $1 AND $3::text IS NOT NULL"},
	"alert_replay_coverage":    {"org_id", "INSERT INTO alert_replay_coverage (org_id, since) SELECT $1, now() WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"alert_replay_hours":       {"org_id", "INSERT INTO alert_replay_hours (org_id, hour) SELECT $1, date_trunc('hour', now()) WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"alert_rule_deletions":     {"org_id", "INSERT INTO alert_rule_deletions (org_id, rule_id, deleted_at, restored_at) SELECT $1, r.id, now() - interval '1 hour', now() FROM alert_rules r WHERE r.org_id = $1 AND $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	// The secret store (#571).
	"data_keys": {"org_id", "INSERT INTO data_keys (org_id, id, wrapped_dek, kek_ref) SELECT $1, $2, decode(repeat('00', 60), 'hex'), 'file#0123456789abcdef' WHERE $3::text IS NOT NULL"},
	"secrets":   {"org_id", "INSERT INTO secrets (org_id, id, kind, owner_table, owner_id, field, ciphertext, nonce, dek_id, aad, rotated_at) SELECT $1, $2, 'inline', 'contact_points', $2, 'hook.url', decode(repeat('00', 17), 'hex'), decode(repeat('00', 12), 'hex'), k.id, $3, now() FROM data_keys k WHERE k.org_id = $1"},
	// The delivery engine (#572).
	"contact_points":          {"org_id", "INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at) VALUES ($1, $2, $3, $3, '[]', '{}', 1, now(), now())"},
	"delivery_jobs":           {"org_id", "INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload) SELECT $1, $2, sha256($3::text::bytea), c.id, 'hook', 0, 'notification', now(), 6, 10000, now() + interval '1 day', 1, '{}' FROM contact_points c WHERE c.org_id = $1"},
	"notification_deliveries": {"org_id", "INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt, status, fencing) SELECT $1, 13, now(), $2, sha256($3::text::bytea), 'root', '{root}', 0, 'expired', 1"},
	// The tenant redaction policy (#604).
	"redaction_policies": {"org_id", "INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind) SELECT $1, 1, 1, jsonb_build_object('schemaVersion', 1, 'protectedKeys', jsonb_build_array($3::text)), now(), 'local' WHERE $2::uuid IS NOT NULL"},
	// The dispatcher (#601).
	"notify_route_state":   {"org_id", "INSERT INTO notify_route_state (org_id, revision) SELECT $1, 1 WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"dispatch_state":       {"org_id", "INSERT INTO dispatch_state (org_id, enabled_at) SELECT $1, now() WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"notify_groups":        {"org_id", "INSERT INTO notify_groups (org_id, group_hash, route_id, group_key, rule_id, next_flush_at, created_at, fencing) SELECT $1, sha256($3::text::bytea), 'default', $3, $2, now(), now(), 1"},
	"notify_alerts":        {"org_id", "INSERT INTO notify_alerts (org_id, group_hash, alert_key, starts_at, state, rule_id, labels, event_id, origin) SELECT $1, sha256($3::text::bytea), substring(sha512($3::text::bytea) from 1 for 24), now(), 'firing', $2, '{}', 1, now()"},
	"rule_pause_spans":     {"org_id", "INSERT INTO rule_pause_spans (org_id, rule_id, span_id, paused_at) SELECT $1, r.id, $2, now() FROM alert_rules r WHERE r.org_id = $1 AND $3::text <> ''"},
	"nflog_lineages":       {"org_id", "INSERT INTO nflog_lineages (org_id, id, receiver, group_hash, last_seq) VALUES ($1, $2, $2, sha256($3::text::bytea), 1)"},
	"notification_job_log": {"org_id", "INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind, route_id, reason, alerts, truncated, outcome, attempts, frozen_at) VALUES ($1, 13, now(), $2, $2, 'hook', 'webhook', 'default', $3, 1, 0, 'delivered', 1, now())"},
	"alert_notifications":  {"org_id", "INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state) VALUES ($1, 13, now(), $2, $2, substring(sha256($3::text::bytea) from 1 for 8), now(), 'firing', 'firing')"},
	// Notification policies (#575); inserted last: once an organisation has one, the dispatch guard
	// refuses writes to its dispatcher tables outside the dispatcher.
	"notification_policies": {"org_id", "INSERT INTO notification_policies (org_id, version, tree, created_by_kind) SELECT $1, 1, jsonb_build_object('groupBy', jsonb_build_array($3::text)), 'local' WHERE $2::uuid IS NOT NULL"},
	"nflog":                 {"org_id", "INSERT INTO nflog (org_id, lineage_id, seq, idem_key, route_id, group_key, firing, resolved, firing_set_hash, resolved_set_hash, reason, jobs, window_start, sent_at, fence) SELECT $1, l.id, 1, sha256($3::text::bytea || $2::uuid::text::bytea), 'default', $3, '[]', '[]', '\\x00', '\\x00', 'first', 0, now(), now(), 1 FROM nflog_lineages l WHERE l.org_id = $1"},
	// The pipeline watchdog (#577).
	"pipeline_alerts":               {"org_id", "INSERT INTO pipeline_alerts (org_id, kind, subject, episode, state, since, detail) SELECT $1, 'no_leader', $3, 1, 'firing', now(), '{}' WHERE $2::uuid IS NOT NULL"},
	"pipeline_notify_state":         {"org_id", "INSERT INTO pipeline_notify_state (org_id) SELECT $1 WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"pipeline_lanes":                {"org_id", "INSERT INTO pipeline_lanes (org_id, fallback_uid, fallback_generation, integration_uid) SELECT $1, $3, 1, $2::uuid::text"},
	"pipeline_member_sent":          {"org_id", "INSERT INTO pipeline_member_sent (org_id, fallback_uid, fallback_generation, integration_uid, kind, subject, episode, sent_state, delivered_at) SELECT $1, $3, 1, $2::uuid::text, 'no_leader', 'deployment', 1, 'firing', now()"},
	"pipeline_integration_health":   {"org_id", "INSERT INTO pipeline_integration_health (org_id, contact_point_id, integration_uid) SELECT $1, $2, $3"},
	"pipeline_integration_outcomes": {"org_id", "INSERT INTO pipeline_integration_outcomes (org_id, job_id, contact_point_id, integration_uid, at, outcome) SELECT $1, $2, $2, $3, now(), 'failed'"},
	"notification_hour_counts":      {"org_id", "INSERT INTO notification_hour_counts (org_id, contact_point_id, hour, integration_uid) SELECT $1, $2, now(), $3"},
	// The tickets (#757).
	"notify_tickets": {"org_id", "INSERT INTO notify_tickets (org_id, ticket_key, contact_point_id, integration_uid) SELECT $1, sha256(convert_to($3, 'UTF8')), $2, 'jira'"},
	// The heartbeat (#645).
	"heartbeat_state":      {"org_id", "INSERT INTO heartbeat_state (org_id, fencing) SELECT $1, 1 WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"deployment_heartbeat": {"org_id", "INSERT INTO deployment_heartbeat (org_id, state, reported_at, fencing) SELECT $1, 'unconfigured', now(), 1 WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	// The rate limits and digests (#633).
	"notify_rate_buckets":      {"org_id", "INSERT INTO notify_rate_buckets (org_id, bucket, sent_at, updated_at, fencing) SELECT $1, $3 || $2::uuid::text, '{}', now(), 1"},
	"notify_integration_hosts": {"org_id", "INSERT INTO notify_integration_hosts (org_id, contact_point_id, integration_uid, host, cp_version, updated_at) SELECT $1, $2, $3, 'hooks.example.net', 1, now()"},
	"notify_digests": {"org_id", `INSERT INTO notify_digests (org_id, id, job_id, contact_point_id, integration_uid, integration_idx, integration_kind, cause, opened_at, due_at, fencing)
		SELECT $1, $2, gen_random_uuid(), gen_random_uuid(), $3, 0, 'webhook', 'rate_limit', now(), now(), 1`},
	"notify_digest_members": {"org_id", `INSERT INTO notify_digest_members (org_id, digest_id, seq, idem_key, payload, coalesced_at)
		SELECT $1, d.id, 1, sha256(($3 || $2::uuid::text)::bytea), '{}', now() FROM notify_digests d WHERE d.org_id = $1`},
	// The ack sequence and log (#640).
	"alert_ack_seq": {"org_id", "INSERT INTO alert_ack_seq (org_id, seq) SELECT $1, 1 WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"alert_ack_log": {"org_id", `INSERT INTO alert_ack_log (org_id, seq, at, rule_id, labels_hash, acked, actor_kind, actor_id)
		SELECT $1, 1, now(), $2, '\x0102030405060708', true, 'local', gen_random_uuid() WHERE $3::text IS NOT NULL`},
	// The retention classes (#641): the default class, so the history fixtures stay visible.
	"retention_policies": {"org_id", "INSERT INTO retention_policies (org_id, domain, rclass, changed_at) SELECT $1, 'alert_history', 13, now() WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"retention_progress": {"org_id", "INSERT INTO retention_progress (org_id, domain, tbl, last_worked_at, clean, changed_at) SELECT $1, p.domain, $3, now(), true, p.changed_at FROM retention_policies p WHERE p.org_id = $1 AND $2::uuid IS NOT NULL"},
	// Incident grouping (#678).
	"org_sequences": {"org_id", "INSERT INTO org_sequences (org_id, kind, next) SELECT $1, 'incident', 1 WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"incidents":     {"org_id", "INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at) VALUES ($1, $2, 1, $3, 'SEV2', 'open', now(), now(), now())"},
	"incident_alerts": {"org_id", `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active)
		SELECT $1, i.id, $2, '\x0102030405060708', $3, now(), now(), true FROM incidents i WHERE i.org_id = $1`},
	"incident_grouper_state":   {"org_id", "INSERT INTO incident_grouper_state (org_id, after_id, fencing, updated_at) SELECT $1, 0, 1, now() WHERE $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"incident_grouper_pending": {"org_id", "INSERT INTO incident_grouper_pending (org_id, event_id, at, rule_id, labels_hash, body) SELECT $1, 1, now(), $2, '\\x01', jsonb_build_object('l', $3::text)"},
	// The push subscription state (#662).
	"push_subscription_state": {"org_id", `INSERT INTO push_subscription_state (org_id, contact_point_id, integration_uid, endpoint_ref, endpoint_rotated_at,
		send_seq, job_id, attempt, state, status) SELECT $1, $2, $3, $2, now(), 1, $2, 1, 'ok', 201`},
	// The template library (#628).
	"notification_templates": {"org_id", "INSERT INTO notification_templates (org_id, name, id, body, version) VALUES ($1, $3, $2, 'x', 1)"},
	// Incident routing (#694).
	"incident_routes": {"org_id", `INSERT INTO incident_routes (org_id, incident_id, ref, group_key, created_at, fencing)
		SELECT $1, i.id, $3::text, 'r1|' || $3::text || '|@incident=' || i.id::text, now(), 1 FROM incidents i WHERE i.org_id = $1 AND $2::uuid IS NOT NULL`},
	"incident_route_fallbacks": {"org_id", `INSERT INTO incident_route_fallbacks (org_id, rule_id, labels_hash, starts_at, ref, group_key, created_at)
		SELECT $1, $2::uuid, '\x0102030405060708', now(), $3::text, 'r1|' || $3::text || '|@rule=' || $2::uuid::text, now()`},
	// The stage-1 origin results (#693).
	"incident_origin_results": {"org_id", `INSERT INTO incident_origin_results (org_id, incident_id, unit, explained)
		SELECT $1, i.id, $3::text, '{}' FROM incidents i WHERE i.org_id = $1 AND $2::uuid IS NOT NULL`},
	// Routing part B (#635): rule routes, inhibition sources and a chunked cut's plan.
	"rule_routes": {"org_id", "INSERT INTO rule_routes (org_id, rule_id, route_id, seen_at) VALUES ($1, $2, $3, now())"},
	"inhibit_sources": {"org_id", `INSERT INTO inhibit_sources (org_id, alert_key, starts_at, effective_from, rule_id, state, labels)
		SELECT $1, sha256($2::uuid::text::bytea)::bytea || '\x0000000000000000'::bytea, now(), now(), $2, 'firing', jsonb_build_object('l', $3::text)`},
	"cut_plan": {"org_id", `INSERT INTO cut_plan (org_id, target, alert_key, starts_at, group_hash, op)
		VALUES ($1, 2, sha256($2::uuid::text::bytea)::bytea || '\x0000000000000000'::bytea, now(), sha256($3::text::bytea), 'drop')`},
	// Silences (ADR-0098).
	"silences": {"org_id", `INSERT INTO silences (org_id, id, uid, scope, schedule, reason, last_end, created_at, created_by_kind, updated_at, updated_by_kind)
		SELECT $1, $2, $3, '{}', '{}', 'planned work', now(), now(), 'local', now(), 'local'`},
	"silence_windows": {"org_id", "INSERT INTO silence_windows (org_id, silence_id, starts_at, ends_at) SELECT $1, s.id, now(), now() FROM silences s WHERE s.org_id = $1 AND $2::uuid IS NOT NULL AND $3::text IS NOT NULL"},
	"silenced_alerts": {"org_id", `INSERT INTO silenced_alerts (org_id, rule_id, labels_hash, starts_at, state, silence_id, muted_from)
		SELECT $1, $2, substring(sha256($3::text::bytea) from 1 for 8), now(), 'firing', s.id, now() FROM silences s WHERE s.org_id = $1`},
	// Saved queries (T11-028).
	"saved_queries": {"org_id", `INSERT INTO saved_queries (org_id, id, uid, title, lang, spec, etag, created_by_kind, updated_by_kind)
		VALUES ($1, $2, $3, $3, 'promql', '{}', 1, 'local', 'local')`},
	// The stage-1 run records (#706).
	// Sign-in (#60).
	"users":            {"org_id", "INSERT INTO users (org_id, id, email, display_name, role) VALUES ($1, $2, $3 || '@example.org', $3, 'viewer')"},
	"user_passwords":   {"org_id", "INSERT INTO user_passwords (org_id, user_id, hash) SELECT $1, u.id, $3 FROM users u WHERE u.org_id = $1 AND $2::uuid IS NOT NULL"},
	"sessions":         {"org_id", "INSERT INTO sessions (sid_hash, org_id, user_id, method, auth_time, idle_expires_at, absolute_expires_at) SELECT sha256($2::uuid::text::bytea), $1, u.id, 'password', now(), now() + interval '1 day', now() + interval '1 day' FROM users u WHERE u.org_id = $1 AND $3::text IS NOT NULL"},
	"service_accounts": {"org_id", "INSERT INTO service_accounts (org_id, id, name, name_key, role) SELECT $1, $2, $3 || $2::uuid::text, $2::uuid::text, 'viewer'"},
	"api_tokens":       {"org_id", "INSERT INTO api_tokens (org_id, id, secret_hash, service_account_id, name, role, last4, created_by_kind, expires_at) SELECT $1, $2, sha256($2::uuid::text::bytea), a.id, $3, 'viewer', 'abcd', 'system', now() + interval '1 day' FROM service_accounts a WHERE a.org_id = $1"},
	"known_devices":    {"org_id", "INSERT INTO known_devices (org_id, user_id, device_hash, last_used_at) SELECT $1, u.id, sha256($2::uuid::text::bytea), now() FROM users u WHERE u.org_id = $1 AND $3::text IS NOT NULL"},
	"sign_in_failures": {"org_id", "INSERT INTO sign_in_failures (org_id, key, failures, first_at, next_at) SELECT $1, sha256($2::uuid::text::bytea), 1, now(), now() WHERE $3::text IS NOT NULL"},
	"incident_origin_runs": {"org_id", `INSERT INTO incident_origin_runs (org_id, incident_id, inputs_hash, engine_version, degraded, unit, fencing)
		SELECT $1, i.id, sha256(convert_to($2::uuid::text, 'UTF8')), 's1-v2', true, $3::text, 1 FROM incidents i WHERE i.org_id = $1`},
}

// insertOrder respects foreign keys.
var insertOrder = []string{"orgs", "tenant_bindings", "folders", "boards", "board_versions", "board_imports", "audit_events", "audit_chain_heads", "stars", "recent_views", "annotations", "alert_rules", "alert_rule_versions", "alert_rule_links",
	"alert_rule_idempotency", "alert_rule_batch_idempotency", "alert_instances", "alert_transitions", "alert_transition_carries", "alert_replay_coverage",
	"alert_replay_hours", "alert_rule_deletions", "alert_events", "rule_eval_stats", "data_keys", "secrets", "contact_points", "delivery_jobs",
	"notification_deliveries", "redaction_policies", "notify_route_state", "dispatch_state", "notify_groups", "notify_alerts", "nflog_lineages", "nflog", "rule_pause_spans",
	"rule_routes", "inhibit_sources", "cut_plan",
	"notification_job_log", "alert_notifications",
	"pipeline_alerts", "pipeline_notify_state", "pipeline_lanes", "pipeline_member_sent", "pipeline_integration_health", "pipeline_integration_outcomes", "notification_hour_counts", "notify_tickets",
	"heartbeat_state", "deployment_heartbeat", "notification_policies", "notify_rate_buckets", "notify_integration_hosts", "notify_digests", "notify_digest_members",
	"alert_ack_seq", "alert_ack_log",
	"retention_policies", "retention_progress",
	"org_sequences", "incidents", "incident_alerts", "incident_grouper_state", "incident_grouper_pending", "push_subscription_state",
	"notification_templates",
	"incident_routes", "incident_route_fallbacks", "incident_origin_results", "incident_origin_runs",
	"users", "user_passwords", "sessions", "known_devices", "sign_in_failures", "service_accounts", "api_tokens",
	"silences", "silence_windows", "silenced_alerts"}

// newerTables come after insertOrder: they are of migrations after 53, and the tests that fill a database at an older schema from insertOrder
// don't have them.
var newerTables = []string{"saved_queries", "board_events", "audit_chain_cuts", "audit_export_cursors"}

// authTables have the policy owner_all (#60): the auth_* functions run as the owner before an organisation is bound.
// pulsus_app has no grant at all on those that are true.
var authTables = map[string]bool{"users": false, "user_passwords": true, "sessions": true, "known_devices": false, "sign_in_failures": false, "service_accounts": false, "api_tokens": true}

// tenantTables lists every ordinary or partitioned table in public except the non-tenant ones and
// the partitions (reached only through their parent, T11-026).
func tenantTables(t *testing.T, superURL string) []string {
	t.Helper()
	conn, err := pgx.Connect(itestCtx(t), superURL)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close(context.Background()) }()
	rows, err := conn.Query(itestCtx(t), `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
		AND c.relname NOT IN ('goose_db_version', 'install_state', 'job_leases', 'members', 'delivery_activation', 'capability_activation') ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return names
}

// twoOrgs inserts one row per tenant table for two new orgs, as the superuser.
func twoOrgs(t *testing.T, db *storetest.TestDB) (core.OrgID, core.OrgID) {
	t.Helper()
	a, _ := core.NewOrgID()
	b, _ := core.NewOrgID()
	for _, org := range []core.OrgID{a, b} {
		for _, table := range slices.Concat(insertOrder, newerTables) {
			id, _ := core.NewID()
			storetest.Exec(t, db.SuperURL, fixtures[table].insert, uuid.UUID(org), id, "o-"+org.String()[24:])
		}
	}
	return a, b
}

// authExempt reports a table of sign-in that the role reads whole (the owner) or not at all (pulsus_app, which must
// then be refused).
func authExempt(t *testing.T, role, table, url string) bool {
	t.Helper()
	hidden, ok := authTables[table]
	if !ok || role == "pulsus_app" && !hidden {
		return false
	}
	if role == "pulsus_app" {
		if code := storetest.ExecCode(t, url, "SELECT 1 FROM "+table); code != "42501" {
			t.Errorf("%s: pulsus_app reads it: SQLSTATE %q, want 42501", table, code)
		}
	}
	return true
}

func TestRLSCrossOrg(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := twoOrgs(t, db)
			tables := tenantTables(t, db.SuperURL)
			if len(tables) == 0 {
				t.Fatal("no tenant tables found")
			}
			for role, url := range map[string]string{"pulsus_app": db.AppURL, "pulsus_owner": db.OwnerURL} {
				d, err := Open(itestCtx(t), url, 2)
				if err != nil {
					t.Fatal(err)
				}
				for _, table := range tables {
					if authExempt(t, role, table, url) {
						continue
					}
					fx, ok := fixtures[table]
					if !ok {
						t.Errorf("no RLS fixture for table %s", table)
						continue
					}
					want := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM "+table+" WHERE "+fx.orgColumn+" = $1", uuid.UUID(a))
					err := d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
						var other, total int64
						if err := tx.tx.QueryRow(ctx, "SELECT count(*) FROM "+table+" WHERE "+fx.orgColumn+" = $1", uuid.UUID(b)).Scan(&other); err != nil {
							return err
						}
						if err := tx.tx.QueryRow(ctx, "SELECT count(*) FROM "+table).Scan(&total); err != nil {
							return err
						}
						if other != 0 {
							t.Errorf("%s: %s sees %d rows of org B, want 0", role, table, other)
						}
						if total != want || want == 0 {
							t.Errorf("%s: %s total %d, want org A's %d (> 0)", role, table, total, want)
						}
						return nil
					})
					if err != nil {
						t.Errorf("%s: %v", table, err)
					}
				}
				d.Close()
			}
		})
	}
}

func TestRLSNoOrg(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			twoOrgs(t, db)
			tables := tenantTables(t, db.SuperURL)
			for role, url := range map[string]string{"pulsus_app": db.AppURL, "pulsus_owner": db.OwnerURL} {
				conn, err := pgx.Connect(itestCtx(t), url)
				if err != nil {
					t.Fatal(err)
				}
				tx, err := conn.Begin(itestCtx(t))
				if err != nil {
					t.Fatal(err)
				}
				for _, table := range tables {
					if authExempt(t, role, table, url) {
						continue
					}
					var n int64
					if err := tx.QueryRow(itestCtx(t), "SELECT count(*) FROM "+table).Scan(&n); err != nil {
						t.Fatalf("%s: %v", table, err)
					}
					if n != 0 {
						t.Errorf("%s: %s without an org sees %d rows, want 0", role, table, n)
					}
				}
				_ = tx.Rollback(itestCtx(t))
				_ = conn.Close(itestCtx(t))
			}
		})
	}
}

func TestRLSWithCheck(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := twoOrgs(t, db)
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			err = d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				id, _ := core.NewID()
				_, err := tx.tx.Exec(ctx, "INSERT INTO tenant_bindings (org_id, id, slug, datasource_url) VALUES ($1, $2, 'x', 'http://localhost:9')", uuid.UUID(b), id)
				return err
			})
			var pg *pgconn.PgError
			if !errors.As(err, &pg) || pg.Code != "42501" {
				t.Fatalf("insert for another org: %v, want SQLSTATE 42501", err)
			}
		})
	}
}

func TestPooledConnCarriesNoOrg(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, _ := twoOrgs(t, db)
			d, err := Open(itestCtx(t), db.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			if err := d.Tx(itestCtx(t), a, func(context.Context, *OrgTx) error { return nil }); err != nil {
				t.Fatal(err)
			}
			for _, name := range []string{"pulsus.org_id", "pulsus.floor.audit"} {
				var v *string
				if err := d.pool.QueryRow(itestCtx(t), "SELECT current_setting($1, true)", name).Scan(&v); err != nil {
					t.Fatal(err)
				}
				if v == nil || *v != "" {
					t.Errorf("%s after commit = %v, want ''", name, v)
				}
			}
		})
	}
}

// T11-026: the audit partitions are reachable only through audit_events.
func TestPartitionsUnreachable(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			children := storetest.QueryRows(t, db.SuperURL, `WITH RECURSIVE ch(oid) AS (
				SELECT inhrelid FROM pg_inherits WHERE inhparent = 'public.audit_events'::regclass
				UNION ALL SELECT i.inhrelid FROM pg_inherits i JOIN ch ON i.inhparent = ch.oid)
				SELECT c.relname::text, c.relkind::text FROM ch JOIN pg_class c ON c.oid = ch.oid ORDER BY 1`)
			if len(children) < 5 {
				t.Fatalf("%d audit partitions, want at least 5 (r13 and 4 leaves): %v", len(children), children)
			}
			for _, ch := range children {
				if code := storetest.ExecCode(t, db.AppURL, "SELECT 1 FROM public."+ch[0]); code != "42501" {
					t.Errorf("SELECT from %s as pulsus_app: SQLSTATE %q, want 42501", ch[0], code)
				}
				if ch[1] != "r" {
					continue
				}
				if code := storetest.ExecCode(t, db.AppURL, "INSERT INTO public."+ch[0]+" DEFAULT VALUES"); code != "42501" {
					t.Errorf("INSERT into %s as pulsus_app: SQLSTATE %q, want 42501", ch[0], code)
				}
			}
		})
	}
}

// TestTransitionsUpdateOnlyIncident (#694 §3.1, T11-003, T11 §4.13.1): the app role may update
// alert_transitions.incident_id (the grouper's stamp) and no other column, and only in its own
// organisation.
func TestTransitionsUpdateOnlyIncident(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := twoOrgs(t, db)
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			inc := uuid.New()
			var own, other int64
			err = d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				tag, err := tx.tx.Exec(ctx, "UPDATE alert_transitions SET incident_id = $2 WHERE org_id = $1", uuid.UUID(a), inc)
				if err != nil {
					return err
				}
				own = tag.RowsAffected()
				tag, err = tx.tx.Exec(ctx, "UPDATE alert_transitions SET incident_id = $2 WHERE org_id = $1", uuid.UUID(b), inc)
				other = tag.RowsAffected()
				return err
			})
			if err != nil || own != 1 || other != 0 {
				t.Fatalf("update incident_id: own %d, org B %d, %v; want 1, 0, nil", own, other, err)
			}
			err = d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				_, err := tx.tx.Exec(ctx, "UPDATE alert_transitions SET to_state = 'normal' WHERE org_id = $1", uuid.UUID(a))
				return err
			})
			var pg *pgconn.PgError
			if !errors.As(err, &pg) || pg.Code != "42501" {
				t.Fatalf("update to_state: %v, want SQLSTATE 42501", err)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_transitions WHERE org_id = $1 AND incident_id = $2", uuid.UUID(b), inc); n != 0 {
				t.Errorf("org B has %d stamped rows, want 0", n)
			}
		})
	}
}

// TestFolderRLS (itest:folder-rls, T11-001, #877): the statements of the folder routes, run by the app
// role for one organisation with the ids of another, change nothing there.
func TestFolderRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			a, b := twoOrgs(t, db)
			theirs := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM folders WHERE org_id = $1 ORDER BY id LIMIT 1", uuid.UUID(b)))
			state := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT (SELECT string_agg(f::text, ',' ORDER BY id) FROM folders f WHERE org_id = $1)
					|| (SELECT string_agg(b::text, ',' ORDER BY id) FROM boards b WHERE org_id = $1)`, uuid.UUID(b))
			}
			before := state()
			d, err := Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			err = d.Tx(itestCtx(t), a, func(ctx context.Context, tx *OrgTx) error {
				for _, sql := range []string{
					"SELECT 1 FROM folders WHERE id = $1 FOR NO KEY UPDATE",
					"SELECT 1 FROM folders WHERE id = $1 FOR SHARE",
					"UPDATE folders SET title = 'x' WHERE id = $1",
					"UPDATE folders SET deleted_at = now() WHERE id = $1",
					"UPDATE folders SET parent_id = NULL, path = '/x/' WHERE parent_id = $1 OR id = $1",
					"UPDATE boards SET folder_id = folder_id WHERE folder_id = $1",
				} {
					tag, err := tx.tx.Exec(ctx, sql, theirs)
					if err != nil {
						return err
					}
					if tag.RowsAffected() != 0 {
						t.Errorf("%s: %d rows of another organisation", sql, tag.RowsAffected())
					}
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			for sql, want := range map[string]string{
				"UPDATE folders SET parent_id = $2 WHERE org_id = $1": "23503",
				// Row security by viewer (#60) looks for the folder first, and finds none.
				"UPDATE boards SET folder_id = $2 WHERE org_id = $1": "42501",
			} {
				if code := storetest.OrgExecCode(t, db.AppURL, uuid.UUID(a), sql, uuid.UUID(a), theirs); code != want {
					t.Errorf("%s with another organisation's folder: SQLSTATE %q, want %s", sql, code, want)
				}
			}
			if after := state(); after != before {
				t.Errorf("another organisation's rows changed:\n%s\n%s", before, after)
			}
		})
	}
}
