# T11 — Postgres schema & config lifecycle

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.94-rc · 2027-01-02 |
| **Milestone** | M-UI1 (tenancy, prefs, boards v0) → M-UI3 (entities, derived state) → M-UI4 (alerting, investigations, alert history) → M-UI5 (versions UI, dashboard import) → M-UI6 (identity, Git sync, Terraform) |
| **Related ADRs** | [ADR-0015](../adr/0015-go-bff.md) (Go BFF), [ADR-0006](../adr/0006-pulsusdb-and-postgres.md), [ADR-0008](../adr/0008-dash-alert-evaluator.md), [ADR-0009](../adr/0009-optional-object-storage.md), [ADR-0011](../adr/0011-terraform-provider-in-go.md), [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0021](../adr/0021-query-planning-is-server-side.md), [ADR-0076](../adr/0076-notification-episodes-and-lineages.md), [ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md) |
| **Source draft** | plans/tech/T11-postgres-schema.md (not tracked) |

## 1. Context & problem

[ADR-0006](../adr/0006-pulsusdb-and-postgres.md) puts everything that is not telemetry in Postgres:
boards, rules, RBAC, preferences, investigations, incidents and contact points.
[ADR-0012](../adr/0012-derived-state-in-postgres.md) (Accepted) adds **all Dash-derived state**:
alert transitions and notification deliveries (alert history), anomaly baselines and scores, entity
change events, and fallback health pyramids. Dash never writes product state into PulsusDB.
[11](../product/11-enterprise.md) §6 lists the domains and the default retention of
time-partitioned state, and [07](../product/07-alerting.md) §10 the alerting data.

On top of that, the product needs:
- **versioning with diff and restore** for boards, Lens templates, Perspectives, rules, SLOs and
  journeys;
- **config-as-code**: YAML, Git sync and Terraform;
- **migration from existing dashboard and alerting tools** with an honest import report;
- **per-org retention** of high-volume derived state, enforced by dropping partitions, with no
  Postgres extension required.

This doc is the **authoritative schema**. [T16](T16-alert-evaluator.md), [T12](T12-entity-catalogue.md), T13 (draft),
T15 (draft) and T17 (draft) store into tables defined here, and may refine columns within the
conventions of §4.0.

## 2. Goals / non-goals

**Goals**
- One schema serves self-hosted (1 org) and SaaS (10⁴ orgs) deployments.
- Every content object has a stable `uid`, immutable versions and a provenance `source`.
- Zero-downtime migrations (expand/contract).
- Imports are lossless where possible and say what was lost where not.
- Dash-derived state is natively time-partitioned, with per-org retention enforced by `DROP`ping
  partitions, and runs on a vanilla Postgres with no extension.
- The same tables back the virtual query sources (`ALERTS`, `ALERTS_FOR_STATE`,
  `pulsus_anomaly_score`, `{source="pulsus-dash"}`) that the planner serves
  ([T07](T07-scene-query-planner.md)).

**Non-goals**
- Raw telemetry. It stays in PulsusDB and is only read.
- Object-store layout for snapshot payloads and flight recordings, which belongs to T17 (draft).
  Here we keep only references and the Postgres fallback tables (§4.15).
- Query semantics of the virtual sources (PromQL evaluation, joins), which belong to
  [T07](T07-scene-query-planner.md) and [T16](T16-alert-evaluator.md) §4.7. This doc supplies the
  tables and indexes they read.

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [IA-001](../product/02-information-architecture.md#ia-001--object-vocabulary-and-persistence) | §4.0–§4.13, §6.1 object map | `itest:schema-object-map` (every §2 object of 02 maps to a table); `itest:no-pulsusdb-writes` on the storyboard run |
| [IA-003](../product/02-information-architecture.md#ia-003--scenes-are-trees-of-viewports) | §4.3 versioned `spec` documents hold the viewport tree | `itest:spec-roundtrip` (viewport moved between scenes keeps its four properties) |
| [IA-004](../product/02-information-architecture.md#ia-004--lens-templates) | §4.3 `lens_templates` + `lens_overrides` per org/team, versioned | `itest:versions-diff-restore` (team edit → new version used by that team only; restore) |
| [IA-006](../product/02-information-architecture.md#ia-006--boards) | §4.3 `boards` in `folders`, owners, versions, variables in `spec` | `itest:versions-diff-restore`; `itest:folder-tree`, `itest:folder-delete` |
| [SRF-023](../product/04-surfaces.md#srf-023--board-versions-and-diff) | §4.3 `board_versions.changes`, `board_events`; T11-006, T11-029 to T11-031 | `unit:board-changes`; `itest:board-version-facts`; `itest:board-events`; `itest:versions-diff-restore`; `itest:board-history-who`; `itest:board-history-cost` |
| [SRF-092](../product/04-surfaces.md#srf-092--deleted-boards) | §4.3 `boards.delete_event`, `alert_rule_links.board_gone_id`; T11-029, T11-031 | `itest:board-undelete`; `itest:board-events` |
| [IA-007](../product/02-information-architecture.md#ia-007--investigations) | §4.5 `investigations`, `evidence`, `timeline_events`, `participants` | `itest:investigation-store` (time-ordered items, post-mortem export contains all) |
| [IA-008](../product/02-information-architecture.md#ia-008--waypoints) | §4.4 `waypoints` with `visibility` personal/team | `itest:waypoint-visibility` |
| [IA-009](../product/02-information-architecture.md#ia-009--incident-and-investigation-identifiers) | §4.5 `org_sequences`: one number for `INC-n` and `INV-n` | `itest:incident-numbering` (concurrent creation, no gaps reused, INV shares INC number) |
| [IA-029](../product/02-information-architecture.md#ia-029--shared-and-personal-boards) | §4.3 `folders.owner_id`, the roots of the areas, `boards.shared_version`, the audience of each statement | `itest:board-visibility`; `unit:board-query-audience`; `itest:area-move` |
| [SRF-083](../product/04-surfaces.md#srf-083--saved-queries) | §4.3 `saved_queries`, T11-028 | `unit:saved-query-spec`; `itest:saved-queries-private`; `itest:saved-queries-roles`; `itest:saved-queries-etag`; `itest:saved-queries-bound`; `itest:saved-queries-switch`; `itest:saved-queries-audit` |
| [SRF-025](../product/04-surfaces.md#srf-025--legacy-dashboard-import) | §4.3 `board_imports`: recognition of a second import, the report | `itest:board-import-record`; `itest:board-import-again`; `itest:board-import-replace`; `itest:board-import-shared` |
| [IA-010](../product/02-information-architecture.md#ia-010--entities-are-derived-from-telemetry) | §4.4 `entity_overrides` (names, owners, tiers) | `itest:entity-override-persist` |
| [IA-011](../product/02-information-architecture.md#ia-011--configurable-entity-schema) | §4.4 `entity_schema` versioned per org | `itest:entity-schema-store` |
| [ALR-004](../product/07-alerting.md#alr-004--evaluation-independent-of-the-pulsusdb-ruler) | §4.6 rules, contact points, routing, silences in Postgres | `itest:alerting-ruler-disabled` |
| [ALR-021](../product/07-alerting.md#alr-021--historical-replay-of-every-view) | §4.13.1 transition rows with the tick's timers, §4.13.7 carries and replay coverage, §5.3 state-at-time query (#666) | `itest:alert-replay-at-t` (the state at a time equals the stored rows' reference), `itest:alert-replay-cost` |
| [ALR-026](../product/07-alerting.md#alr-026--perspective-default-segmentations) | §4.3 `perspectives.spec` default segmentation; §4.4 `saved_views` | `itest:saved-views-store` |
| [ALR-038](../product/07-alerting.md#alr-038--saved-alert-views) | §4.4 `saved_views` (surface `alerts`), shipped rows seeded by provisioning | `itest:saved-views-store` |
| [ALR-045](../product/07-alerting.md#alr-045--rule-history-view) | §4.13.1 transitions + §4.13.2 deliveries + §4.13.6 notification history + §4.3 rule versions, indexed per rule (#576 part A) | `itest:rule-history-summary` (summary values equal reference computation) |
| [ALR-046](../product/07-alerting.md#alr-046--rule-versions-and-beforeafter-backtest) | §4.6 `alert_rule_versions` immutable | `itest:versions-diff-restore` |
| [ALR-047](../product/07-alerting.md#alr-047--per-instance-breakdown-and-evaluation-health) | §4.6 `rule_eval_stats` (duration, errors, missed ticks) | `itest:rule-eval-health` |
| [ALR-048](../product/07-alerting.md#alr-048--calendar-heatmap-of-incidents) | §4.5 `incidents (org_id, owner_team_id, opened_at)` index | `itest:incident-calendar-counts` |
| [ALR-049](../product/07-alerting.md#alr-049--transition-explorer) | §4.13.1 explorer index `(org_id, rclass, at)`; keyset paging (§7) | `bench:pg-transition-explorer` (10⁶ rows, page ≤ 150 ms p99) |
| [ALR-051](../product/07-alerting.md#alr-051--ops-metrics) | §4.13.1–§4.13.2 ack/notify timestamps, §4.5 incidents | `itest:ops-metrics-reference` |
| [ALR-052](../product/07-alerting.md#alr-052--incident-archive) | §4.5 `incidents` + `investigations` with built-in full-text index | `itest:incident-archive-search` |
| [ALR-053](../product/07-alerting.md#alr-053--similar-incidents-in-the-alert-lens) | §4.7 `incident_embeddings` (optional pgvector) with full-text fallback | `itest:similar-incident-fallback` (works without pgvector) |
| [ALR-054](../product/07-alerting.md#alr-054--past-incidents-reopen-in-full) | §4.5 investigations, evidence, `recordings`; §4.15 artefact fallback | `itest:investigation-reopen` |
| [ALR-059](../product/07-alerting.md#alr-059--existing-contact-point-import) | §4.10 alerting importer: contact points 1:1, report | `itest:dashboard-import-corpus` |
| [ALR-062](../product/07-alerting.md#alr-062--secrets-are-write-only) | §4.0 secrets only via `secret_ref`; §4.7 `secrets` | `itest:secret-write-only` |
| [ALR-063](../product/07-alerting.md#alr-063--used-by-blast-radius) | §4.6 `rule_routes` (#635: the routes each rule was placed at) and the policy tree read by route | `itest:contact-point-used-by` |
| [ALR-068](../product/07-alerting.md#alr-068--every-attempt-recorded) | §4.13.2 `notification_deliveries` per attempt; §4.13.6 `notification_job_log` and `alert_notifications` (#576 part A) | `itest:delivery-attempt-record` |
| [ALR-071](../product/07-alerting.md#alr-071--policy-tree-editor-with-traffic-sankey) | §4.13.2 `route_id` on each delivery; 7-day aggregate (§7) | `itest:sankey-vs-deliveries` (within 1 %) |
| [ALR-077](../product/07-alerting.md#alr-077--silences-with-preview-reason-and-audit) | §4.6 `silences` require `reason`; audit (§4.7) | `itest:silence-reason-audit` |
| [ALR-078](../product/07-alerting.md#alr-078--planned-and-repeating-silences) | §4.6 `silence_windows`: exact instants, a window ended by hand keeps its planned end | `itest:silence-store` |
| [ALR-082](../product/07-alerting.md#alr-082--monthly-noise-report) | §4.6 `noise_reports`, inputs from §4.13 | `itest:noise-report-sections` |
| [ALR-084](../product/07-alerting.md#alr-084--alert-history-in-postgres) | §4.13.1–§4.13.2 and §4.13.6 (#576 part A) monthly partitions, retention class 13 months, drop (§4.11); per-organisation classes 3–37 months, the policy floor in RLS and the converge job (T11-009, T11-010, #641) | `itest:retention-drop` (14 months seeded → oldest queryable is 13 months; per class, #641); `itest:retention-converge`; `itest:retention-old-binary`; `itest:no-pulsusdb-writes` |
| [ALR-085](../product/07-alerting.md#alr-085--history-queryable-as-telemetry) | §4.13 indexes for the virtual sources; §5.3 read contracts | `itest:virtual-source-alerts` (query matches transition table; PulsusDB query log empty) |
| [ALR-087](../product/07-alerting.md#alr-087--alerting-survives-without-pulsusdb-ingest) | §4.13 all alert history in Postgres; nothing on the ingest path | `itest:alerting-no-ingest` |
| [AI-013](../product/06-ai-copilot.md#ai-013--how-i-got-here-and-cost) | §4.7 `ai_sessions` tokens/cost, `tool_call_log` timings | `itest:ai-cost-ledger` |
| [AI-014](../product/06-ai-copilot.md#ai-014--evidence-objects) | §4.5 `evidence` eight fields, `producer_kind` engine/agent/user/external | `itest:evidence-fields` |
| [AI-015](../product/06-ai-copilot.md#ai-015--re-run-as-of-then-and-now) | §4.5 `evidence.result_hash`; §4.13.3 baseline snapshots as of then | `itest:evidence-rerun-as-of` |
| [AI-037](../product/06-ai-copilot.md#ai-037--anomaly-sweep) | §4.13.3 `anomaly_scores`, `anomaly_baselines` | `itest:virtual-source-anomaly` |
| [AI-046](../product/06-ai-copilot.md#ai-046--data-governance) | §4.7 `tool_call_log` + payload refs, viewable by admins | `itest:ai-audit-log` |
| [AI-050](../product/06-ai-copilot.md#ai-050--derived-ai-state-stays-out-of-pulsusdb) | §4.7, §4.13.3–§4.13.4: baselines, scores, change events, embeddings, sessions, feedback in Postgres | `itest:no-pulsusdb-writes` (RCA replay run) |
| [AI-054](../product/06-ai-copilot.md#ai-054--production-feedback-becomes-labels) | §4.7 `ai_feedback` with inputs ref, engine version, model id | `itest:feedback-labels` |
| [ENT-001](../product/11-enterprise.md#ent-001--organisations-teams-and-users) | §4.2 `orgs`, `teams`, `users`, `memberships` | `itest:identity-model` |
| [ENT-002](../product/11-enterprise.md#ent-002--service-accounts) | §4.2 `service_accounts` (no login credential columns) | `itest:service-account-no-login` |
| [ENT-003](../product/11-enterprise.md#ent-003--built-in-roles) | §4.2 built-in `roles` seeded per org | `itest:builtin-roles` |
| [ENT-004](../product/11-enterprise.md#ent-004--custom-roles) | §4.2 `roles` + `role_permissions` | `itest:custom-role` |
| [ENT-005](../product/11-enterprise.md#ent-005--resource-scoping) | §4.2 `grants` per folder/team; §4.3 folders | `itest:folder-team-grants` |
| [ENT-006](../product/11-enterprise.md#ent-006--scoped-users-see-no-out-of-scope-data) | §4.1 RLS; §4.13 derived rows carry `entity_id`/`tenant_binding_id` for scope filtering (T10 (draft)) | `itest:rls-isolation`; `itest:scope-derived-state` |
| [ENT-008](../product/11-enterprise.md#ent-008--field-level-controls) | §4.2 `data_scopes.field_policy`; §4.7 `audit_events` for gated lookups | `itest:field-policy-store` |
| [ENT-010](../product/11-enterprise.md#ent-010--no-dead-access-denied-pages) | §4.1 list queries filter by grant in SQL (T11-024) | `itest:list-filters-by-permission` |
| [ENT-013](../product/11-enterprise.md#ent-013--scim-provisioning) | §4.2 `users.active`, `orgs.perms_epoch`, token `revoked_at` | `itest:scim-deprovision` (≤ 5 s, with T10 (draft)) |
| [ENT-014](../product/11-enterprise.md#ent-014--group-to-team-and-role-mapping) | §4.2 `idp_group_mappings`; `grants.source='idp'` read-only | `itest:idp-managed-grants` |
| [ENT-015](../product/11-enterprise.md#ent-015--api-tokens) | §4.2 `api_tokens.expires_at NOT NULL`, `permissions`, `scope_id` | `itest:token-expiry-scope` |
| [ENT-016](../product/11-enterprise.md#ent-016--kiosk-tokens) | §4.2 `kiosks`, `kiosk_pairings` | `itest:kiosk-pairing` |
| [ENT-017](../product/11-enterprise.md#ent-017--append-only-audit-log) | §4.7 `audit_events`: no UPDATE/DELETE for any app role, hash chain | `itest:audit-append-only`; `itest:audit-hash-chain`; `itest:audit-hash-fields`; `itest:audit-subjects`; `itest:audit-masks-email`; `itest:audit-address`; `itest:audit-gather-bounds`; `itest:audit-retention` |
| [ENT-018](../product/11-enterprise.md#ent-018--audit-viewer) | §4.7 audit indexes on actor, action, resource | `itest:audit-filter`; `itest:audit-filter-model`; `bench:pg-audit-filter` (2 × 10⁵ events, 13 and 84 months, ≤ 50 ms); the page: `e2e:audit`, `e2e:audit-http` |
| [ENT-019](../product/11-enterprise.md#ent-019--siem-export) | §4.7 `audit_export_cursors`, T11-017 the copy | `itest:audit-copy-mark`; `itest:audit-copy-order`; `itest:audit-copy-catches-up`; `itest:audit-copy-partly`; `itest:audit-copy-max-age`; `itest:audit-copy-behind` |
| [ENT-020](../product/11-enterprise.md#ent-020--configuration-and-derived-state-in-postgres) | §4.1 RLS on every table (from #59: `orgs`, `tenant_bindings`; from #61: `folders`, `boards`, `board_versions`, `audit_events` and its partitions, `audit_chain_heads`, `stars`, `recent_views`; from #64: `annotations`; partial, roadmap Table 2.1c); §4.11 drop-partition retention; T11-001 no extensions | `itest:rls-isolation`; `itest:retention-drop`; `itest:no-extensions` (vanilla PG 15) |
| [ENT-021](../product/11-enterprise.md#ent-021--large-artefacts-in-optional-object-storage) | §4.15 object references with `lo_blobs` fallback | `itest:object-store-fallback` |
| [ENT-022](../product/11-enterprise.md#ent-022--versioned-content-with-diff-and-restore) | §4.3 `<kind>` + `<kind>_versions`, diff and restore | `itest:versions-diff-restore` |
| [ENT-023](../product/11-enterprise.md#ent-023--yaml-export) | §4.9 YAML envelope | `itest:yaml-roundtrip` (byte-identical canonical YAML) |
| [ENT-024](../product/11-enterprise.md#ent-024--git-sync) | §4.9 Git sync modes | `itest:git-sync` (UI save → PR; merged commit → update) |
| [ENT-025](../product/11-enterprise.md#ent-025--managed-by-git-badge-and-conflicting-edits) | §4.9 `managed_by` locks UI edits | `itest:managed-by-lock` |
| [ENT-026](../product/11-enterprise.md#ent-026--terraform-provider) | §4.9 Terraform provider resources ([ADR-0011](../adr/0011-terraform-provider-in-go.md)) | `itest:terraform-provider` (apply, then plan is empty) |
| [ENT-027](../product/11-enterprise.md#ent-027--one-deployment-many-pulsusdb-tenants) | §4.2 `tenant_bindings` per org | `itest:multi-binding` |
| [ENT-029](../product/11-enterprise.md#ent-029--high-availability) | §4.12 HA Postgres, single read-write endpoint | `chaos:pg-failover` |
| [EST-046](../product/15-estate-navigation.md#est-046--entity-graph-cache-and-ephemeral-history) | §4.4 `entities` first/last seen, 30-day daily partitions | `itest:retention-drop` (entities); `itest:ephemeral-replay` |
| [PRF-025](../product/09-performance-contract.md#prf-025--local-first-analytics) | §4.13.5 `pyramid_tiles` fallback (Arrow `bytea`) | `itest:pyramid-tile-fallback` (R4 absent; no PulsusDB write) |

## 4. Design

### 4.0 Conventions

#### T11-001 — Vanilla Postgres, no required extension
**MUST** — The schema MUST run on PostgreSQL ≥ 15 (16 recommended) with **no extension
installed**. Optional extensions (`pgvector`, `pg_trgm`) MAY be detected at start-up and used to
accelerate a feature; every feature MUST work without them. Dash MUST NOT depend on TimescaleDB,
`pg_partman` or `pg_cron`.

- **Keys:** `id uuid` holds a UUIDv7, generated in the BFF (`github.com/google/uuid`, `NewV7`), so the IDs
  are time-ordered and index-friendly. No `pgcrypto` is needed (`gen_random_uuid()` is core since
  PG 13 and is used only in maintenance scripts). Content also has a human `uid text`
  (`[a-z0-9-]{1,40}`), unique per org and kept from the source tool on import.
- **Case-insensitive email** is `text` with a unique index on `lower(email)`, not `citext`.
- **Folder paths** are a `text` materialised path (`/payments/checkout/`) with a
  `text_pattern_ops` index for prefix queries, not `ltree`.
- **Silence overlap** uses a plain B-tree on `silence_windows (org_id, ends_at)` with `starts_at` filtered in the
  query, not a `btree_gist` range index.
- **Text search** (library, incident archive) uses the built-in `tsvector`/GIN. If `pg_trgm` is
  present, a trigram index is added for fuzzy title matches.
- **Documents:** complex specs (board scene, Lens template, vis spec, rule definition) are stored as
  `jsonb` with a `schema_version int`. Old documents are upgraded by Go upcasters in `internal/spec`,
  applied on read and persisted on the next write. This is separate from SQL migrations.
  *Note (#64 Part B):* board spec schema version 2 adds `vis.thresholds` and `vis.legend`; a v1
  board upcasts unchanged (v1 is a subset of v2, T11-016), and every write stores version 2. A
  server of the previous release refuses a v2 row as too new, and writes nothing.
  *Note (#888, [ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)):* an alert rule is written at the
  oldest version that has its fields: 2 when a query has a data interval (`scrapeMs`), else 1 with the bytes and
  hash of before, so the previous release evaluates it. The API names the version of the spec it answers.
- **Timestamps** are `timestamptz`. **Soft delete** uses `deleted_at` on content (trash kept 30
  days). Hard delete is used for identity and secrets.

#### T11-002 — `org_id` leads every key
**MUST** — Every tenant-owned table MUST have `org_id uuid NOT NULL` as the first column of its
primary key and of every index, so every access path is org-local.

*Note (#59):* the root table `orgs` keys on `id`, which is the organisation id itself (its policy is
`id = pulsus_org()`); its `slug` index is the only other exception. Non-tenant tables
(`install_state`, `goose_db_version`; §4.1) have no `org_id`.

#### T11-005 — Optimistic concurrency
**MUST** — Every mutable content row MUST carry `etag bigint`, incremented on update; the API MUST
require `If-Match` and return `409` with both versions (for the diff UI) on conflict.

#### T11-004 — Secrets never in domain tables
**MUST** — Secret values MUST NOT appear in any domain table, export or audit diff. Domain tables
hold `secret_ref uuid` pointing at `secrets` ([T18](T18-security.md) §4.8).

### 4.1 Multi-tenancy strategy

**Decision: shared schema, row-level tenancy (`org_id`), with Postgres Row-Level Security as
defence in depth. Schema-per-tenant is rejected.**

| Criterion | Row-level + RLS | Schema-per-tenant |
|---|---|---|
| Migrations | One run | N runs; a partial failure leaves the fleet on mixed versions |
| 10⁴ SaaS orgs | Fine | Catalogue bloat (10⁴ × ~80 tables × indexes, × partitions), slow `pg_dump`, planner cache churn |
| Connection pooling | One pool | `search_path` per checkout, pooled carefully (PgBouncer transaction mode breaks session `SET`) |
| Isolation | App-enforced + RLS | Stronger by default |
| Per-org export/delete | `WHERE org_id` | `DROP SCHEMA` |

**Database roles:**

| Role | Attributes | Used by |
|---|---|---|
| `pulsus_owner` | Owns schema objects, no login from replicas | Migration runner only |
| `pulsus_app` | No `BYPASSRLS`; `SELECT/INSERT/UPDATE/DELETE` on parent tables only; no `UPDATE/DELETE` on `audit_events` | Every request path |
| `pulsus_maint` | `BYPASSRLS`; partition create/detach/drop, retention moves and purges; enumerates data keys for the KEK rotation (§4.7) | `worker` role maintenance jobs, separate pool; the `pulsus-dash secrets` commands (#603) |
| `pulsus_ro` (optional) | No `BYPASSRLS`, read-only | Audit viewer and import dry-runs on a read replica |

A database administrator creates the roles once per cluster, before the first `migrate`, with
`server/deploy/postgres-roles.sql`. The script is idempotent, sets no passwords, and gives every
role `NOSUPERUSER NOCREATEDB NOCREATEROLE`; only `pulsus_maint` has `BYPASSRLS`. The database is
created `OWNER pulsus_owner`. `serve` refuses to start as a role with `rolsuper` or `rolbypassrls`.

**Non-tenant tables.** `install_state` holds one row (`singleton`, `bootstrap_org_id`,
`seeded_at`): the record of the first-run seed, which `migrate` writes under its lock (#59). It has
no `org_id` and no RLS; `pulsus_app` and `pulsus_maint` may only read it, as they may
`goose_db_version`, the migration runner's table. No other table is exempt from T11-003.

#### T11-003 — Every tenant table under RLS, one transaction path
**MUST** — Every tenant-owned table, including partitioned parents, MUST have `ENABLE` and `FORCE
ROW LEVEL SECURITY` with a policy on `org_id`. Every application transaction MUST be opened by
`Db::tx(org)`, which issues one statement setting `pulsus.org_id` and the retention floors (§4.11)
with `set_config(…, true)`; there MUST be no other way to obtain a transaction.

```sql
CREATE FUNCTION pulsus_org() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('pulsus.org_id', true), '')::uuid $$;
CREATE FUNCTION pulsus_floor(domain text) RETURNS timestamptz LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('pulsus.floor.' || domain, true), '')::timestamptz $$;

-- template applied to every tenant table by the migration generator
ALTER TABLE boards ENABLE ROW LEVEL SECURITY;
ALTER TABLE boards FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON boards
  USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
```

An unset `pulsus.org_id` yields `NULL`, so a missing context returns zero rows (fail closed).

#### T11-026 — Partitions are not directly reachable
**MUST** — RLS policies apply when a partitioned table is queried through its parent, not when a
partition is queried directly. `pulsus_app` MUST therefore have no privilege on any partition;
partitions MUST be created by `pulsus_maint` with privileges revoked from `PUBLIC` and
`pulsus_app`. A CI check enumerates `pg_inherits` and asserts this.

*Until the worker's maintenance job exists (#61, 2026-11-20):* the audit partitions are created by
the definer function `pulsus_audit_partitions_maintain` (§4.11), owned by `pulsus_owner`, because
`CREATE TABLE … PARTITION OF` and `DETACH` need the parent's owner. Each partition it creates has
RLS enabled and forced with policy `org_isolation`, and grants nothing to `PUBLIC` or `pulsus_app`
(`itest:rls-isolation`).

#### T11-027 — Pre-authentication lookups through definer functions
**MUST** — Lookups that happen before the org is known (session cookie, API token, SCIM bearer,
kiosk pairing code) MUST go through `SECURITY DEFINER` functions (`auth_lookup_session(sid_hash)`,
`auth_lookup_token(secret_hash)`, `auth_lookup_pairing(code_hash)`) that return only the row's
`org_id` and principal. A user's password hash is reached in the same way (#60, `auth_password`,
`auth_set_password`), for the bound org only. `pulsus_app` MUST have no direct access to `sessions`, `user_passwords` or `api_tokens`, and no `SELECT` on
`kiosk_pairings`, so these tables stay under the same RLS as the rest.

- Cross-org jobs (retention, the migration runner, the audit exporter's cursor scan) use
  `pulsus_maint` from a separate pool.
- A CI test runs every repository query under RLS with the wrong org and asserts zero rows
  (`itest:rls-isolation`).
- Customers needing harder isolation get a **dedicated cell** (their own Postgres) rather than a
  schema ([T19](T19-deployment.md) §4.8).

#### T11-024 — List queries filter by permission in SQL
**MUST** — Repository list functions MUST take the caller's grant set and filter in SQL (join on
`grants` / folder path prefix), so out-of-permission items are never returned to the BFF and hidden
later ([11](../product/11-enterprise.md) ENT-010). Counts and pagination MUST be computed over the
filtered set.

### 4.2 Identity & access (semantics owned by T10 (draft))

`orgs` and `tenant_bindings` ship first (#59, migration 1). The local users and sessions follow with
migration 48 (#60, [ADR-0089](../adr/0089-local-users-beside-oidc.md)), as below; the other identity tables (`teams`,
`memberships`, `roles`, `role_permissions`, `grants`, `idps` and the rest of this
section) arrive at M-UI6.

As built in migration 48, all under the RLS template (T11-003) and a policy that lets the owner through, as whom the
definer functions run:

- `install_state.sign_in_since`: whether sign-in is required. `pulsus_app` can't write it.
- `users`: `email` in one normal form (unique per organisation), `role` as text under a CHECK, no password; never the
  local principal's id.
- `user_passwords`: the argon2id hash with a `version` that a write must name, and `temporary_until`.
- `sessions`: the SHA-256 of the id, idle and absolute expiry. No grant on these two for `pulsus_app` (T11-027).
- `known_devices` and `sign_in_failures`: the browsers a user has signed in on, and the counters of failures, by hashes.
- `pulsus_bind_org(org, audit_floor, caps, viewer)` binds a transaction from this release on. The form with two
  arguments fails with `PD401` while sign-in is on, and is otherwise unchanged.
- The trigger `job_leases_sign_in_bar` skips an acquire or a renewal by a process without the capability `sessions_v1`
  while sign-in is on.

As built in migration 51 ([ADR-0093](../adr/0093-access-tokens-for-programs.md)), in the same way:

- `service_accounts`: `name` and its unique `name_key`, which the server makes (without case, width and the like), `role`, `active`, `kind`; no credential column. Disabled, never deleted.
- `api_tokens`: `secret_hash` (SHA-256), exactly one of `user_id` and `service_account_id`, `role` (the most it may do), `last4`, `kind` (`access`), who made it, `expires_at`, last use, `revoked_at`.
  No grant for `pulsus_app`: `auth_lookup_token(hash)`, `auth_touch_token`, `auth_add_token`, `auth_tokens`, `auth_revoke_token`, `auth_revoke_user_tokens`.
- Triggers revoke an owner's tokens when `active` turns false, and a person's when `temporary_until` is set.
- `audit_events.token_id`, part of the hash input only when it is set (T11-017).

`permissions`, `scope_id` and `cidrs` below come with #391 to #393.

```sql
CREATE TABLE orgs (id uuid PRIMARY KEY, slug text UNIQUE NOT NULL, name text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}', perms_epoch bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
-- RLS on orgs: USING (id = pulsus_org())

CREATE TABLE tenant_bindings (org_id uuid REFERENCES orgs, id uuid, slug text NOT NULL,
  datasource_url text NOT NULL, database text, scope_org_id text
    CHECK (scope_org_id ~ '^[A-Za-z0-9_.-]{1,150}$'),
  credentials_ref text                          -- a secret reference, never a value (T11-004):
    CHECK (credentials_ref ~ '^(env:[A-Za-z_][A-Za-z0-9_]{0,127}|file:/.*)$'
           AND credentials_ref !~ '[\x01-\x20\x7f]'  -- no ASCII whitespace or control byte
           AND octet_length(credentials_ref) <= 1028),  -- file:PATH, PATH 1-1023 bytes; byte-wise,
                                                -- locale-independent; secret:<uuid> is added
                                                -- with the secrets table
  kind text NOT NULL DEFAULT 'pulsusdb',        -- 'prometheus' read-only (PRN-012)
  PRIMARY KEY (org_id, id), UNIQUE (org_id, slug));

CREATE TABLE users (org_id uuid, id uuid, email text NOT NULL, display_name text,
  idp_id uuid, external_id text, active bool NOT NULL DEFAULT true, -- the first two with OIDC; no Dash MFA (ENT-011)
  last_sign_in_at timestamptz,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, idp_id, external_id));
CREATE UNIQUE INDEX ON users (org_id, lower(email));

CREATE TABLE teams (org_id uuid, id uuid, uid text, name text NOT NULL, external_id text,
  idp_managed bool NOT NULL DEFAULT false, working_hours jsonb,    -- out-of-hours pages (ALR-051)
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE TABLE memberships (org_id uuid, team_id uuid, user_id uuid, role text NOT NULL DEFAULT 'member',
  source text NOT NULL, PRIMARY KEY (org_id, team_id, user_id));          -- source: ui|scim|idp
CREATE INDEX ON memberships (org_id, user_id);

CREATE TABLE roles (org_id uuid, id uuid, name text, builtin bool NOT NULL,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, name));          -- Viewer, Responder, Editor, Admin seeded
CREATE TABLE role_permissions (org_id uuid, role_id uuid, permission text,
  PRIMARY KEY (org_id, role_id, permission));
CREATE TABLE grants (org_id uuid, id uuid, subject_kind text, subject_id uuid, role_id uuid,
  resource_kind text NOT NULL,                  -- org|folder|team|object
  resource_id uuid, source text NOT NULL,       -- ui|api|idp|terraform; 'idp' rows are read-only in the UI
  PRIMARY KEY (org_id, id));
CREATE INDEX ON grants (org_id, subject_kind, subject_id);
CREATE INDEX ON grants (org_id, resource_kind, resource_id);

CREATE TABLE data_scopes (org_id uuid, id uuid, name text, tenants uuid[] NOT NULL,
  rules jsonb NOT NULL,                         -- [{key, allow:{exact:[..]}|{re2:".."}}]
  field_policy jsonb NOT NULL,                  -- log body visibility, masked keys, gated lookups
  signals text[] NOT NULL, PRIMARY KEY (org_id, id));
CREATE TABLE scope_grants (org_id uuid, subject_kind text, subject_id uuid, scope_id uuid,
  PRIMARY KEY (org_id, subject_kind, subject_id, scope_id));

CREATE TABLE idps (org_id uuid, id uuid, kind text CHECK (kind IN ('oidc','saml')), config jsonb,
  client_secret_ref uuid, PRIMARY KEY (org_id, id));
CREATE TABLE idp_group_mappings (org_id uuid, idp_id uuid, external_group text, team_id uuid, role_id uuid,
  PRIMARY KEY (org_id, idp_id, external_group));

CREATE TABLE service_accounts (org_id uuid, id uuid, name text, team_id uuid, kind text NOT NULL,
  PRIMARY KEY (org_id, id));                    -- kind: generic|kiosk|auto_rca|scim|git_sync; no credential columns
CREATE TABLE api_tokens (org_id uuid, id text,  -- ULID from the token prefix
  owner_kind text, owner_id uuid, kind text, secret_hash bytea NOT NULL,
  permissions text[] NOT NULL, scope_id uuid, cidrs cidr[], expires_at timestamptz NOT NULL,
  last_used_at timestamptz, revoked_at timestamptz, PRIMARY KEY (org_id, id));
CREATE UNIQUE INDEX ON api_tokens (id);         -- used only by auth_lookup_token()
CREATE TABLE sessions (sid_hash bytea PRIMARY KEY, org_id uuid NOT NULL, user_id uuid NOT NULL,
  idp_id uuid, auth_time timestamptz, amr text[], idle_expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL, csrf_token bytea, idp_refresh_ref uuid,
  perms_epoch bigint NOT NULL, ip inet, ua_hash bytea);
CREATE INDEX ON sessions (org_id, user_id);     -- revoke-all on SCIM deprovision
CREATE TABLE kiosks (org_id uuid, id uuid, sa_id uuid, playlist_id uuid, scene_ref text,
  cidrs cidr[], last_heartbeat_at timestamptz, PRIMARY KEY (org_id, id));
CREATE TABLE kiosk_pairings (code_hash bytea PRIMARY KEY, org_id uuid, device_pubkey bytea,
  approved_by uuid, kiosk_id uuid, expires_at timestamptz NOT NULL);       -- code shown on the wall
CREATE TABLE identity_links (org_id uuid, provider text, external_user text, user_id uuid NOT NULL,
  linked_at timestamptz, PRIMARY KEY (org_id, provider, external_user));  -- Slack/Teams → Dash user (T16 §4.13)
```

- SCIM deprovisioning sets `users.active=false`, deletes the user's `sessions`, sets
  `revoked_at` on their tokens and increments `orgs.perms_epoch` in one transaction; replicas
  compare the session's `perms_epoch` on every request (T10 (draft)), which meets the 5 s bound of
  ENT-013.
- Built-in roles are seeded per org by migration with `builtin=true` and cannot be edited; custom
  roles (ENT-004) are ordinary rows.

### 4.3 Content: folders, boards, versions

```sql
CREATE TABLE folders (org_id uuid, id uuid, uid text, title text, path text NOT NULL,   -- uids: '/k3x…/9fa…/'; the root's is '/'
  parent_id uuid CHECK (parent_id <> id),  -- the truth; null for the roots alone
  owner_id uuid,  -- the user whose Personal area it is in; null: Shared. Set by a trigger from path, but for a root
  deleted_at timestamptz, CHECK (char_length(title) BETWEEN 1 AND 100),
  owner_team_id uuid, managed_by text, PRIMARY KEY (org_id, id), UNIQUE (org_id, uid),
  FOREIGN KEY (org_id, parent_id) REFERENCES folders (org_id, id));
CREATE UNIQUE INDEX folders_sibling_title ON folders (org_id, parent_id, lower(title)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX folders_personal_root ON folders (org_id, owner_id) WHERE parent_id IS NULL AND owner_id IS NOT NULL;
CREATE INDEX ON folders (org_id, path text_pattern_ops);

-- Generic versioned-content pattern: one head table + one versions table per kind.
CREATE TABLE boards (org_id uuid, id uuid, uid text NOT NULL, folder_id uuid, title text NOT NULL,
  tags text[], head_version int NOT NULL, etag bigint NOT NULL,
  managed_by text,                      -- null | 'git:<repo_id>' | 'terraform' | 'provisioning'
  incident_open_count int NOT NULL DEFAULT 0,  -- "used during incidents" ranking (04 §4.3)
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple', title || ' ' || array_to_string(tags, ' '))) STORED,
  shared_version bigint,                -- the head when last moved to Shared; null: always shared
  delete_event uuid,                    -- the event of this deletion; null: none was written, or the board is live
  deleted_at timestamptz, PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE INDEX ON boards USING gin (search);
CREATE TABLE board_versions (org_id uuid, board_id uuid, version int,
  spec jsonb NOT NULL, schema_version int NOT NULL, content_hash bytea NOT NULL,  -- SHA-256 of canonical JSON
  author_kind text, author_id uuid, message text,
  source text NOT NULL CHECK (source IN ('ui','api','git','terraform','import','ai','restore','provisioning')),
  source_ref text,                      -- commit sha / PR url / import job id
  changes jsonb,                        -- what changed since the version before, with the number of the rules (ADR-0104)
  restored_from bigint,                 -- of a restore
  private boolean,                      -- written in the Personal area of a person; null: by a server that didn't say
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, board_id, version));
ALTER TABLE board_versions ALTER COLUMN spec SET COMPRESSION lz4;
-- What happens to a board without a new version (T11-029). Append-only, as the versions.
CREATE TABLE board_events (org_id uuid, board_id uuid, id uuid,
  kind text NOT NULL CHECK (kind IN ('move','delete','undelete')),
  version bigint NOT NULL, uid text NOT NULL,      -- the board's at that moment
  at timestamptz NOT NULL DEFAULT clock_timestamp(), author_kind text NOT NULL, author_id uuid,
  private boolean NOT NULL, live boolean NOT NULL,  -- T11-031; live: not deleted, but by this event
  from_area text, to_area text,         -- 'shared' or 'personal'
  shared_version bigint,                -- of a move to Personal: the board's
  from_folder uuid, from_titles text[], to_titles text[],  -- of folders in Shared only: the way from the top
  PRIMARY KEY (org_id, board_id, id), FOREIGN KEY (org_id, board_id) REFERENCES boards (org_id, id));
CREATE INDEX board_events_order ON board_events (org_id, board_id, version, at);
CREATE INDEX boards_deleted ON boards (org_id, deleted_at DESC, id) WHERE deleted_at IS NOT NULL;
```

**Folders (#877, migration 46).** At most five levels and 500 live folders per organisation. `parent_id` is
the truth and `path` is derived from it: made of uids, so a rename changes no path and a move rewrites those of
its subtree in one transaction. Every folder write first takes the **tree lock**, the organisation's root row
`FOR NO KEY UPDATE`, and checks parent, cycle, depth, limit and title under it. A board write into another folder than
the root holds that folder `FOR SHARE`; the folder's delete takes it `FOR NO KEY UPDATE`, so the two exclude each
other and foreign key checks pass. Lock order: root, folders, rules, boards, link locks, audit chain. A delete is soft and moves the
folder's folders and boards, deleted ones too, to its parent; alert rules keep their `folder_id`. The index on
`path` above comes with the per-folder grants (ENT-005).

**Ids of the caller's choice (migration 52).** A create of a board, a folder, a rule or a contact point may name its uid, so that a program can
create a thing under an id it knows and try again after a lost answer. `UNIQUE (org_id, uid)` stays. What a uid means after a deletion:
- *Boards, folders, contact points.* The create makes a new row with a new `id`, and the deleted row gets a random uid in the same transaction. Whatever hangs on
  the `id` (versions, stars, views, import records, secrets, delivery jobs) MUST stay with the deleted row. A board's `etag` and a contact point's `version` go on from the deleted
  row's, so that an `If-Match` from before never fits the new one. Rules filed in the deleted folder go to the root.
- *Rules.* The same row comes back as its next version, as an import does it (T11-020): its history is that of the uid. `alert_rules.starts_fresh` makes the next tick start it from Normal (T16 §4.17).
- *Not seen.* What the caller may not see keeps its uid, live or deleted. The answer is that the uid is taken, and no more.
- *Links.* `alert_rule_links.board_gone` is set by the board's delete under its link lock (`boards.links_gone` says that it was), and keeps the link from binding to the next one ([T16](T16-alert-evaluator.md) T16-033).
A folder's ETag is a hash of its `id`, title and parent, and no column.

**Areas (#879, migration 47, IA-029).** A user's Personal area is the subtree of a root of its own: parent null,
`managed_by` `system`, a random uid that no answer carries, made by the first write to it. The API calls it `personal`,
as it calls Shared `root`. A trigger gives every folder below a root the owner of the root its path
starts at, so the previous release keeps it right too. Depth, the 500 folders and the tree's 2,000 boards count per area. A board is where its folder is.
- *Reads.* Every statement on `boards` or `folders` names its audience, `viewer`, `shared` or `system`, and
  filters by `owner_id` in its own snapshot, before limits and counts; `unit:board-query-audience` holds it. What isn't
  visible is `ErrNotFound`, before an ETag is compared.
- *Moves between areas* hold, in this order: the tree root, the folders' rows, the rules filed in them by uid (`FOR NO KEY
  UPDATE`), the boards by uid, their link locks, the audit chain. In that transaction the rules go to the root without a new version, the links are
  recomputed, and a move to Shared sets `shared_version` to the head. "By uid" is
  `COLLATE "C"` here and in the dispatcher's lock of its rules, whatever the database's order. A folder of over 10 000 boards is refused. A board write looks at the owner again once it holds the board's row.
- *Audit.* Events in a Personal area have the diff of those in Shared ([ADR-0106](../adr/0106-the-audit-log-tells-everything-to-administrators.md)); those from before have none. A move between the areas has the areas and the uids it is about.
- *Row security by viewer (#60 part E, migration 50).* `pulsus_bind_org`'s fourth argument is the viewer, a user's id or `system`. A restrictive
  policy `viewer` for `pulsus_app` on `folders` lets through what has no owner or the viewer's; those on `boards`, `board_versions` and
  `board_imports` follow the folder. No viewer means the system while sign-in is off, so that the release before works beside it, and nobody while it is on. The
  binding fails with `PD401` for the local principal while sign-in is on.
- *The day sign-in is turned on.* Under the tree lock `pulsus_share_area` clears the owner of the local principal's root, then hangs it below the root of
  Shared as an ordinary folder, then touches every folder below, so that the trigger clears theirs. The links are recomputed; `shared_version` stays,
  since nothing of it was private. The local principal's root is only made under the tree lock while the switch is off.
- *Leavers.* `leaver_share_area` (which does set `shared_version`, in the same transaction) and `leaver_delete_area` work for disabled users only, and `personal_board_counts` tells numbers only.

**Imports (#888, migration 49, SRF-025, [ADR-0091](../adr/0091-one-dashboard-converter-in-the-client.md)).**
`board_imports (org_id, board_id, version, source_key, source_hash, source_name, converter, report, created_at)` has one
immutable row for each version that an import wrote, inserted in that version's transaction; the version's `source` is
`import`. `report` is an object of at most 512 KiB that the server never reads, as `json`: its text comes
back as it was sent, while `jsonb` would write a number like 1e-16383 out in full.
- *The newest record* of a board is the newest that counts for the viewer: one whose version is **above**
  `shared_version`, or whose version the viewer wrote. `shared_version` is the head at the move, so an import made in
  Personal has that very version and stays private after the move (IA-029).
- *Recognition.* A create with a key first takes a transaction-scoped advisory lock on (organisation, key), before any
  row. It is refused while a live board that the viewer may see, in the same area, has the key in its newest record, by the
  same statement as the lookup's: what the lookup hides isn't told by a refusal either.
- *Replace.* A save with a record is refused unless it has the newest record's key and the head is that record's
  version, checked under the board's row lock and after the ETag. An unchanged spec writes neither version nor record.
- *The previous release* knows no record: a board it saves has a head past its newest record, thus an edited one.

**Saved queries (migrations 54 and 58, SRF-083).** What a query page shows, under a name. They have no folder, no versions and no soft delete, so the area
stands in the row.

```sql
CREATE TABLE saved_queries (org_id uuid, id uuid, uid text NOT NULL,
  owner_id uuid,                        -- whose Personal area it is in; null: Shared
  title text NOT NULL, lang text NOT NULL CHECK (lang IN ('promql','logql','traceql')),
  created_by_kind text NOT NULL, created_by uuid,  -- who made it; written once
  spec jsonb NOT NULL, etag bigint NOT NULL,       -- etag: the time in ms at the create, then +1 for each change
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by_kind text NOT NULL, updated_by uuid,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE INDEX saved_queries_area ON saved_queries (org_id, owner_id);
```

- *Spec.* What the page's address says, in named fields: the language, one to six queries with their letters, the filters, and how it is
  shown. The syntax of a query isn't checked. The language never changes.
- *Bounds.* 500 in Shared and 500 of each person, counted under the tree lock when a query comes into the area. Turning sign-in on may take Shared over it.
- *Audit.* `saved_query.create`, `.update` and `.delete`, with a diff only of what is shared. The delete of a shared one keeps the whole of it, since the row is gone.
- *The day sign-in is turned on.* The local principal's rows lose their owner in the transaction that turns it, under the tree lock; their `etag` goes up by 1.
- *Leavers.* The queries of a disabled user stay. Nobody can see, share or delete them, and no answer counts them. The audit log has an event for each write,
  with who, which uid and when, so whoever reads it can work out how many there are, not what they are.

#### T11-028 — A personal saved query is its owner's alone
**MUST** — Every statement on `saved_queries` MUST name its audience and compare `owner_id` with the viewer, or with null for Shared, as those on
boards do; the restrictive policy `viewer` MUST do it again. To anyone else, administrators too, a personal query MUST answer like a uid that
never was; only a create on its uid says that the uid is taken, and no more. A write that brings a query into an area MUST hold the tree lock, and
for the local principal MUST read the switch under it, so that no query is left in an area that nobody can open. `created_by` MUST NOT change. An `etag` of a deleted
query MUST NOT fit the next one of its uid. The audit log is outside this rule (T11-017).

(`array_to_string` on a nullable `tags` is wrapped with `coalesce` in the real migration.)

The same `<kind>` + `<kind>_versions` pair is used for:
- `lens_templates` (with `entity_type`, `team_id`; `entity_type='edge'` for Edge Lens);
- `lens_overrides` (per entity or team);
- `perspectives` (built-ins seeded, org overrides; `spec` includes the default Segments
  segmentation of [07](../product/07-alerting.md) Table 5.3);
- `journeys`;
- `slos`;
- `alert_rules` (§4.6);
- `contact_points`, `action_definitions` (`notification_templates` is a mutable, audited row instead, §4.6, #628);
- `schematics`;
- `playlists`.

`stars`, `recent_views (org_id, user_id, kind, id, viewed_at)` (kept to 200 per user) and `tags`
are small, unversioned tables.

*#61 subset (2026-11-20, migration 2):*
- `boards` ships without `tags`, `search`, `managed_by` and `incident_open_count`; each is added,
  expand-only, with its feature.
- Integer columns are `bigint` (squawk `prefer-bigint-over-int`), and `board_versions.spec` has no
  `lz4` compression setting, because a vanilla build may lack lz4 (T11-001).
- `stars (org_id, user_id, kind, object_id, created_at)` and `recent_views (org_id, user_id, kind,
  id, viewed_at)`, both keyed by all columns but the timestamp, `kind` limited to `board`.
  `viewed_at` is the client's navigation time when given (clamped to now − 1 day … now + 5 min),
  else `now()`; an upsert keeps the greater time. Recent follows navigation order within one app
  instance (stamps are monotonic per app); across browsers or app instances the order is best effort
  and subject to clock skew; ties on an equal timestamp are broken by the later write; clamped views
  use the server transaction start time (`now()`), best effort.
- Every organisation has a root folder (`uid` `root`, path `/`): seeded with the organisation and
  ensured on its first board.

*#181 subset (2026-11-25, migration 4,
[T24-029](T24-geo-schematic-and-widget-panels.md#t24-029--board-tags-and-compatibility)):*
- `boards` gains `tags text[] NOT NULL DEFAULT '{}'` and `tags_version bigint NOT NULL DEFAULT 0`
  (metadata-only: no table rewrite), and the constraint `boards_tags_max CHECK (cardinality(tags) <=
  16) NOT VALID`; the migration sets `lock_timeout` 5 s and `statement_timeout` 5 min. `search` is
  still not added: the board search is `strpos` on the title and exact tags
  ([T24](T24-geo-schematic-and-widget-panels.md) §6).
- `boards.tags` is a cache of the head version's `spec.tags`, fresh iff `tags_version =
  head_version`. Every head move (`InsertBoard`, `MoveBoardHead`) by a binary at schema 4 or later
  sets both in the same transaction. A head move by an older binary leaves the row stale.
- **Repair on read:** a board list first runs `RepairBoardTags` in its own committed transaction (at
  most 200 stale rows, `FOR UPDATE SKIP LOCKED`, `statement_timeout` 2 s, `lock_timeout` 500 ms, on the
  primary). A failure leaves the rows stale and never fails the list. The list then reads its rows and
  the org's stale count in one statement; stale rows have no tags and never match a tag filter. This
  is not a backfill job (T11-014): it is bounded per request, and stale rows are shown as unknown, not
  hidden.
- **I4 (the next release):** `ALTER TABLE boards VALIDATE CONSTRAINT boards_tags_max` once every
  binary in the window writes at most 16 tags (T11-013).

#### T11-006 — Versions are immutable
**MUST** — A save MUST insert version `n+1` and move `head_version` in one transaction, with an
audit event carrying the RFC 6902 JSON Patch. No version row is ever updated or
deleted; restore MUST create a new head with
`source='restore'`, so history is never rewritten.

- What a save changed MUST be worked out by it and kept in the version's row as facts with the number of their rules ([ADR-0104](../adr/0104-what-changed-in-a-board-is-worked-out-at-the-save.md)).
- Patches aren't kept beside the version. The comparison of any two is worked out on demand: the facts between them, and the JSON Patch.
- Unchanged saves (same `content_hash`) are no-ops.

#### T11-029 — Moves, deletions and returns of boards are recorded
**MUST** — A move of a board to another folder, its deletion and its return MUST write a row of `board_events` in the transaction of the change, beside the audit event. Those end after 13 months and go by `uid`,
which a later board can take; these are kept as long as the board and go by its `id`. So MUST a folder's move to the other area, for each board in it, with one statement, and a folder's deletion for each
live board that goes to the folder around it. A deleted board gets one only on its way to Personal: an event of a move to Shared says that the version was live there. No event is written for a folder moved within its area, for the
deletion of a leaver's area, or when sign-in is turned on. `boards.delete_event` names the deletion that counts; a server that writes none leaves it null. Titles of folders in a
Personal area MUST NOT be kept. A link to a deleted board MUST say which board it was made for (`alert_rule_links.board_gone_id`).

#### T11-030 — Old specs are read in one place
**MUST** — Whatever shows, compares or restores a version MUST read its spec through one function, outside any transaction, as the source may be slow or away; the row of a version, with who, when, the note, the facts and
the hash, MUST stay in the database wherever its spec is. So MUST the spec of the head, which every read of a board joins. A list of versions MUST NOT read a spec but for facts that are missing or of older rules: newest first, at most 4 MiB of text, and only from
the database. What it can't work out within that is absent, and is never written back.

#### T11-031 — What was written in private stays private
**MUST** — *Private* is what is written or done in the Personal area of a person. `private` keeps it with each version and event, and the database MUST set it, not the caller. Nothing in the one area of all before sign-in is private, then or later.
In a board that somebody may open, they MUST see of its history exactly this, and a hidden version MUST answer as a number that was never used:

- *A version* that isn't private, that is their own or the local principal's. Where `private` is null, also one of a board that never was in Personal (`shared_version` is null) or above `shared_version`, and one that could be read when the board left Shared, by the event of that move.
- *A version that was live* when the board came to Shared, by `shared_version`, by the event of that move, or by the `shared_version` in the event of a later move to Personal if the board was `live` then, for everybody: what was deleted in private has a `shared_version` too once its folder was shared, and never was live; and the live version for whoever may open the board. If nothing else shows it, without its note, its source, the file it was imported from and its facts.
- The facts of a version only if the version shows by more than having been live, and the one before shows too: they name what was in that one.
- *An event* that isn't private, or is their own or the local principal's.
- *A deleted board* in Shared, if the event in `delete_event` shows; without one, if its head shows by more than having been live. In one's own area the same.

These conditions MUST be in the `WHERE`, before limits and counts, with the row policies behind them. When a folder goes from a person's Personal area to Shared, the deleted boards in it that not everybody would see there MUST first go to the top of that area, in the same
transaction, without an event and without `shared_version`. Only the area of a leaver, which goes as a whole, takes them along, and nobody but who deleted them finds them. Such a board MUST NOT come back into Shared, and a version that was written in private
and never was live in Shared MUST NOT be restored on a board there, unless the caller says that everybody may see it. The audit log is outside this rule (T11-017).

### 4.4 Entities, views, layout (store for [T12](T12-entity-catalogue.md), T14 (draft))

```sql
CREATE TABLE entity_schema (org_id uuid, version int, spec jsonb, PRIMARY KEY (org_id, version));  -- entity types, identity keys, hierarchy
CREATE TABLE label_mappings (org_id uuid, tenant_binding_id uuid, canonical_key text, signal text,
  label text NOT NULL, PRIMARY KEY (org_id, tenant_binding_id, canonical_key, signal));
CREATE TABLE entity_overrides (org_id uuid, entity_key text,          -- canonical identity string
  display_name text, owner_team_id uuid, tier smallint, runbook_url text, attrs jsonb,
  PRIMARY KEY (org_id, entity_key));
CREATE TABLE entities (org_id uuid, tenant_binding_id uuid, id uuid, kind text, ident text,
  class text, provider text, native_type text, managed bool,          -- 16 Table 16-1 (T12)
  attrs_digest bytea, first_seen timestamptz, last_seen_day date NOT NULL, source text,
  PRIMARY KEY (org_id, last_seen_day, id)) PARTITION BY RANGE (last_seen_day);   -- daily, 30 d (EST-046)
CREATE TABLE entity_edges (org_id uuid, from_id uuid, to_id uuid, rel text, first_seen timestamptz,
  last_seen_day date NOT NULL, PRIMARY KEY (org_id, last_seen_day, from_id, to_id, rel))
  PARTITION BY RANGE (last_seen_day);
CREATE TABLE class_mappings (org_id uuid NOT NULL, provider text NOT NULL, native_type text NOT NULL,
  class text NOT NULL, updated_by uuid NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, provider, native_type));                        -- INF-003 overrides (T12)
CREATE TABLE catalogue_snapshots (org_id uuid, tenant_binding_id uuid, seq bigint, fencing bigint,
  blob bytea, created_at timestamptz, PRIMARY KEY (org_id, tenant_binding_id, seq));   -- zstd, last 3 kept
CREATE TABLE waypoints (org_id uuid, id uuid, owner_user_id uuid,
  visibility text NOT NULL CHECK (visibility IN ('personal','team','org')), team_id uuid,
  name text, context jsonb NOT NULL, camera bytea NOT NULL, scene_ref text, PRIMARY KEY (org_id, id));
CREATE TABLE saved_views (org_id uuid, id uuid, owner_user_id uuid, team_id uuid, shipped bool NOT NULL DEFAULT false,
  surface text, name text, state jsonb NOT NULL, PRIMARY KEY (org_id, id));  -- workbench queries, Explorer columns, alert views
CREATE TABLE layout_positions (org_id uuid, layout_key text,         -- e.g. 'atlas:topology:<perspective>'
  entity_key text, x real, y real, z real, pinned bool NOT NULL DEFAULT false, updated_at timestamptz,
  PRIMARY KEY (org_id, layout_key, entity_key));
CREATE TABLE annotations (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,   -- events on the time axis (INT-031)
  at timestamptz NOT NULL, end_at timestamptz,
  kind text NOT NULL CHECK (kind IN ('deploy', 'config', 'flag', 'annotation')),
  entity_key text, text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 500),
  tags text[] NOT NULL DEFAULT '{}' CHECK (cardinality(tags) <= 16),
  author_kind text NOT NULL CHECK (author_kind IN ('local', 'user', 'service_account')), author_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at IS NULL OR (end_at >= at AND end_at - at <= interval '31 days')),
  PRIMARY KEY (org_id, id));
CREATE INDEX annotations_at ON annotations (org_id, at);
```

- `annotations` (migration 3, #64 Part C, [ADR-0023](../adr/0023-chart-event-markers.md)) is the
  M-UI1 source of `events/1` ([T04](T04-wire-format-and-data-plane.md) §0, §4.3): deploys, config
  and feature flag changes and notes, created and deleted through the annotations API with one
  audit event each (T11-017). It is per organisation; a tenant column later is an expand-only
  change. `entity_key` stays NULL until M-UI3. Unpartitioned (low volume); a range is at most 31
  days, so the list query's lower bound on `at` is exact. RLS as T11-003; `pulsus_app` holds
  SELECT, INSERT and DELETE.

*#181 step 2 (2026-11-25, migration 5,
[T24](T24-geo-schematic-and-widget-panels.md) §5.9 and §6):*
- `annotations` gains `entity jsonb` (nullable; metadata-only, no table rewrite) and the constraint
  `annotations_entity_pair CHECK ((entity_key IS NULL) = (entity IS NULL)) NOT VALID`; the migration
  sets `lock_timeout` 5 s. Every existing row is NULL/NULL. Migration 5 is numbered after #215's
  migration 4.
- `entity_key` is no longer NULL until M-UI3: a create with an entity sets `entity_key` to the
  canonical `EntityId` ([T12-010](T12-entity-catalogue.md#t12-010--stable-identity-64-bit-wire-id))
  and `entity` to `{id, binding, binding_id, kind, ident, attrs}` (the canonical map) in one INSERT;
  a create without one leaves both NULL (an organisation-wide change).
- **Statements** (one each, under RLS on the read-write pool): `ListAnnotations` (the data scope,
  the overlap set, kinds, tags, entities, `orgWideHidden` and the keyset page in one SELECT);
  `CreateAnnotation` (one INSERT after `ScopeCovers`); `DeleteAnnotation` (`DELETE … AND P RETURNING
  …`, the audit event only for a deleted row). The data scope `P` is inside each statement
  ([T12-018](T12-entity-catalogue.md#t12-018--no-hidden-identifier-in-any-response), fail closed).
- **Compatibility** (T11-015): a binary at schema 4 runs on schema 5; it never writes `entity`, and
  its rows read as `entity: null`.
- **I7 (the next release):** `ALTER TABLE annotations VALIDATE CONSTRAINT annotations_entity_pair`
  once every binary in the window writes both columns together (T11-013).

- `entities` and `entity_edges` are partitioned on a **day** column: the precise `last_seen` is
  kept in the in-memory catalogue and the `catalogue_snapshots` blob, and `last_seen_day` is
  advanced at most once per day per row, so a row moves between daily partitions at most once a
  day. Partitions older than 30 days are dropped (EST-046; older history is reconstructed from
  PulsusDB by [T12](T12-entity-catalogue.md)).
- `layout_positions` holds per-org spatial memory for force layouts ([T02](T02-vis-engine.md)).
  Positions are **server-canonical**: the BFF layout job computes and writes them, and browsers
  write only explicit user pins (`layout:write`). T14 (draft) owns and may refine this table,
  including the entity key type (T12 `EntityId`). At 10⁴ entities × a few layouts it stays under
  10⁵ rows per org.
- The shipped alert saved views ("My team's firing", "Unowned SEV1–2", "NoData everywhere",
  "Silenced, expiring < 1 h", ALR-038) are `saved_views` rows with `shipped=true`, seeded by
  provisioning.

### 4.5 Investigations, evidence, incidents (store for T15 (draft), T17 (draft))

```sql
CREATE TABLE org_sequences (org_id uuid, kind text, next bigint NOT NULL,
  PRIMARY KEY (org_id, kind));                  -- kind 'incident': INC-n and its INV-n share n
CREATE TABLE incidents (org_id uuid, id uuid, number bigint NOT NULL, title text, severity text, status text,
  origin_entity_key text, owner_team_id uuid, opened_at timestamptz NOT NULL, acked_at timestamptz,
  acked_by uuid, resolved_at timestamptz, last_activity_at timestamptz,
  investigation_id uuid, root_cause_category text, impact jsonb, postmortem_url text,
  external_refs jsonb,                          -- PagerDuty/Jira/ServiceNow ids, per incident; not built. A ticket per alert group is notify_tickets (§4.6)
  search tsvector,                              -- title, origin, root cause; maintained on write
  PRIMARY KEY (org_id, id), UNIQUE (org_id, number));
CREATE INDEX ON incidents (org_id, owner_team_id, opened_at);
CREATE INDEX ON incidents (org_id, status, last_activity_at) WHERE status <> 'resolved';
CREATE INDEX ON incidents USING gin (search);
CREATE TABLE incident_alerts (org_id uuid, incident_id uuid, rule_id uuid, labels_hash bytea,
  joined_at timestamptz, sticky bool NOT NULL DEFAULT false,      -- human merge/split (ALR-037)
  PRIMARY KEY (org_id, incident_id, rule_id, labels_hash));
CREATE TABLE investigations (org_id uuid, id uuid, number bigint NOT NULL, title text, status text,
  context jsonb, ic_user_id uuid, created_by_kind text, created_by_id uuid,
  root_cause text, postmortem jsonb, PRIMARY KEY (org_id, id), UNIQUE (org_id, number));
CREATE TABLE evidence (org_id uuid, id uuid, investigation_id uuid,
  producer_kind text CHECK (producer_kind IN ('engine','agent','user','external')), producer_id uuid,
  signal text, query text NOT NULL, params jsonb, window_start timestamptz, window_end timestamptz,
  tenant_binding_id uuid, scope_fp bytea NOT NULL,   -- viewer re-check (T10 (draft), AI-018)
  coverage jsonb, result_hash bytea, viewport jsonb, snapshot_ref uuid,  -- artefacts(id), §4.15
  created_at timestamptz, PRIMARY KEY (org_id, id));
CREATE INDEX ON evidence (org_id, investigation_id, created_at);
CREATE TABLE hypotheses (org_id uuid, id uuid, investigation_id uuid, parent_id uuid, text text,
  verdict text, confidence real, producer_kind text, PRIMARY KEY (org_id, id));
CREATE TABLE hypothesis_evidence (org_id uuid, hypothesis_id uuid, evidence_id uuid,
  relation text CHECK (relation IN ('supports','refutes')), PRIMARY KEY (org_id, hypothesis_id, evidence_id));
CREATE TABLE timeline_events (org_id uuid, investigation_id uuid, id uuid, at timestamptz, kind text,
  actor_kind text, actor_id uuid, body jsonb, PRIMARY KEY (org_id, investigation_id, id));
CREATE TABLE participants (org_id uuid, investigation_id uuid, user_id uuid, role text, joined_at timestamptz,
  PRIMARY KEY (org_id, investigation_id, user_id));
CREATE TABLE recordings (org_id uuid, id uuid, investigation_id uuid, artefact_id uuid, bytes bigint,
  started_at timestamptz, ended_at timestamptz, PRIMARY KEY (org_id, id));   -- flight recorder (T17 (draft))
```

**Numbering.** Opening an incident runs `UPDATE org_sequences SET next = next + 1 WHERE org_id = $1
AND kind = 'incident' RETURNING next - 1` in the same transaction as the insert, so `INC-n` is
unique and its investigation is created with the same `n` (`INV-n`, IA-009). Numbers are never
reused; a rolled-back transaction leaves no gap because the counter row update rolls back with it.

*#737, as built:* the grouper numbers a visit's new incidents with one statement, `INSERT INTO
org_sequences … ON CONFLICT (org_id, kind) DO UPDATE SET next = next + n RETURNING next − n`, n the
visit's new incidents, numbered in state order from the first; the row stays locked to COMMIT, so a
concurrent visit waits and a rolled-back visit uses no number up. No migration.

*#678 (migration 29), as built:* the incident grouper's subset (T16 §4.6.1), five new empty tables
with the RLS template; `investigations` and the T15 columns are not built yet.

```sql
CREATE TABLE org_sequences (org_id uuid NOT NULL REFERENCES orgs (id),
  kind text NOT NULL CHECK (kind IN ('incident')), next bigint NOT NULL CHECK (next >= 1), PRIMARY KEY (org_id, kind));
CREATE TABLE incidents (org_id uuid NOT NULL REFERENCES orgs (id), id uuid NOT NULL,
  number bigint NOT NULL CHECK (number >= 1), title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  severity text NOT NULL CHECK (severity IN ('SEV1','SEV2','SEV3','SEV4')),
  status text NOT NULL CHECK (status IN ('open','resolved')), owner_team_id uuid,
  opened_at timestamptz NOT NULL, last_onset_at timestamptz NOT NULL,   -- min / max member onset
  last_activity_at timestamptz NOT NULL, resolved_at timestamptz,
  CHECK ((status = 'resolved') = (resolved_at IS NOT NULL)),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, number));
CREATE INDEX incidents_team_opened ON incidents (org_id, owner_team_id, opened_at);
CREATE INDEX incidents_open ON incidents (org_id, last_activity_at) WHERE status = 'open';
CREATE INDEX incidents_resolved ON incidents (org_id, resolved_at) WHERE status = 'resolved';
CREATE TABLE incident_alerts (org_id uuid NOT NULL, incident_id uuid NOT NULL, rule_id uuid NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8),
  entity_key text CHECK (entity_key <> ''),    -- the alert's entity_id label; null = none
  joined_at timestamptz NOT NULL, last_enter_at timestamptz NOT NULL,  -- newest Enter applied
  active boolean NOT NULL, left_at timestamptz, sticky boolean NOT NULL DEFAULT false,
  CHECK (active = (left_at IS NULL)), PRIMARY KEY (org_id, incident_id, rule_id, labels_hash),
  FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));
CREATE INDEX incident_alerts_entity ON incident_alerts (org_id, entity_key, incident_id) WHERE entity_key IS NOT NULL;
CREATE INDEX incident_alerts_active ON incident_alerts (org_id, rule_id) WHERE active;
CREATE TABLE incident_grouper_state (org_id uuid PRIMARY KEY REFERENCES orgs (id),
  after_id bigint NOT NULL CHECK (after_id >= 0), cursor_at timestamptz,  -- outbox cursor, its event time
  watermark timestamptz,      -- null: nothing settled
  fencing bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),  -- the first visit
  updated_at timestamptz NOT NULL,   -- the last visit
  failed_at timestamptz,      -- set by the outbox prune at its hard cap; cleared by the recovery
  gap_until timestamptz);     -- history before it may be incomplete
CREATE TABLE incident_grouper_pending (org_id uuid NOT NULL, event_id bigint NOT NULL,
  at timestamptz NOT NULL, rule_id uuid NOT NULL, labels_hash bytea NOT NULL, body jsonb NOT NULL,
  PRIMARY KEY (org_id, event_id));   -- events held until the watermark passes them
```

`pulsus_app` holds `SELECT, INSERT, UPDATE` on the first four and `SELECT, INSERT, DELETE` on
`incident_grouper_pending`. Numbering as built is an upsert (`INSERT … VALUES (org, 'incident', 2)
ON CONFLICT DO UPDATE SET next = next + 1 RETURNING next − 1`) in the grouper's fenced transaction,
in the order it opens incidents. The outbox prune is bounded by `incident_grouper_state.after_id`
(§4.6, `alert_events`). A schema-28 binary serves schema 29 (it never touches the tables; its prune
ignores the cursor, harmless within the 7-day keep); no Down section (T11-012).

*#694 (migration 33, [ADR-0080](../adr/0080-incident-groups-wait-for-the-grouper.md)), routing by
incident:*

```sql
ALTER TABLE incident_grouper_state ADD COLUMN frontier timestamptz;  -- the evaluator's frontier last used (exclusive)
CREATE TABLE incident_routes (org_id uuid NOT NULL, incident_id uuid NOT NULL,
  ref text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 200), group_key text NOT NULL,
  created_at timestamptz NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, incident_id, ref),
  FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));  -- one group per incident and reference
CREATE TABLE incident_route_fallbacks (org_id uuid NOT NULL, rule_id uuid NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8), starts_at timestamptz NOT NULL,
  ref text NOT NULL, group_key text NOT NULL, created_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, rule_id, labels_hash, starts_at, ref));  -- an episode in its rule's fallback group
CREATE INDEX incident_route_fallbacks_created ON incident_route_fallbacks (org_id, created_at);
```

Both tables carry the RLS template. `pulsus_app` holds `SELECT, INSERT` on `incident_routes` (the
dispatcher records a key once, `ON CONFLICT DO NOTHING`) and `SELECT, INSERT, DELETE` on
`incident_route_fallbacks` (pruned after 7 days with the outbox). The grouper persists the frontier
it used and keeps `alert_instances.incident_id` on the incident each alert is active in. A
schema-32 binary serves schema 33 (it reads and writes none of it); no Down section (T11-012).

*#695 part 1 (migration 34), the incident API ([T16](T16-alert-evaluator.md) §4.15, §4.6.1):*

```sql
ALTER TABLE incidents ADD COLUMN acked_at timestamptz, ADD COLUMN acked_by uuid,   -- the incident's ack (no member's)
  ADD COLUMN unacked_at timestamptz, ADD COLUMN resolved_by uuid;                  -- the last unack; a human resolve's actor
-- pulsus_incident_resolve_guard(), invoker: BEFORE UPDATE ON incidents keeps status 'resolved',
-- resolved_at and resolved_by once resolved_by is set; BEFORE INSERT OR UPDATE ON incident_alerts
-- skips the insert of, and keeps unchanged (also not moved out or in), a member of such an incident.
-- pulsus_incident_feed_notify(), invoker: AFTER INSERT, and AFTER UPDATE WHEN (OLD.* IS DISTINCT
-- FROM NEW.*), on both tables: 'org:incident id' on dash_incident_feed; a member inserted or
-- changing active also 'org:rule:labels_hash hex' on dash_alert_feed.
```

Metadata only (four nullable columns, two functions, six triggers), no new grant. A human resolve
ends the active members, then sets `status`, `resolved_at`, `resolved_by` and `last_activity_at` in
one organisation-bound transaction that first takes the grouper's state row `FOR SHARE`; from
then on the guard keeps the incident and its members as the resolve left them, against any writer
(a previous release's grouper included). The grouper's upsert clears the ack when it reopens a
stored-resolved incident (`CASE WHEN incidents.status = 'resolved' AND excluded.status = 'open'`),
and `ClearIncidentAcks` clears it for a reopen within one visit. The follow-up index
`incident_alerts_member_active (org_id, rule_id, labels_hash) WHERE active` (built concurrently by
`migrate`, T11-013) serves the feed rows' incident. A schema-33 binary serves schema 34: it never
reads the new columns, its writes fire the notifies, and the guard keeps a human resolve; no Down
section (T11-012; the reverse drops the triggers, the functions, the index and the columns).

*#693 part 1 (migration 35, [ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md)),
origins and merges ([T16](T16-alert-evaluator.md) §4.6.2):*

```sql
ALTER TABLE incidents ADD COLUMN merged_into uuid, ADD COLUMN origin_unit text,   -- the survivor (one hop); the latest origin
  ADD COLUMN origin_entity_key text, ADD COLUMN origin_explained text[], ADD COLUMN origin_at timestamptz;
ALTER TABLE incidents ADD CONSTRAINT incidents_merged_into
  FOREIGN KEY (org_id, merged_into) REFERENCES incidents (org_id, id) NOT VALID;
ALTER TABLE incidents ADD CONSTRAINT incidents_origin CHECK (
  (origin_unit IS NULL) = (origin_at IS NULL)
  AND (origin_unit IS NULL OR char_length(origin_unit) BETWEEN 1 AND 200)
  AND (origin_explained IS NULL OR cardinality(origin_explained) <= 500)
  AND (merged_into IS NULL OR (status = 'resolved' AND merged_into <> id))) NOT VALID;
ALTER TABLE incident_alerts ADD COLUMN role text NOT NULL DEFAULT 'none';          -- origin, victim, none
ALTER TABLE incident_alerts ADD CONSTRAINT incident_alerts_role CHECK (role IN ('origin', 'victim', 'none')) NOT VALID;
CREATE TABLE incident_origin_results (org_id uuid NOT NULL, id bigint GENERATED ALWAYS AS IDENTITY,
  incident_id uuid NOT NULL, unit text NOT NULL CHECK (char_length(unit) BETWEEN 1 AND 200),
  entity_key text CHECK (entity_key <> '' AND char_length(entity_key) <= 256),
  explained text[] NOT NULL CHECK (cardinality(explained) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  at timestamptz,                                    -- the event time, set once by the grouper's first read
  PRIMARY KEY (org_id, id), FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));
-- pulsus_incident_resolve_guard() replaced: an incident is frozen once resolved_by or merged_into
-- is set; an update of a frozen incident keeps status, resolved_at, resolved_by and its merge
-- (merged_into re-pointed, never cleared), and a merged one its ack (acked_at, acked_by: a previous
-- release's reopen and ack clearing never clear it); a member of a frozen incident is skipped on insert and
-- kept unchanged on update (also not moved out or in).
```

Metadata, one new empty table and one function replaced: nullable columns, a constant default and
`NOT VALID` constraints, validated by the next release (T11-013). The results table carries the RLS
template; `pulsus_app` holds `SELECT, INSERT, DELETE` and `UPDATE (at)` on it (T15 inserts on any
replica; the grouper stamps, folds and deletes in its fenced visit). The grouper writes a merge's
members before it sets `merged_into`, then `RepointMerged` (`UPDATE incidents SET merged_into =
into WHERE merged_into = from`, per merge in fold order) keeps every `merged_into` one hop to an
unmerged incident. The follow-up index `incidents_merged (org_id, merged_into) WHERE merged_into IS
NOT NULL` is built concurrently by `migrate` (T11-013). A schema-34 binary serves schema 35 (T11-015):
it never reads the results (they wait), its upserts list their columns (the role and the origin
stay), and the guard keeps a merged incident resolved and merged against its re-entry; no Down
section (T11-012; the reverse drops the table, the columns, the constraints and the index and
restores migration 34's guard).

*#706 (migration 36, [ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md)),
stage-1 run records and the clear ([T15](T15-ai-rca-engine.md) §4.2, [T16](T16-alert-evaluator.md) §4.6.2):*

```sql
CREATE TABLE incident_origin_runs (org_id uuid NOT NULL, incident_id uuid NOT NULL,   -- one row per incident
  inputs_hash bytea NOT NULL CHECK (octet_length(inputs_hash) = 32),
  engine_version text NOT NULL CHECK (char_length(engine_version) BETWEEN 1 AND 32),
  degraded boolean NOT NULL,
  unit text CHECK (char_length(unit) BETWEEN 1 AND 200),                              -- null: no candidate
  fencing bigint NOT NULL,
  ran_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, incident_id), FOREIGN KEY (org_id, incident_id) REFERENCES incidents (org_id, id));
ALTER TABLE incident_origin_results ADD COLUMN onset timestamptz,                    -- the origin episode's start
  DROP CONSTRAINT incident_origin_results_unit_check,
  ADD CONSTRAINT incident_origin_results_unit CHECK (char_length(unit) <= 200
    AND (unit <> '' OR (entity_key IS NULL AND cardinality(explained) = 0))) NOT VALID;  -- a clear: unit ''
```

Metadata and one new empty table: a nullable column and a `NOT VALID` constraint (validated by the
next release, T11-013). The run records carry the RLS template; `pulsus_app` holds `SELECT,
INSERT, UPDATE, DELETE` on them (the leader's stage-1 runner upserts one per run in its fenced
transaction; the grouper's recovery deletes them all). A run record's composite foreign key keeps it
in its incident's organisation. A schema-35 binary serves schema 36 (T11-015): it never reads the
run records, deletes a clear as undecodable and folds a result without the onset check; this
release's next run writes the clear again. No Down section (T11-012; the reverse drops the table and
the column and restores migration 35's unit CHECK).

### 4.6 Alerting configuration and live state (store for [T16](T16-alert-evaluator.md))

```sql
CREATE TABLE alert_rules (org_id uuid, id uuid, uid text, folder_id uuid, owner_team_id uuid,
  owner_sa_id uuid NOT NULL,                  -- evaluation identity (T10 (draft))
  title text NOT NULL,                        -- cache of the head spec's title (list and search, ALR-102)
  kind text, head_version int, etag bigint, paused bool, managed_by text, shard smallint NOT NULL,
  last_eval_at timestamptz, last_eval_status text,   -- missed-evaluation watchdog (T16 §4.2)
  eval_epoch bigint NOT NULL DEFAULT 0,       -- migration 28 (#682): moved by a restore; a tick's mark
                                              -- moves only at the epoch it read (T16 §4.17 Restore)
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE INDEX ON alert_rules (shard, org_id);  -- shard = xxh3(id) mod 256; the leader loads rules via rules_for_eval() (below)
CREATE TABLE alert_rule_versions (org_id uuid, rule_id uuid, version int, spec jsonb, schema_version int,
  content_hash bytea, author_kind text, author_id uuid, source text, created_at timestamptz,
  author_name text CHECK (author_name IS NULL OR char_length(author_name) BETWEEN 1 AND 200),  -- #530, migration 24
  PRIMARY KEY (org_id, rule_id, version));
-- Every rule write appends one audit event: alert_rule.create, .update, .delete, .pause, .resume,
-- .detach, .pin, .resync, and an import's alert_rule.import.create, .import.update and
-- .import.restore (#682; versions with source 'import'). A restore brings a deleted rule back
-- under its id (uids stay unique, deleted rules included): version n+1, paused, a new pause span,
-- eval_epoch + 1; its instance rows are kept.
-- spec: the canonical JSON of T16 §5.3 AlertRuleSpec (camelCase), schema_version 1 (#524 Part A),
-- or 2 when a query has scrapeMs (#888, T11-001);
-- links are optional (ADR-0069): absent or [] is a standalone rule. Panels never hold rules.
-- queries[].text is the raw query and vars, rate, planStepMs its planning inputs (ADR-0021,
-- T16 §4.2), scrapeMs (#888) the data interval of its rate window (absent = 15 s): a rule created
-- from a panel stores the panel's planning step in planStepMs; a rule
-- written by hand omits it and plans with its evaluation interval.
-- Derived from the head spec's links (T16 §4.17): rewritten by every rule save, and link_state
-- recomputed by every board create, save, delete and restore in the same transaction (T16-032),
-- each writer under its boards' link locks (#579). checked_board_version and checked_board_deleted
-- (migration 27) are the board head the row was computed from ((0, false) for a missing board, null
-- while unverified); the link sweeper recomputes every row whose checked head is not its board's
-- committed head (a row the previous release wrote, a board it saved or deleted).
CREATE TABLE alert_rule_links (org_id uuid, rule_id uuid, board_uid text, panel_id text,
  refs text[] NOT NULL, origin bool NOT NULL,
  source_board_version bigint NOT NULL, source_query_hash bytea NOT NULL,
  rule_query_hash bytea NOT NULL, panel_query_hash bytea,          -- null when unverified or unlinked
  link_state text NOT NULL DEFAULT 'unverified'                     -- unverified: saved, not yet checked
    CHECK (link_state IN ('unverified','inSync','drifted','unlinked')),
  drift text CHECK (drift IN ('panel','rule','both')),
  unlinked_reason text CHECK (unlinked_reason IN ('boardDeleted','panelRemoved','refRemoved','boardMissing')),
  checked_at timestamptz,                                           -- null while unverified; display only
  checked_board_version bigint CHECK (checked_board_version >= 0),  -- migration 27 (#579)
  checked_board_deleted bool,
  board_gone boolean NOT NULL DEFAULT false,                        -- migration 52: made for a board that is deleted
  CHECK ((checked_board_version IS NULL) = (checked_board_deleted IS NULL)),
  CHECK ((link_state = 'drifted') = (drift IS NOT NULL)),
  CHECK ((link_state = 'unlinked') = (unlinked_reason IS NOT NULL)),
  CHECK ((link_state IN ('inSync','drifted')) = (panel_query_hash IS NOT NULL)),
  CHECK ((link_state = 'unverified') = (checked_at IS NULL)),
  PRIMARY KEY (org_id, rule_id, board_uid, panel_id));
CREATE INDEX ON alert_rule_links (org_id, board_uid);              -- board save and overlays read
CREATE INDEX ON alert_rule_links (org_id, link_state) WHERE link_state <> 'inSync';   -- list facets
-- A rule create's Idempotency-Key (#629, T16 §5.1): live for 24 h; a create with the key and the
-- same spec hash answers the stored 201 answer verbatim, another hash is refused. Claimed before the rule's insert
-- in the create's transaction, hence the deferred foreign key; expired rows are replaced by a
-- claim and pruned (at most 100) by each keyed create.
CREATE TABLE alert_rule_idempotency (org_id uuid, idem_key text NOT NULL,   -- 1-255 chars U+0021-U+007E
  request_hash bytea NOT NULL,                                     -- SHA-256 of the canonical spec
  rule_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  rule_uid text, etag bigint, response bytea,                      -- the create's 201 answer, replayed verbatim;
                                                                   -- null only inside the claiming transaction
  PRIMARY KEY (org_id, idem_key),
  FOREIGN KEY (org_id, rule_id) REFERENCES alert_rules (org_id, id) DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX ON alert_rule_idempotency (org_id, created_at);       -- pruning
-- A rules/batch's Idempotency-Key (#527, T16 §5.1): as alert_rule_idempotency, for 1 to 8 rules
-- created all or none. A key is live in at most one of the two tables: every keyed create and
-- batch takes pg_advisory_xact_lock(org, key) before it reads either, and refuses a key the other
-- holds live. Pruned (at most 100 expired rows of each table) by each keyed create or batch.
CREATE TABLE alert_rule_batch_idempotency (org_id uuid, idem_key text NOT NULL,  -- 1-255 chars U+0021-U+007E
  request_hash bytea NOT NULL,             -- SHA-256 of "batch\n[" ‖ canonical specs joined by "," ‖ "]"
  created_at timestamptz NOT NULL DEFAULT now(),
  rule_uids text[], response bytea,        -- 1-8 uids in request order and the 201 body, replayed verbatim;
                                           -- null together, only inside the claiming transaction
  PRIMARY KEY (org_id, idem_key));
CREATE INDEX ON alert_rule_batch_idempotency (org_id, created_at); -- pruning
CREATE TABLE rule_routes (org_id uuid NOT NULL REFERENCES orgs (id), rule_id uuid NOT NULL,   -- #635, migration 39
  route_id text NOT NULL, seen_at timestamptz NOT NULL,           -- derived at placement; drives "Used by"
  PRIMARY KEY (org_id, rule_id, route_id));
CREATE INDEX rule_routes_route ON rule_routes (org_id, route_id);

CREATE TABLE alert_instances (org_id uuid, rule_id uuid, labels_hash bytea, labels jsonb NOT NULL,
  entity_id uuid, state text NOT NULL, state_since timestamptz NOT NULL, active_at timestamptz,
  last_eval_at timestamptz, last_value double precision, fired_at timestamptz, resolved_at timestamptz,
  flags smallint NOT NULL DEFAULT 0,          -- bit 0 acked, 1 silenced, 2 maintenance, 3 flapping, 4 stale
  acked_by uuid, acked_at timestamptz, flap_ring timestamptz[], incident_id uuid, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rule_id, labels_hash))
  WITH (fillfactor = 70);                     -- HOT updates each checkpoint

CREATE TABLE contact_points (org_id uuid, id uuid, uid text, name text, integrations jsonb,  -- secrets as {"ref": uuid}
  delivery jsonb NOT NULL,                    -- retries 5, timeout 10 s, send_resolved (rate limit later)
  is_default bool NOT NULL DEFAULT false, is_fallback bool NOT NULL DEFAULT false, version bigint,
  managed_by text, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz,
  templates jsonb,                             -- #573: {"title"?, "text"?} overrides; NULL = defaults
  PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE TABLE notification_policies (org_id uuid, version int, tree jsonb NOT NULL, created_by uuid,
  created_at timestamptz, PRIMARY KEY (org_id, version));   -- whole tree versioned, like Alertmanager
-- Inhibition rules are part of notification_policies.tree (inhibitRules, #635): no table of their own.
CREATE TABLE notification_templates (org_id uuid NOT NULL REFERENCES orgs (id),   -- #628, migration 32
  name text NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'),
  id uuid NOT NULL,                            -- new on each create: with version, the ETag and the render cache's key
  body text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 65536),
  version bigint NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, name), UNIQUE (org_id, id));
CREATE TABLE escalation_chains (org_id uuid, id uuid, name text, steps jsonb NOT NULL,     -- [{receiver, after, until_ack}]
  PRIMARY KEY (org_id, id));
CREATE TABLE escalation_timers (org_id uuid, incident_id uuid, chain_id uuid, step smallint,
  due_at timestamptz NOT NULL, fencing bigint, PRIMARY KEY (org_id, incident_id, chain_id));
CREATE TABLE silences (org_id uuid, id uuid, uid text NOT NULL, etag bigint NOT NULL DEFAULT 1,   -- migration 53, ADR-0098
  scope jsonb NOT NULL, schedule jsonb NOT NULL,            -- as sent
  alert_keys bytea[] NOT NULL DEFAULT '{}',                 -- the alerts of the scope: rule id ‖ labels hash
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500), last_end timestamptz NOT NULL,
  created_at timestamptz NOT NULL, created_by_kind text NOT NULL, created_by uuid,
  updated_at timestamptz NOT NULL, updated_by_kind text NOT NULL, updated_by uuid,
  ended_at timestamptz, ended_by_kind text, ended_by uuid,  -- the whole of it, by hand
  wake_pending boolean NOT NULL DEFAULT false, PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE INDEX silences_last_end ON silences (org_id, last_end);
CREATE INDEX silences_wake ON silences (org_id) WHERE wake_pending;
CREATE TABLE silence_windows (org_id uuid, silence_id uuid, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  planned_end timestamptz, ended_by_kind text, ended_by uuid,   -- set on a window ended by hand: the end it would have had
  PRIMARY KEY (org_id, silence_id, starts_at));                 -- foreign key to silences, ON DELETE CASCADE
CREATE INDEX silence_windows_ends ON silence_windows (org_id, ends_at);
CREATE TABLE silenced_alerts (org_id uuid, rule_id uuid, labels_hash bytea, starts_at timestamptz, state text,   -- what people see
  silence_id uuid, muted_from timestamptz, muted_to timestamptz,
  PRIMARY KEY (org_id, rule_id, labels_hash, silence_id, starts_at, state, muted_from));
-- silenced_alerts and silences aren't partitioned: the daily prune deletes marks that ended before the floor of 'alert_history', then silences
-- whose last window ended before it and that no mark names
CREATE TABLE rule_eval_stats (org_id uuid, rclass smallint NOT NULL, hour timestamptz NOT NULL, rule_id uuid,
  evals int, errors int, missed int, missed_ticks timestamptz[], dur_p50_ms int, dur_max_ms int,
  PRIMARY KEY (org_id, rclass, hour, rule_id)) PARTITION BY LIST (rclass);   -- domain 'eval_health', 30 d, daily
CREATE TABLE noise_reports (org_id uuid, team_id uuid, month date, report jsonb NOT NULL,
  generated_at timestamptz, PRIMARY KEY (org_id, team_id, month));           -- ALR-082 (M-UI5)

-- Coordination (shape from the T06 lease primitive; DDL here; ADR-0073)
CREATE TABLE job_leases (job_key text PRIMARY KEY, holder uuid NOT NULL, fencing bigint NOT NULL,
  acquired_at timestamptz NOT NULL, renewed_at timestamptz NOT NULL, expires_at timestamptz NOT NULL);
-- later columns: vacant_since (migration 19); successor uuid, handoff_until timestamptz and the
-- trigger job_leases_handoff_bar (migration 38, #593)
-- seeded by the migration: 'alerting/leader' and 'alerting/watchdog' with the nil holder, fencing 0
-- and '-infinity' times; sharded evaluation (ADR-0073 §12) adds rows 'alerting/eval/<k>', no table
CREATE TABLE members (instance uuid PRIMARY KEY, name text NOT NULL, roles text[] NOT NULL,
  version text NOT NULL, started_at timestamptz NOT NULL, heartbeat timestamptz NOT NULL,
  stats jsonb);                                -- leader: last tick stats; all: PulsusDB reachability
                                               -- live = heartbeat > now() - 15 s; rows of dead
                                               -- instances are deleted after 1 h

CREATE TABLE alert_events (org_id uuid, id bigint GENERATED ALWAYS AS IDENTITY, rule_id uuid, labels_hash bytea,
  kind text NOT NULL,                          -- transition | flag | heartbeat | meta
  idem_key bytea NOT NULL,                     -- ADR-0073 §4; inserted ON CONFLICT DO NOTHING
  fencing bigint,                              -- the leader's or watchdog's token; null for human flag rows
  body jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz, PRIMARY KEY (org_id, id), UNIQUE (org_id, idem_key));  -- outbox, pruned after 7 d (T16 §4.8; bounded by the grouper's cursor, below)
CREATE INDEX alert_events_pending ON alert_events (org_id, rule_id, id) WHERE consumed_at IS NULL;  -- #601
-- alert_events.visible_at timestamptz (#601): the evaluator's pre-COMMIT stamp (ADR-0076)
CREATE TABLE delivery_jobs (org_id uuid, id uuid, idem_key bytea NOT NULL, due_at timestamptz NOT NULL,
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL, integration_idx smallint NOT NULL,
  kind text NOT NULL,                          -- notification | test
  attempt bigint NOT NULL DEFAULT 0,           -- sends started (marks written, ADR-0074)
  max_attempts bigint NOT NULL, lost_resends bigint NOT NULL DEFAULT 0, timeout_ms bigint NOT NULL,
  unknown_pending bool NOT NULL DEFAULT false, -- an unknown outcome converted, not yet decided
  expires_at timestamptz NOT NULL,             -- the delivery lifetime
  body bytea, body_hash bytea,                 -- rendered once, sent byte-identical
  template_fallback text,                      -- #573: the override that fell back for the stored body
  claimed_by uuid, claim_token bigint NOT NULL DEFAULT 0,
  claim_expires_at timestamptz, status text NOT NULL DEFAULT 'pending', done_at timestamptz,
  last_error text, fencing bigint NOT NULL, payload jsonb NOT NULL,
  PRIMARY KEY (org_id, id), UNIQUE (org_id, idem_key));             -- claimed FOR UPDATE SKIP LOCKED (T16-038)
CREATE INDEX ON delivery_jobs (org_id, due_at) WHERE done_at IS NULL;
-- the dispatcher (#601, ADR-0076): one route and one group per rule until #575
CREATE TABLE notify_route_state (org_id uuid PRIMARY KEY, revision bigint NOT NULL);
CREATE TABLE dispatch_state (org_id uuid PRIMARY KEY, enabled_at timestamptz NOT NULL);
CREATE TABLE notify_groups (org_id uuid, group_hash bytea, route_id text NOT NULL, group_key text NOT NULL,
  rule_id uuid NOT NULL, next_flush_at timestamptz NOT NULL, cutoff_event_id bigint,
  receiver uuid, notify_revision bigint, route_revision bigint,   -- as of the last decision
  created_at timestamptz NOT NULL, fencing bigint NOT NULL, PRIMARY KEY (org_id, group_hash));
CREATE TABLE notify_alerts (org_id uuid, group_hash bytea, alert_key bytea, starts_at timestamptz,  -- episodes
  state text NOT NULL,                         -- firing | nodata | error
  rule_id uuid NOT NULL, labels jsonb NOT NULL, ends_at timestamptz, event_id bigint NOT NULL,
  origin timestamptz NOT NULL,                 -- the opening event's coalesce(visible_at, created_at)
  PRIMARY KEY (org_id, group_hash, alert_key, starts_at));
CREATE TABLE nflog_lineages (org_id uuid, id uuid, receiver uuid NOT NULL, group_hash bytea NOT NULL,
  last_seq bigint NOT NULL, closed_at timestamptz, PRIMARY KEY (org_id, id));  -- one open per (receiver, group)
CREATE TABLE nflog (org_id uuid, lineage_id uuid, seq bigint, idem_key bytea NOT NULL,
  route_id text NOT NULL, group_key text NOT NULL, firing jsonb NOT NULL, resolved jsonb NOT NULL,
  firing_set_hash bytea NOT NULL, resolved_set_hash bytea NOT NULL, reason text NOT NULL,
  jobs bigint NOT NULL, window_start timestamptz NOT NULL, sent_at timestamptz NOT NULL, fence bigint NOT NULL,
  PRIMARY KEY (org_id, lineage_id, seq), UNIQUE (org_id, idem_key));
```

**Ends that nobody saw** (migration 56, [T16](T16-alert-evaluator.md) T16-003): `notify_alerts.unseen text`, NULL but on a copy that ended since its alert's data stopped: `open` while what it opened outside
waits for somebody to see it fine, `back` once it fires again, `fine` once it was seen so, until that is told. Expand only, metadata only.

**Silences** (migration 53, [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md)): the three tables above, under the RLS template.
Windows are exact instants, so "active" is `starts_at <= t AND ends_at > t` on the database's clock. The statements never rewrite or delete a
window with a `planned_end`. A save takes the advisory lock `pulsus.silences:<org>` alone, a deadline shares it. Also `notify_alerts.muted_by` and
`unmuted_at`; `notify_groups.look_at`, `muted_by` and `regular_at`; `delivery_jobs.after_mute`; the reason `unmuted` and the digest cause `after_mute`. The
follow-up step (T11-013) builds `notify_alerts_open`, `notify_groups_look` and `delivery_jobs_claim` and validates the two CHECKs. The claim takes the jobs without `after_mute` first, each kind by that index. Quiet hours are part
of the policy's `tree`, not a table.

**#572 subset** (migration 11, [ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md)):
`contact_points` and `delivery_jobs` as above, with the CHECKs of the migration (`uid`, `name`
length, `max_attempts` 1 to 11, `timeout_ms` 1000 to 30000, body at most 4 MiB, `status`
`pending`, `delivered`, `failed` or `expired` with `done_at` set exactly when finished) and the
partial unique index `contact_points_default`. `alerting_org_ids()` is the delivery workers' list
of organisations. It is a `SECURITY DEFINER` function that returns ids only, gated like
`rules_for_eval` by `pulsus.rules_for_eval` around its one read of `orgs`. Claims and every other
statement run in organisation-bound transactions. `nflog` comes with the dispatcher (#601).

**#573 templates** (migration 15): `contact_points.templates jsonb` (the title and text
overrides, canonical `{"title"?, "text"?}`, NULL for the defaults), `delivery_jobs.template_fallback
text` (the code of the override that fell back to its default for the stored body, set with the
body) and `notification_deliveries.template_fallback text` (copied from the job on every row's
insert by the invoker trigger `notification_deliveries_template_fallback`, so a schema-14 writer's
rows carry it too). Three nullable columns without a default: metadata only, no rewrite, no new grant
(T11-012); a schema-14 binary ignores them and leaves them NULL. The template library
(`notification_templates`) is #628, migration 32 below.

**#593 PulsusDB-partition yield** (migration 38, ADR-0073 §8, [T16](T16-alert-evaluator.md) §4.2):
`job_leases.successor uuid` and `handoff_until timestamptz` (a yielding leader's named successor and
the end of its handoff; the yield statement vacates the row and sets both, an acquisition clears
them). The trigger `job_leases_handoff_bar` (`BEFORE UPDATE`, plpgsql) skips an update that
changes `holder` or `fencing` while `handoff_until > now()` unless it makes the successor the
holder, so every binary's acquire obeys the handoff (a schema-37 acquire updates no row and reads
as not acquired, without an error); renewals, releases and the vacancy stamp apply. Metadata only
(T11-012), no Down section.

**#577 pipeline watchdog** (migration 19, [ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md)):
`job_leases.vacant_since timestamptz` (when `alerting/leader` became vacant: a graceful release
stamps its `now()`, the watchdog's first observation of an expired lease `expires_at`, or `now()`
for a lease never held or released by an older binary; a stamp older than `acquired_at` is
stale); `dispatch_state.flush_stamp_capable boolean`, `flush_progress_at timestamptz`,
`flush_progress_token bigint` (the dispatcher's capability, written with its term's token at its
first fenced write per organisation in a term, and its progress stamp). Six new tables with the
RLS template and `SELECT, INSERT, UPDATE, DELETE` for `pulsus_app`: `pipeline_alerts (org_id,
kind, subject, episode)` (the six kinds, a refire is a new episode, `state` firing or resolved, `since`, `clear_since`, `resolved_at`,
`detail jsonb`); `pipeline_notify_state (org_id)` (`attempted_at`, `checked_at`, `fallback_uid`, `blocked`
`no_fallback` or `no_destination`; its row lock admits one watchdog per organisation);
`pipeline_lanes (org_id, fallback_uid, fallback_generation, integration_uid)` (`retired`, `lineage_id`, `seq NOT NULL
DEFAULT 0`, `first_key`, the outstanding `job_id` and `job_members`, the trigger's copy
`job_outcome`, `job_done_at` and `job_unknown`, `last_sent_at`; partial index `pipeline_lanes_job (org_id,
job_id) WHERE job_id IS NOT NULL`); `pipeline_member_sent (org_id, fallback_uid, fallback_generation,
integration_uid, kind, subject, episode)` (`sent_state` firing, maybe_firing or resolved, `delivered_at`); `pipeline_integration_health (org_id,
contact_point_id, integration_uid)` (`consecutive_failures`; migration 43: `last_failed`, `last_failed_at`, `last_failed_kind`,
`last_failed_class`, `last_failed_status`, `last_failed_reason`); `pipeline_integration_outcomes
(org_id, job_id)` (`contact_point_id`, `integration_uid`, `at`, `outcome` delivered or failed; 16
minutes kept). The invoker trigger `delivery_jobs_integration_outcome` (`AFTER UPDATE OF status`
when a `notification` job leaves `pending`) logs the outcome once (`delivered`; `failed` at any
attempt count; `expired` after a send as `failed`; an unsent expiry nothing), moves the run only
when it logged, and copies every terminal status to the job's lane (`job_unknown` also when a
delivered meta webhook body carries fewer alerts than the payload, or cannot be read). Migration 43
(#765, T16-016) adds the delivery record to it: `notification_hour_counts (org_id, contact_point_id, hour,
integration_uid)` (`sent`, `failed`; the RLS template; 8 days kept), one count per finished notification in
the hour of `done_at`, an unsent expiry as failed, a superseded one and a paused rule's expiry as nothing;
the integration's latest failure; and `last_failed`, which an edit of the contact point leaves alone (or clears, when 7 days old or another kind's). The
health row is locked before the hour's row. `contact_points.counts_since` (default `now()`, stable: metadata
only) is when the counts begin. A schema-42 binary's workers fire it too. Nullable column adds and new
tables: metadata only (T11-012); a schema-18 binary never reads the columns and its workers fire
the trigger. migrate's follow-up step (T11-013) builds `contact_points_fallback`, `UNIQUE (org_id)
WHERE is_fallback AND deleted_at IS NULL`, concurrently; the contact-point API also checks it under
the advisory lock `hashtextextended('pulsus.cpflags:' ‖ org, 0)`. `contact_points.fallback_generation`
(constant default 0) is moved on by the trigger `contact_points_fallback_generation` each time the
row becomes the fallback; the definer `pipeline_org_ids()` lists the organisations attempted longest
ago first (`attempted_at`, stamped and committed before each visit), under the policy `pipeline_order` on `pipeline_notify_state` (`TO pulsus_owner` while
`pulsus.rules_for_eval` is on).

Migration 45 (#757, [ADR-0088](../adr/0088-a-tickets-create-is-stamped-before-it-is-sent.md)) adds `notify_tickets (org_id,
ticket_key bytea, contact_point_id, integration_uid, external_id, external_key, create_at, closed_at, updated_at)`, key
`(org_id, ticket_key)`, under the RLS template: each alert group's ticket at a receiver that makes the id itself. `ticket_key`
is a SHA-256 of the contact point, the incident key and the site; `create_at` is stamped with the mark of every attempt that may
create. The delivery workers write it. The daily prune deletes a row 30 days after `closed_at`, or 400 days after
`updated_at`.

**#645 heartbeat** (migration 21, [ADR-0079](../adr/0079-heartbeat-synthetic-tick-outside-the-groups.md)):
`contact_points.is_heartbeat boolean NOT NULL DEFAULT false` (the organisation's heartbeat point;
CHECK `contact_points_heartbeat_not_fallback` `NOT (is_heartbeat AND is_fallback)`, `NOT VALID`);
`delivery_jobs.send_at timestamptz` (a parked heartbeat job's target; CHECK `delivery_jobs_parked`
`send_at IS NULL OR due_at > expires_at`, `NOT VALID`, so no write un-parks a job and a claim by
`due_at` only reaches it after it expired); `notify_groups` CHECK `notify_groups_no_heartbeat`
`route_id <> '@heartbeat'` (`NOT VALID`). Two new tables with the RLS template and `SELECT, INSERT,
UPDATE, DELETE` for `pulsus_app`: `heartbeat_state (org_id → orgs)` (`routed_tick_at`,
`routed_event_id`, `sched_at`, `sched_tick_at`, `enqueued_at`, `jobs bigint`, `stale_at`, `blocked`
`no_destination`, `fencing NOT NULL`: the dispatcher's schedule, locked `FOR UPDATE` per ingest) and
`deployment_heartbeat (org_id → orgs)` (`state` unconfigured, pending, conflict or provisioned,
`reason`, `reported_at`, `fencing`: the leader's report, read by the status route). The definer
`heartbeat_org_ids()` (executable by `pulsus_app` only) lists, per organisation under its own
`pulsus.org_id` as `rules_for_eval()` reads, the organisations with a live heartbeat point: ids
only. Metadata only (T11-012): a schema-20 binary never writes `is_heartbeat` or `send_at` and never
reads the new tables. migrate's follow-up step (T11-013) builds `contact_points_heartbeat`, `UNIQUE
(org_id) WHERE is_heartbeat AND deleted_at IS NULL` (also checked by the API under the
`pulsus.cpflags:` lock), and `delivery_jobs_ready (org_id, coalesce(send_at, due_at)) WHERE done_at
IS NULL` (the claim order) concurrently, and validates the three CHECKs.

**#633 rate limits and digests** (migration 22): `members.capabilities text[] NOT NULL DEFAULT
'{}'` (the features a member's binary obeys; this release writes `rate_limits_v1` on every
heartbeat); `delivery_activation`, one row of deployment state (no `org_id`, no RLS, like
`members`; `pulsus_app` `SELECT, UPDATE`): `state` (`pending`, `active`, `deactivated`), `since`,
`last_noncapable_at` (the migration's time when any `members` row exists: every one is an earlier
release's, so their claims drain before activation even without another heartbeat). The invoker trigger `members_noncapable` (`AFTER INSERT OR UPDATE` on
`members` when the row lacks `rate_limits_v1`) stamps `last_noncapable_at` and turns `active` into
`deactivated` in the heartbeat's own transaction; its UPDATE waits for every transaction holding
the row `FOR SHARE` (each admission, flush and mark reads it so). `pulsus_limits_active(ttl, lease)`
(no live member without the capability, the last non-capable heartbeat older than ttl + lease, on
`pulsus_activation_now()`) gates the leader's activation. The definer `pulsus_digest_backlog()`
returns the deployment's open digests and unfinished digest jobs (counts only) under the
`digest_backlog` policies (`TO pulsus_owner` while `pulsus.rules_for_eval` is on).
`delivery_jobs.digest_due_at timestamptz` and `digest_lifetime interval` (a digest job keeps
`due_at` and `expires_at` at `infinity`, so a schema-21 claim never selects it; its first claim
sets `expires_at` from the stored lifetime), with the partial index `delivery_jobs_digest_due
(org_id, digest_due_at) WHERE digest_due_at IS NOT NULL AND done_at IS NULL` built on the new,
empty column; `pipeline_alerts` gains the kind `rate_limits_inactive` (`NOT VALID`). Four new
tables with the RLS template and `SELECT, INSERT, UPDATE, DELETE` for `pulsus_app`:
`notify_rate_buckets (org_id, bucket)` (a limit's spent tokens `sent_at timestamptz[]`, at most
1000, `updated_at`, `fencing`); `notify_integration_hosts (org_id, contact_point_id,
integration_uid)` (`host`, the `cp_version` it was derived from); `notify_digests (org_id, id)`
(unique `job_id`; `cause` rate_limit, after_mute (migration 53) or schedule, `state` open or sending, `opened_at`, `due_at`,
`members` 0–100, `sealed`, `host`; one unsealed digest per integration and cause); and
`notify_digest_members (org_id, digest_id, seq)` (unique `(org_id, idem_key)`, the member's
payload, cascading). Metadata only (T11-012): a constant default, nullable columns, a `NOT VALID`
check, new tables.

**#640 ack and live feed** (migration 23): `alert_instances` gains `episode bigint NOT NULL
DEFAULT 0` (the instance's episode, T16 §4.3) and `acked_episode bigint` (the episode an ack was
written in; an ack is effective only while it equals `episode`). The invoker trigger
`alert_instances_episode` (`BEFORE UPDATE OF state`, when the state changes) increments `episode`
for every writer, whatever tick time it computed; an ack's UPDATE never writes `state`. Two new
tables under the T11-003 RLS template: `alert_ack_seq (org_id PRIMARY KEY)` (`seq`, the last ack
number taken, locked to COMMIT by each ack, so seq order is commit order; `pruned_through`, the
highest seq whose log row may be gone; `pulsus_app` `SELECT, INSERT, UPDATE`; the row is never
deleted) and `alert_ack_log (org_id, seq)` (`at`, `rule_id`, `labels_hash`, `acked`, `actor_kind`,
`actor_id`; one row per ack and unack, the feed's ack frames; `SELECT, INSERT, DELETE`). The daily
prune keeps 7 days and removes only a contiguous prefix: under the seq row's lock, P =
least(newest seq older than the cutoff, oldest seq not older − 1), rows ≤ P go and
`pruned_through` = greatest(itself, P), so a row older than the cutoff above a younger one stays.
The invoker triggers `alert_instances_feed` (`AFTER INSERT OR DELETE`) and
`alert_instances_feed_update` (`AFTER UPDATE` when state, state_since, flags, the ack columns,
labels, last_value, active_at, fired_at, resolved_at, last_eval_at or the data status changed)
NOTIFY `dash_alert_feed` with `org:rule:labels_hash hex`, so every writer of any release reaches
every replica's feed. `DeleteInstances` deletes only `state = 'normal'` rows (never effectively
acked), so a stale ack bit no longer pins a row. Metadata only (T11-012): a constant default, a
nullable column, new tables, invoker functions and triggers; a schema-22 binary fires both
triggers with its upserts and never reads the new columns or tables.

**#678 the outbox prune and the grouper's cursor** (migration 29, §4.5): the daily prune of
consumed `alert_events` deletes a `transition` event only at or below
`incident_grouper_state.after_id` (none while the organisation has no grouper row), or once the
grouper is marked failed; other kinds as before. In the same organisation-bound transaction it
first locks the grouper row (waiting for a grouper visit in flight) and, when a consumed transition
event above the cursor was consumed more than 14 days before the Postgres time (the 7-day keep plus
7 days), sets `failed_at` to that Postgres time (inserting the row with cursor 0 when absent). The grouper's next visit recovers
(T16 §4.6.1).

**#574 Slack and email** (migration 16): `delivery_jobs.integration_kind text NOT NULL DEFAULT
'webhook'` (the kind a job was enqueued for: written by every enqueue, returned by the claim; a
job whose integration now has another kind fails before render or send; a constant default, so
existing rows and a schema-15 writer's read `webhook`: metadata only, no rewrite, no backfill,
T11-014), and `nflog_lineages.msgid_domain text` (the Message-ID domain of the lineage's emails,
set at open from `server.public_url`, never changed; NULL for an older writer's lineage).
`pulsus_route_revision()` compares each integration's `(uid, disabled, kind)`, so a kind switched
in place on the live default bumps the route revision and retires the lineage. No new grant. The
delivery payload gains `thread` (hex of the lineage's first nflog key) and `msgDomain`.
**#575 notification policies** (migration 17,
[ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md)), one transaction:

```sql
CREATE TABLE notification_policies (org_id uuid NOT NULL REFERENCES orgs (id),
  version bigint NOT NULL CHECK (version >= 1),
  tree jsonb NOT NULL CHECK (octet_length(tree::text) <= 2097152),
  created_at timestamptz NOT NULL DEFAULT now(), created_by_kind text NOT NULL, created_by uuid,
  PRIMARY KEY (org_id, version));                      -- RLS template; SELECT, INSERT, DELETE
ALTER TABLE dispatch_state ADD COLUMN policy_version bigint NOT NULL DEFAULT 0, ADD COLUMN switched_at timestamptz;
ALTER TABLE notify_groups ALTER COLUMN rule_id DROP NOT NULL,       -- NULL for routed groups
  ADD COLUMN receiver_ref text, ADD COLUMN group_labels jsonb, ADD COLUMN receiver_revision bigint,
  ADD COLUMN cutoff_holds uuid[], ADD COLUMN cutoff_deadline timestamptz,
  ADD COLUMN decided boolean NOT NULL DEFAULT true;
ALTER TABLE notify_alerts ADD COLUMN route_ids text[];
ALTER TABLE notify_alerts ADD CONSTRAINT notify_alerts_route_ids_check
  CHECK (route_ids IS NULL OR cardinality(route_ids) >= 1) NOT VALID;  -- validated by migrate (T11-013 note)
ALTER TABLE contact_points ADD COLUMN receiver_revision bigint NOT NULL DEFAULT 0;
-- notify_alerts_key ON notify_alerts (org_id, alert_key): built by migrate, CONCURRENTLY (T11-013 note)
```

Three invoker triggers: `contact_points_receiver_revision` (`BEFORE UPDATE`) adds 1 to
`receiver_revision` when `deleted_at` or the integrations' `(uid, disabled)` change (not
`is_default`); `contact_points_in_use` (`BEFORE UPDATE OF deleted_at`, when it becomes set) takes
the organisation's routing lock (`pg_advisory_xact_lock(hashtextextended('pulsus.routing:' ||
org_id, 0))`, also taken by a policy save) and raises SQLSTATE `PD409` when a version in
`[policy_version, head]` (since migration 44, #771: one that can still send: all of them while
the live leader's dispatcher works for the organisation, else `policy_version`, `cut_target` and
the head) or a group's `receiver_ref` names the uid; `*_dispatch_guard` (`BEFORE
INSERT OR UPDATE OR DELETE` on `notify_groups`, `notify_alerts`, `nflog_lineages`, `nflog`,
`dispatch_state`, `BEFORE UPDATE OF consumed_at ON alert_events` when it becomes set, and `BEFORE
DELETE` on `alert_events` and `rule_pause_spans`) raises P0001 unless `current_setting('pulsus.dispatcher',
true) = '2'` (each write transaction of the routing dispatcher sets it) or the row's organisation has
no saved policy; an unmarked write first takes the routing lock in shared mode for its transaction,
so it serialises with the first save. Metadata only, no
backfill (T11-012, T11-013); a schema-16 binary serves the schema, and its dispatcher writes for a
routed organisation are refused.

**#635 routing part B** (migration 39,
[ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) §2 and §8), one transaction
under a 5 s lock timeout:

```sql
CREATE TABLE rule_routes (org_id uuid NOT NULL REFERENCES orgs (id), rule_id uuid NOT NULL,
  route_id text NOT NULL, seen_at timestamptz NOT NULL, PRIMARY KEY (org_id, rule_id, route_id));
CREATE INDEX rule_routes_route ON rule_routes (org_id, route_id);
CREATE TABLE inhibit_sources (org_id uuid NOT NULL REFERENCES orgs (id), alert_key bytea NOT NULL,
  starts_at timestamptz NOT NULL, effective_from timestamptz NOT NULL, effective_to timestamptz,
  rule_id uuid NOT NULL, state text NOT NULL, labels jsonb NOT NULL,
  PRIMARY KEY (org_id, alert_key, starts_at, effective_from));
CREATE INDEX inhibit_sources_to ON inhibit_sources (org_id, effective_to);
CREATE TABLE cut_plan (org_id uuid NOT NULL REFERENCES orgs (id), target bigint NOT NULL,
  alert_key bytea NOT NULL, starts_at timestamptz NOT NULL, group_hash bytea NOT NULL,
  op text NOT NULL CHECK (op IN ('keep','add','drop','end')), route_ids text[], group_key text,
  ref text, group_labels jsonb, next_flush_at timestamptz, incident_id uuid, fallback boolean,
  ends_at timestamptz,
  PRIMARY KEY (org_id, target, alert_key, starts_at, group_hash));
ALTER TABLE nflog ADD COLUMN carried jsonb NOT NULL DEFAULT '[]';
ALTER TABLE alert_rule_versions ADD COLUMN effective_at timestamptz;  -- NULL (older rows): created_at
ALTER TABLE notify_alerts ADD COLUMN inhibited_by text;
ALTER TABLE dispatch_state ADD COLUMN cut_target bigint, ADD COLUMN cut_b timestamptz,
  ADD COLUMN cut_eb bigint, ADD COLUMN cut_cursor bytea,
  ADD COLUMN sources_ready boolean NOT NULL DEFAULT false,
  ADD COLUMN cut_planned boolean NOT NULL DEFAULT false;
```

The three tables take the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE`.
Row triggers, as the invoker, whichever binary writes: `alert_rule_versions_effective` (`BEFORE
INSERT`) stamps a NULL `effective_at` with `clock_timestamp()` after the rule row's `FOR UPDATE`;
`alert_rules_deleted_stamp` (`BEFORE UPDATE OF deleted_at`, when it becomes set) turns a
`deleted_at` written as `now()` into `clock_timestamp()`; `alert_rule_deletions_restored_stamp`
(`BEFORE INSERT`) turns a `restored_at` written as `now()` into `greatest(clock_timestamp(),
deleted_at)` after the rule row's lock. `pulsus_dispatch_guard` is replaced: `'3'` (this release's
dispatcher) passes; `'2'` (the previous release's) passes unless the organisation's
`dispatch_state.cut_target` is set (P0001); any other write keeps migration 17's check;
`inhibit_sources` and `cut_plan` join the guard. The sources guard, `pulsus_sources_guard()` on
`alert_events` (`BEFORE UPDATE OF consumed_at`, when it becomes set) and `notify_alerts`
(`BEFORE INSERT OR UPDATE OR DELETE`): a write without `pulsus.dispatch_writer = 'sources_v1'`
(set `LOCAL` by this release's `MarkDispatcher`, first in every dispatcher transaction) for an
organisation with `sources_ready` fails (P0001) and its transaction rolls back. `cut_plan` is a
chunked cut's plan (op `end` carries `ends_at`); `cut_planned` marks it written whole. Metadata
only, no backfill (T11-012); a schema-38 binary serves the schema.

**#601 dispatcher** (migration 13, [ADR-0076](../adr/0076-notification-episodes-and-lineages.md)):
`notify_route_state`, `dispatch_state`, `notify_groups`, `notify_alerts` (episodes),
`nflog_lineages` and `nflog` as above, with the RLS template and the CHECKs of the migration
(`group_hash` 32 bytes, `alert_key` 24 bytes, `ends_at ≥ starts_at`, `seq ≥ 1`, `idem_key` 32
bytes, the six reasons), the index `notify_groups_due (org_id, next_flush_at)` and the partial
unique index `nflog_lineages_open (org_id, receiver, group_hash) WHERE closed_at IS NULL`.
`alert_rules` gains `notify_revision bigint NOT NULL DEFAULT 0` and `alert_events` gains
`visible_at timestamptz` (stamped `clock_timestamp()` as the evaluator's last statement before
COMMIT; NULL reads as `created_at`) and the partial index `alert_events_pending (org_id, rule_id,
id) WHERE consumed_at IS NULL`. Two invoker triggers record every writer's changes, a schema-12
replica's too: `alert_rules_notify_revision` (`BEFORE UPDATE OF head_version`) adds 1 to
`notify_revision` when the new head's spec `notify` (default true) differs from the old head's;
`contact_points_route_revision` (`AFTER INSERT OR UPDATE OR DELETE`) upserts the organisation's
`notify_route_state.revision + 1` for a row that is or was the live default when it is inserted or
deleted or its `is_default`, `deleted_at` or integrations' `(uid, disabled)` change. `pulsus_app`
holds `SELECT, INSERT, UPDATE, DELETE` on `notify_groups`, `notify_alerts` and `nflog_lineages`,
`SELECT, INSERT, UPDATE` on `notify_route_state` and `dispatch_state`, `SELECT, INSERT, DELETE` on
`nflog`, and `DELETE` on `alert_events`.

**#600 contact points API** (no migration): `contact_points.integrations` is an array of
`{uid, kind, disabled, settings}`; `uid` matches `^[a-z0-9][a-z0-9-]{0,19}$` and is unique in the
contact point. Each secret slot of `settings` is stored as `{"ref": "<uuid>"}` of a `secrets` row
whose owner is `(contact_points, id, "<integration uid>.<key>")` (§4.7), never an array index.
`delivery` is `{retries, timeoutSeconds, sendResolved}`. A create inserts the row at version 1 with
`'[]'` integrations, seals the secrets, then writes the integrations, so no plaintext reaches the
table or the WAL. A delete is soft (`deleted_at`, `is_default` cleared; `pulsus_app` has no
`DELETE` on the table); a later create may take the uid (§4.3, migration 52), but not that of a provisioned one. A test send's job
(`kind` `test`) carries an absolute `expires_at` passed in by the API.

**#754 delivery order** (migration 41): the send order of ordered integrations (PagerDuty,
[T16](T16-alert-evaluator.md) §4.9). Two nullable columns without a default, one sequence and one
index built on the new all-NULL columns; no backfill, no rewrite (T11-014).

```sql
CREATE SEQUENCE delivery_order_seq AS bigint;        -- no tenant data; never reset
ALTER TABLE delivery_jobs ADD COLUMN order_key bytea, ADD COLUMN order_seq bigint;
CREATE INDEX delivery_jobs_order ON delivery_jobs (org_id, order_key, order_seq) WHERE order_key IS NOT NULL;
```

`order_key` is SHA-256 of the contact point, the integration uid and the lineage's thread;
`order_seq` is `nextval('delivery_order_seq')`, taken by `EnqueueDeliveryJobs` while the dispatcher
holds the group's lock. The worker's mark takes `pg_advisory_xact_lock` on the organisation and
the lane, then reads whether a newer job of the lane exists and the latest claim expiry of an
earlier job in flight (`OrderLaneState`). `SupersedeByNewer` ends a job `expired` with
`superseded: newer notification`, which the replaced `pulsus_integration_outcome` (migration 37's,
plus that text) counts as no health outcome unless the job had a known failed attempt and no newer job of its lane
was delivered. `pulsus_app` holds `USAGE` on the sequence. A
schema-40 binary never writes the columns.

*ADR-0086 §10, no migration:* a digest's member takes its place from the same sequence (`seq` in its payload). Before each send the worker reads what was delivered after a message's place (`SentAfter`), in lanes by
`delivery_jobs_order` and in digests by `delivery_jobs_digests (org_id, contact_point_id, integration_uid, done_at) WHERE order_key IS NULL`, which migrate's follow-up step (T11-013) builds.

*#772 ([ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md)), no migration:* every job of the
dispatcher has an `order_key`. For a kind that is not latest-wins it is SHA-256 of the contact point, the
integration uid and the **group key**. `ClaimDeliveryJobs` leaves out a job of such a kind while an earlier
unfinished one of its lane is due within 20 s, by `delivery_jobs_order` read newest first, with
just-in-time compilation off (`DisableJIT`). `OrderLaneState` also reads whether a newer job was delivered and
the latest claim expiry of a newer one in flight. `PreviousInLane` reads the job before a place, for the alerts a
freeze takes over; it reads past the jobs whose credential request failed and those whose attempts were used up
and whose last attempt (`notification_deliveries`) was not a refusal, and names the alerts that fired in them.
*#790, no migration:* `order_seq` is not unique in a lane: `EnqueueInLane` queues a refused message's own part at the
refused job's place, with a `created_at` 1 µs after it, and `PreviousInLane` never reads a refused job that has one.
The insert's trigger reads the contact point, so that transaction takes it (`ShareContactPoint`) before the job row. `WakeEarlierInLane` makes the waiting
jobs before a place due.

**#662 push subscription state** (migration 31): the push integration's last outcome per
integration and endpoint version ([T16](T16-alert-evaluator.md) §4.9). One new, empty table under
the T11-003 RLS template, one sequence and one nullable column; no backfill, no rewrite (T11-013).

```sql
CREATE TABLE push_subscription_state (org_id uuid NOT NULL REFERENCES orgs (id),
  contact_point_id uuid NOT NULL, integration_uid text NOT NULL,
  endpoint_ref uuid NOT NULL, endpoint_rotated_at timestamptz NOT NULL,     -- the endpoint version
  send_seq bigint NOT NULL, job_id uuid NOT NULL, attempt bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('ok', 'gone')),
  status bigint NOT NULL CHECK (status BETWEEN 200 AND 299 OR status IN (404, 410)),
  PRIMARY KEY (org_id, contact_point_id, integration_uid));
CREATE SEQUENCE push_send_seq AS bigint;           -- no tenant data; never reset
ALTER TABLE notification_deliveries ADD COLUMN send_seq bigint;   -- push attempts only
```

The worker takes `nextval('push_send_seq')` in a push attempt's mark transaction, immediately
before the mark, and keeps it on the attempt row. It records the outcome in the finalise
transaction with one statement: the insert selects from the endpoint's `secrets` row with that
ref and `rotated_at`, locked `FOR SHARE`, so a stale version writes nothing. On conflict it updates
only a row of another version, or of the same version with a smaller `send_seq`. `pulsus_app`
holds `SELECT, INSERT, UPDATE, DELETE` on the table and `USAGE` on the sequence. A schema-30
binary never reads either, and leaves `send_seq` NULL.

**#628 template library** (migration 32): `notification_templates` as in the DDL above, one new,
empty table under the T11-003 RLS template; no backfill, no rewrite (T11-013), and `pulsus_app`
holds `SELECT, INSERT, UPDATE, DELETE`. An entry is a mutable, audited row, not a
`<kind>_versions` pair: `version` moves on every save (T11-005) and every write is audited
`notification_template.*` with the body in the diff (T11-017). A library write takes the
transaction-scoped advisory lock `'pulsus.tpllib:' ‖ org` exclusively; a contact point save with
overrides takes it shared. The render reads the contact point and the library in one statement
(`contact_points LEFT JOIN notification_templates` on the organisation, when the contact point
has overrides). A schema-31 binary never reads the table; an override calling a library entry
falls back to the default there (`template_fallback` `exec`). The reverse drops the table.

**#703 owner-of-origin routing** (migration 37,
[ADR-0083](../adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md)):
`notify_groups.effective_ref text` (an owner group's recorded contact point uid) and
`routing_entity_key text` (the entity fixed at its first page, `''` none); `nflog_lineages.superseded_at
timestamptz` (set only by an owner change, in the deadline's fenced transaction);
`delivery_jobs.lineage_id uuid`, `gate_due_at timestamptz`, `gate_expires_at timestamptz` and
`notify_digest_members.lineage_id uuid`, null on every row but owner work. The trigger
`delivery_jobs_gate_owner` (`pulsus_gate_owner_job()`, `BEFORE INSERT OR UPDATE`, as the invoker)
keeps every gated row (a `lineage_id` or `gate_due_at`; on INSERT also a digest job whose digest has
an owner member) at `due_at` 'infinity' with `send_at` and `digest_due_at` NULL, any finite due
written by any binary moved into `gate_due_at` (the earliest); on INSERT `gate_expires_at` is the
finite `expires_at`, else `now()` + `digest_lifetime`. A schema-37 claim has a third branch on
`gate_due_at` and caps `expires_at` at `gate_expires_at`; retries and holds of a gated row move
`gate_due_at`. `pulsus_contact_in_use` (migration 17) also refuses a contact point named by an owner
group (`receiver_ref = '@owner:' || uid`); `pulsus_integration_outcome` (migration 19) records no
outcome for a job expired `superseded: receiver changed`. The retention keeps a superseded lineage
while an unfinished job or a digest member names it. Follow-up indexes, built concurrently by
`migrate`: `delivery_jobs_gate_due (org_id, gate_due_at)` and `delivery_jobs_lineage (org_id,
lineage_id)` on unfinished rows, `notify_digest_members_lineage (org_id, lineage_id)`. A schema-36
binary serves schema 37 and never claims owner work; a schema-35 binary refuses it (serve and
migrate). Metadata, one trigger and two functions replaced (T11-012); no Down section (the reverse
drops the trigger, its function and the columns and restores the two functions).

**#602 webhook client certificates and OAuth2** (migration 40, [ADR-0085](../adr/0085-credential-requests-in-webhook-delivery.md)):
`delivery_jobs.needs_webhook_auth boolean NOT NULL DEFAULT false`, `token_attempts bigint NOT NULL
DEFAULT 0`, `token_status int`, `token_class text`, `token_reason text` (the last failed credential
request: status, class and reason only), `not_sent_attempts bigint NOT NULL DEFAULT 0` (receiver
marks refused before the wire, outside `max_attempts` and `lost_resends`) and `receiver_unknown
boolean NOT NULL DEFAULT false` (sticky: set when `MarkLostUnknown` converts a receiver mark,
cleared only by a sent attempt's recorded outcome when no newer attempt's outcome is unknown, never by `not_sent`). The RLS predicate of
`delivery_jobs` becomes `org_id = pulsus_org() AND (NOT needs_webhook_auth OR
pulsus_has_cap('webhook_auth_v1'))` with `WITH CHECK (org_id = pulsus_org())`, and a second
policy `org_read` (`FOR SELECT USING (org_id = pulsus_org())`); `pulsus_has_cap(c)` reads the
transaction-local `pulsus.caps`, which this release's organisation binding sets and an older binary
never does. `SELECT … FOR UPDATE`, `UPDATE` and `DELETE` filter by `org_isolation`, so an older
binary never claims, locks, updates or fails such a job; plain reads see it, so its inserts succeed
with `RETURNING` too (an older leader's heartbeat enqueue inside its ingest transaction). The invoker trigger `delivery_jobs_flag_auth` (`BEFORE INSERT`, every producer)
reads the contact point `FOR SHARE` and flags the job when its integration has `auth.kind =
'oauth2'` or `tls.clientCert`; a save holds the contact point `FOR UPDATE`, reads
`capability_activation` `FOR SHARE` and flags the integration's pending jobs (`HideAuthJobs`), so
an enqueue racing it is flagged in either order. `capability_activation (cap text PRIMARY KEY,
state, since, last_noncapable_at)` is #633's `delivery_activation` per capability (deployment state,
no `org_id`, no RLS), seeded `webhook_auth_v1` `pending` (`last_noncapable_at` the migration's time
when members exist); the invoker trigger `members_noncapable_cap` stamps it (and turns `active` into
`deactivated`) for each capability a heartbeat lacks; the leader's `ActivateCap` applies
`Activate`'s rule to one row. Migration 37's `pulsus_integration_outcome` is unchanged: it reads
`lost_resends` only. Metadata, one policy replaced, two triggers and two functions added (T11-012);
no Down section (the reverse drops them, the table and the columns and restores migration 11's
policy).

**#524 Part A subset** (migration 8): `alert_rules`, `alert_rule_versions` and `alert_rule_links`
as above, with `bigint` versions and ETags, `alert_rules.deleted_at` (§4.0 soft delete; versions
are kept), `owner_team_id` null until teams (T10), and the T11-003 RLS template. The stored `spec`
is the §5.3 JSON at `schema_version` 1. Part A wrote every link row `unverified` with null state
columns; #579 computes the states. The `(shard, org_id)` index and `rules_for_eval()` come
with the evaluator loop.

**#579** (migration 27): `alert_rule_links.checked_board_version` and `checked_board_deleted`,
nullable, with their two CHECKs added `NOT VALID` and validated by a `migrate` follow-up; metadata
only (T11-012). A schema-26 binary inserts rows without them (null: stale) and recomputes nothing
on a board save; the sweeper of the schema-27 replicas fixes both in any commit order. The rule
and board writers take a transaction-scoped advisory lock per board (`'pulsus.boardlinks:' || org
|| ':' || uid`), sorted, once per transaction, after their row locks
([T16](T16-alert-evaluator.md) T16-032).

**#530 author names** (migration 24): `alert_rule_versions.author_name`, the display name of the
version's author as it was when the version was written (the version list names a board editor who
detached a rule, ALR-104); `NULL` for the local principal, the server and every older row, and never
rewritten. One nullable column and a `CHECK` (1 to 200 characters) added `NOT VALID`, validated by
`migrate` afterwards in its own transaction; a schema-23 binary ignores the column. A detach writes
a version and the audit action `alert_rule.detach`; audit rows are unchanged (T11-017).

**#527 rule batch keys** (migration 26): `alert_rule_batch_idempotency` as above,
one new, empty table under the T11-003 RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE,
DELETE`. `alert_rule_idempotency` is unchanged. A schema-25 binary never reads the table or takes
the advisory lock; keys are random per submission, so its creates never meet a batch's key.

**#629 rule create keys** (migration 20): `alert_rule_idempotency` as above, one new, empty table
under the T11-003 RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` (a claim
replaces an expired row, a keyed create prunes). A schema-19 binary never reads it.

**#569 evaluator loop** (migration 9): `alert_instances` gains `eval_state jsonb NOT NULL` (the
evaluator core's instance state, restored by a new leader), `history_since` (the time of the
instance's last transitions row), `is_placeholder` (the rule-level instance of an error or no-series
answer, with its own domain-separated `labels_hash`) and `idle_since` (start of the absent-and-idle
run after which the row is deleted); `labels_hash` is 8 bytes and `state` one of the seven state
names. `rule_eval_stats.missed_ticks` becomes `missed_ranges jsonb` (one grid range
`{first, last, n, reason}` per commit that skipped ticks, never truncated), the table gains `late`,
and `dur_p50_ms` becomes `dur_sum_ms bigint` because a median cannot be merged by an upsert;
`rclass` is `bigint` and the counters are `NOT NULL`. `alert_events` loses the `(created_at)` index;
the dispatcher (#601, migration 13) adds `alert_events_pending`, led by `org_id`. The `(shard, org_id)` index waits for
sharding (§12 of ADR-0073): it breaks the org-first index convention, and n = 1 scans every rule
anyway. `alert_instances` also stores `series_labels` (the series labels alone), so a rule version
that changes its labels relabels the known instances. `rules_for_eval` returns `uid`,
`owner_sa_id`, `owner_team_id` and `last_eval_at` as well. No policy reads `alert_rules` across
organisations: the definer binds each organisation in turn as `Db::tx` does and selects under
`org_isolation`; only the organisation list is read through a `FOR SELECT TO pulsus_owner` policy
on `orgs` that holds while `pulsus.rules_for_eval` is `on`, which the function sets around that
read. The alerting leaves (`alert_transitions_r13` monthly, `rule_eval_stats_r30`
daily) are kept by `pulsus_alerting_partitions_maintain()`, built like the audit function.

**#666 state at a past time** (migration 30): `alert_instances` gains `history_version bigint`
(the rule version of the instance's last History row or carry) and `carry_since timestamptz` (the
time of its last state change or carry, from which the next interval carry is due), nullable
without a default; `NULL` is a row the previous release wrote, which this release's first tick
carries ([T16](T16-alert-evaluator.md) §4.3). Two organisation tables record the leader's replay
coverage under the T11-003 template: `alert_replay_coverage (org_id → orgs, since)`, the
organisation's first recorded hour, set once; and `alert_replay_hours (org_id → orgs, hour)`, one
row per hour the leader evaluated in, written in the tick transactions and pruned daily below the
alert history floor less 3 days. `pulsus_app` holds `SELECT, INSERT` on the coverage and `SELECT,
INSERT, DELETE` on the hours. `alert_rule_deletions (org_id, rule_id, deleted_at → restored_at)`
records, at a restore (#682), the deletion it ends; the state at a past time hides a rule while it
was deleted, and refuses (`ruleGap`) a time before a restore that recorded none (the previous
release's).

- **Coordination tables are infrastructure**, not tenant data: `job_leases`, `members`,
  `delivery_activation` (#633) and `capability_activation` (#602) carry no `org_id` and no tenant
  content, and are exempt from RLS. The alerting leader reads `alert_rules`
  through a `SECURITY DEFINER` function `rules_for_eval(n int, k int)` that returns `(org_id,
  rule_id, head_version, paused)` for rules with `shard mod n = k` (n = 1, k = 0 until sharding,
  [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md) §12); all further reads are per-org `Db::tx` transactions.
- **Write volume:** 50k instances evaluated every 30 s gives about 1.7k candidate upserts/s. These
  are batched by [T16](T16-alert-evaluator.md) into `INSERT … ON CONFLICT DO UPDATE … WHERE state IS
  DISTINCT FROM …`, one statement per org per cycle, so only changes write; value and last-eval
  fields are checkpointed every 5 min.

#### T11-011 — Fenced writes
**MUST** — Every state write made under a lease (alert instance upsert, outbox row, transition,
delivery claim, catalogue snapshot, partition maintenance) MUST carry the lease's fencing token and
be conditional on it: the transaction's first statement reads the lease row by key, holder, token
and expiry and locks it `FOR SHARE` ([ADR-0073](../adr/0073-leader-elected-alert-evaluation.md) §2), so a takeover waits for writes
in flight and a deposed holder's late write is rejected. The expiry MUST be judged by the database's
current time once the row is locked, not by the start of the transaction (#832). Renewal MUST NOT
change the token, nor bring back a lease that has run out, judged in the same way. A transaction that
may hold the lease's row MUST have the server's limits (`idle_in_transaction_session_timeout`) by the time
it holds it, also when its statement is refused (#848), so that a process that stands still gives it up.

### 4.7 Preferences, AI, secrets, audit

```sql
CREATE TABLE user_preferences (org_id uuid, user_id uuid, prefs jsonb, PRIMARY KEY (org_id, user_id));
CREATE TABLE notification_prefs (org_id uuid, user_id uuid, prefs jsonb, PRIMARY KEY (org_id, user_id));
CREATE TABLE ai_settings (org_id uuid PRIMARY KEY, provider jsonb, api_key_ref uuid, policy jsonb,
  budgets jsonb);       -- policy: logs_body_visible, auto-approve list, models per task
  -- redaction_rules: superseded by redaction_policies (#604), which AI redaction reuses
CREATE TABLE redaction_policies (org_id uuid PRIMARY KEY REFERENCES orgs (id),   -- T18-024 (#604, migration 12)
  version bigint NOT NULL CHECK (version >= 1),                                -- the policy's ETag
  schema_version bigint NOT NULL CHECK (schema_version >= 1),
  doc jsonb NOT NULL CHECK (octet_length(doc::text) <= 131072),                 -- canonical ≤ 64 KiB; jsonb adds spaces
  updated_at timestamptz NOT NULL, updated_by_kind text NOT NULL, updated_by uuid);
  -- pulsus_app: SELECT, INSERT, UPDATE (never deleted); no row = the built-in default.
  -- Migration 12 also grants UPDATE (at) on notification_deliveries (a job's redaction_unavailable row).
CREATE TABLE ai_sessions (org_id uuid, id uuid, user_id uuid, principal_kind text, investigation_id uuid,
  started_at timestamptz, tokens_in bigint, tokens_out bigint, queries int, cost_micros bigint,
  PRIMARY KEY (org_id, id));
CREATE TABLE tool_call_log (org_id uuid, session_id uuid, seq int, tool text, provider text, model text,
  args_hash bytea, payload_ref uuid,           -- artefacts(id): prompt + result, redacted form
  result_hash bytea, latency_ms int, at timestamptz, PRIMARY KEY (org_id, session_id, seq));
CREATE TABLE ai_feedback (org_id uuid, id uuid, target_kind text, target_id uuid, user_id uuid,
  rating smallint, challenge text, outcome text,          -- 'confirmed_root_cause' | 'challenge_upheld' | …
  inputs_ref uuid, engine_version text, model_id text, at timestamptz, PRIMARY KEY (org_id, id));
CREATE TABLE incident_embeddings (org_id uuid, investigation_id uuid, model text, embedding real[] NOT NULL,
  PRIMARY KEY (org_id, investigation_id, model));
  -- portable form; if pgvector is present a generated vector(d) column + HNSW index is added per model (T15 (draft))
CREATE TABLE actions (org_id uuid, id uuid, kind text, definition_id uuid, target jsonb, params jsonb, risk text,
  proposed_by_kind text, proposed_by_id uuid, on_behalf_of uuid, confirmed_by uuid, status text, approvals jsonb,
  idempotency_key text, result jsonb, created_at timestamptz, PRIMARY KEY (org_id, id));   -- T18 §4.7
CREATE TABLE action_definitions (org_id uuid, id uuid, uid text, kind text, risk text, spec jsonb,
  credential_ref uuid, runbook_url text, head_version int, PRIMARY KEY (org_id, id), UNIQUE (org_id, uid));
CREATE TABLE vis_modules (org_id uuid, id uuid, name text, wasm_sha256 bytea, artefact_id uuid,
  publisher_key bytea, signature bytea, enabled bool, PRIMARY KEY (org_id, id));           -- T18 §4.4
CREATE TABLE data_keys (org_id uuid, id uuid,                                            -- T18 §4.8 (#571)
  wrapped_dek bytea NOT NULL CHECK (octet_length(wrapped_dek) = 60),   -- nonce ‖ GCM_KEK(dek)
  kek_ref text NOT NULL CHECK (kek_ref ~ '^file#[0-9a-f]{16}$'),       -- relaxed when KMS providers land
  created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz, PRIMARY KEY (org_id, id));
CREATE UNIQUE INDEX data_keys_active ON data_keys (org_id) WHERE retired_at IS NULL;  -- one active DEK
CREATE TABLE secrets (org_id uuid, id uuid, kind text NOT NULL CHECK (kind IN ('inline','vault','aws_sm','gcp_sm','azure_kv')),
  owner_table text NOT NULL CHECK (owner_table IN ('contact_points')), owner_id uuid NOT NULL,
  field text NOT NULL CHECK (field ~ '^[a-z0-9][a-z0-9_.-]{0,99}$'),  -- a stable key, never an index
  ciphertext bytea CHECK (octet_length(ciphertext) BETWEEN 17 AND 16400),
  nonce bytea CHECK (octet_length(nonce) = 12), dek_id uuid, ref text, aad text NOT NULL,
  last4 text CHECK (char_length(last4) BETWEEN 1 AND 4), rotated_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'inline') = (ciphertext IS NOT NULL AND nonce IS NOT NULL AND dek_id IS NOT NULL)),
  CHECK ((kind = 'inline') = (ref IS NULL)),
  PRIMARY KEY (org_id, id), UNIQUE (org_id, owner_table, owner_id, field),
  FOREIGN KEY (org_id, dek_id) REFERENCES data_keys (org_id, id));
CREATE INDEX secrets_dek ON secrets (org_id, dek_id);
-- Writers serialise per owner and per slot with transaction-scoped advisory locks taken after the
-- owner's row lock and before the audit lock (T18 §4.8; docs/server/secrets.md "Lock order").
-- KEK rotation (#603): the only reads of data keys across organisations. SECURITY INVOKER, EXECUTE for
-- pulsus_maint only; a caller subject to RLS gets 42501, never an empty answer. No wrapped_dek.
GRANT SELECT (org_id, id, kek_ref) ON data_keys TO pulsus_maint;
-- secrets_data_keys(after_org uuid, after_id uuid, lim int) RETURNS TABLE (org_id, id, kek_ref)
-- secrets_kek_census() RETURNS TABLE (kek_ref text, n bigint)
CREATE TABLE audit_events (org_id uuid, rclass smallint NOT NULL, at timestamptz NOT NULL, id uuid,
  actor_kind text, actor_id uuid, on_behalf_of uuid, action text NOT NULL, resource_kind text, resource_id text,
  reason jsonb, diff jsonb, ip inet, request_id text, prev_hash bytea, hash bytea NOT NULL,
  token_id uuid, subject_id uuid, subject_version bigint,                -- migrations 51, 57
  PRIMARY KEY (org_id, rclass, at, id)) PARTITION BY LIST (rclass);    -- each class RANGE (at) monthly
CREATE INDEX ON audit_events (org_id, actor_id, at);
CREATE INDEX ON audit_events (org_id, action, at);
CREATE INDEX ON audit_events (org_id, resource_kind, resource_id, at);
CREATE INDEX ON audit_events (org_id, subject_id, at) WHERE subject_id IS NOT NULL;    -- migration 57, with the next three
CREATE INDEX ON audit_events (org_id, actor_id, action, at);
CREATE INDEX ON audit_events (org_id, token_id, at) WHERE token_id IS NOT NULL;
CREATE INDEX ON audit_events (org_id, token_id, action, at) WHERE token_id IS NOT NULL;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM pulsus_app, pulsus_ro;
CREATE TABLE audit_export_cursors (org_id uuid, sink text CHECK (sink IN ('pulsusdb')), last_at timestamptz NOT NULL, last_id uuid, from_at timestamptz NOT NULL,   -- migration 60
  claim uuid, claim_until timestamptz, retry_at timestamptz, failing_since timestamptz, failures bigint, last_error text, skipped bigint, PRIMARY KEY (org_id, sink));
CREATE TABLE git_repos (org_id uuid, id uuid, url text, branch text, path text, direction text,
  auth_ref uuid, last_sync_sha text, last_sync_at timestamptz, PRIMARY KEY (org_id, id));
CREATE TABLE import_jobs (org_id uuid, id uuid, kind text, status text, report jsonb, created_by uuid,
  created_at timestamptz, PRIMARY KEY (org_id, id));
CREATE TABLE backfills (name text PRIMARY KEY, cursor jsonb, done bool NOT NULL DEFAULT false, updated_at timestamptz);
```

*Audit chain head (#61, 2026-11-20):* `audit_chain_heads (org_id, last_at, last_id, last_hash)`
holds each organisation's chain head. It is not under the retention floor, so the chain continues
across it, and it is updated in the event's transaction (`pulsus_app` has no `DELETE`).

#### T11-017 — Audit is append-only and hash-chained
**MUST** — `audit_events` MUST NOT be updatable or deletable by `pulsus_app` or `pulsus_ro`; only
`pulsus_maint` MAY drop whole expired partitions. Each event MUST carry `hash = SHA-256(prev_hash ‖
canonical(event))`, chained per org. The insert takes `pg_advisory_xact_lock(hashtext(org_id::text))`,
which serialises inserts per org; the expected rate (≤ 100/s per org) is far below the contention
point. The previous hash is read from `audit_chain_heads` (`FOR UPDATE`), never from the newest
visible event, which may be below the retention floor (T11-010).

- *Subject (#992, migration 57).* An event of a board, folder, contact point or saved query MUST carry the thing's own id in `subject_id`, since its uid can pass on to
  another one; `*.uid.free` carries the id of the one that gave the uid up. `subject_version` is the version of a board that the change made. Other kinds have neither.
- *Later fields.* `token_id`, `subject_id`, `subject_version` and `ip` are part of `canonical(event)` only when they are set, so a chain holds from before them and with
  a server of the release before beside this one.
- *As stored.* The hash MUST be that of the event as the database gives it back: `jsonb` writes `1e-9` as `0.000000001`, so `diff` goes through it before the hash. Such a hash begins with the 4 bytes `a5d17f02`, and the other 28 are of the SHA-256; one without them is from before migration 59 or
  by a server of the release before, and was made of the numbers as they were sent. The form is part of the hash, so the chain covers it. `audit_chain_heads.new_since` has the time of a log's first event of the new form.
- *Mask.* E-mail addresses MUST be masked before the lock and the hash: in `diff`, `[redacted-email]` stands for every string at or below `to`, `cc`, `from`, `email` and
  `username` in the settings of a contact point's integration, by its place, and in every diff for what the pattern of T18-024 finds; `[redacted-hash]` stands for `relay` and `binding` there, since those of e-mail and Jira are hashes over the account that a guess could confirm. In free text an address that the pattern doesn't find stays (`root@mailhost`). Events from before can't be
  changed, so an answer with a diff masks it again.
- *Address.* `ip` MUST be the client's address as the sign-in counts it (ADR-0089): the peer's, or behind a listed proxy the last forwarded one that isn't a proxy. An address that a client can choose MUST NOT be stored, so there is none while
  `server.trusted_proxies` isn't set; commands and the server's own work have none.
- *Refused attempts.* A refused password, token or permission MUST NOT take the lock or wait for it. Each server counts them in memory and writes every minute, and when it stops: for each action an entry for each of the ten people or tokens with the most (those refused for coming too soon MUST NOT push out others), and one for
  all others. What was typed or sent MUST NOT be kept: whatever nobody has counts as one. The memory MUST be bounded whatever addresses come: 32 for each person or token, each with more than 1/32 of its refusals among them. Counts MUST NOT be lost when a write fails, nor written twice when its answer is lost.
- *The beginning.* When a month is dropped, `audit_chain_cuts (org_id, at, hash)` MUST keep the last entry of each log in it, in the same transaction, so that the chain can be checked from the oldest entry left. Its `at` MUST be in a month that was over for 13 months. The application MUST NOT write it.
- *The check.* Whoever may read the log can have the chain checked, in parts bounded in entries and time. It MUST name the first entry that was changed, or that doesn't follow on from the one before it, and say when the end isn't the head, when the oldest entry follows on from nothing that was there, or when more is gone than can have gone by its age. Entries written and
  months dropped while it runs MUST NOT be a fault. An event of the old form whose hash doesn't fit, and has a number, MUST be told as one of which nobody can tell, never as sound or as changed, and the check goes on behind it; one of the new form is always the one or the other. Events of the old form more than 7 days after the first of the new one MUST be named.
  It can't find an owner of the database who works out the whole chain again, who takes the newest events away and sets the head back, or who takes the oldest away with a false cut. So it MUST say which event has a hash that somebody kept (`expect`), but MUST NOT give an event's hash by its id, as that would confirm guesses about what is masked.
- *Actions.* One list in the code (`core.AuditActions`) names every action, its kind of resource and its kind of change; an action outside it fails the tests.
- *Reading (ENT-018).* A page is keyed by `at`, which is unique in an organisation. Each statement names `rclass` and reads an index from its end; a filter by change or kind is a set of
  actions, each looked up by itself. An answer has all of it, of what is in a Personal area too, and is the same for every reader ([ADR-0106](../adr/0106-the-audit-log-tells-everything-to-administrators.md)). The statements that
  look up names, facts and the thing with a uid run as the server, in a transaction that MUST have been bound for the caller, and no other statement may. If nobody can tell which thing an old event was about, the answer has no name. A filter by the uid of a board, folder, contact point or saved query means the thing that has it now, in whichever area. Labels of alerts
  in a diff, and the names of rules and incidents, MUST be masked by the redaction policy (T18-024) as their own API masks them; if it can't be used they, and what silences have, are withheld, and nothing else ever is.
- *Export (ENT-018).* `audit.export` MUST be committed before anything is read, and the export has what is older than it, page by page, by the same rule as any answer. Access MUST be asked for again at each page. A filter by a uid means one thing for the whole export. One that can't be finished MUST be cut, and every form of the file MUST say itself that it is whole, since not every way to the caller shows a cut. A server that stops cuts it at once.
- Exports, gated customer lookups (ENT-008), AI tool calls, silences, acks and actions are audit
  actions; data-access audit (M-UI6) is sampled per org policy.
- *The copy (ENT-019).* Migration 60 also gives `pipeline_alerts` the kind `audit_copy_behind` (`NOT VALID`). Any server sends, one at a time by a claim in `audit_export_cursors` that runs out by the database's clock; whoever has lost it MUST NOT move the mark. Entries go in the order of `at`, each at least once, and a reader knows a line that came twice by `id`. It MUST NOT take a lock of the log or keep a transaction open while it sends. The mark passes an entry only when the
  sink has taken it, or a later one while it refuses this one by itself, or when it is older than `max_age`, which the sink would drop without a word; what is skipped MUST be counted. As long as the sink refuses everything nothing MUST be skipped. A line has the sentence of the audit page in the same words, and what an answer has but for the diff, with the entry's hash, and e-mail addresses masked in every text. If the redaction policy can't be used, entries that it covers wait.

### 4.8 Migrations

**Decision (revised 2026-11-19, [ADR-0015](../adr/0015-go-bff.md)): `goose` migrations** — plain SQL
files in `server/migrations/`, embedded with `embed.FS` and run by `pulsus-dash migrate`. Repository
code uses `pgx/v5` with `sqlc`-generated queries from `server/queries/`; the generated code is
committed and regenerated in CI (`ci:api-gen`). Data backfills are application jobs (T11-014), so
Go-code migrations are not used. (Was: `sqlx` migrations, with `refinery` as the alternative.)

#### T11-012 — Expand/contract only
**MUST** — A release MAY add tables, columns (nullable or with a default), indexes and constraints,
and MAY delete only what release N−1 no longer reads. Renames MUST be done as add + backfill + switch
+ drop across ≥ 2 releases.

#### T11-013 — No locking DDL
**MUST** — A CI lint (`squawk`) MUST reject locking DDL: `ALTER … SET NOT NULL` without a `CHECK …
NOT VALID` → `VALIDATE` sequence, `CREATE INDEX` without `CONCURRENTLY` on a non-empty table, and
`ATTACH PARTITION` without a pre-validated matching `CHECK`. `CREATE INDEX CONCURRENTLY` cannot run
in a transaction, so such migrations are marked `-- +goose NO TRANSACTION` (goose supports this per file).
Indexes on partitioned parents are created `ON ONLY` the parent, then `CONCURRENTLY` on each
partition and attached.

*Note (#601):* migration 13 builds `alert_events_pending` without `CONCURRENTLY`, marked
`squawk-ignore require-concurrent-index-creation`: `alert_events` is small (consumed rows are pruned
after 7 days), the build runs under the migration's 5 s `lock_timeout`, and an evaluator commit it
blocks fails and is retried, while the migration stays one transaction with its triggers.

*Note (#992):* migration 57 builds three indexes of `audit_events` without `CONCURRENTLY`, and one that is empty at first. It stops before it changes anything if the
partitions that lack a valid matching index are over 1 GB together; an operator then builds them `CONCURRENTLY` on each partition, and the migration attaches them.

*Note (2026-12-04, #575):* an index that a migration needs only for speed MAY be left out of the
migration and built by `pulsus-dash migrate` after the migrations, as maintenance: `CREATE INDEX
CONCURRENTLY IF NOT EXISTS` outside any transaction, an `INVALID` leftover of a failed build dropped
(`DROP INDEX CONCURRENTLY`) and built again. The migration then stays metadata only and adds no
schema version for the index, so the previous binary keeps its N+1 window; queries are correct
without the index, only slower, until it exists. The same step validates a `CHECK` a migration added
`NOT VALID` (`VALIDATE CONSTRAINT` in its own transaction, SHARE UPDATE EXCLUSIVE). Migration 17's
`notify_alerts_key` and `notify_alerts_route_ids_check` are handled this way
(the leader runs as `pulsus_app`, which cannot create an index, so it is `migrate`, run as the owner).

*Note (#576, extends the #575 note):* an index on a table that already holds rows is not built by a migration either: `migrate`
builds it after the migrations, outside any transaction (`ensureFollowUpIndexes`, `CREATE INDEX
CONCURRENTLY`), so the migration stays metadata only within the previous binary's N+1 window. An
`INVALID` leftover of a failed build, or one whose `pg_get_indexdef` differs, is dropped
concurrently and built again; a valid one is left alone. On a partitioned table the index is
created `ON ONLY` the parent and the class parent, built concurrently on each leaf (replacing an
invalid or unattached one) and attached; the step fails unless every index ends valid, and a leaf
created later inherits it. Queries are correct without these indexes, only slower. #575's and #576's steps run in one list on one connection; #576's indexes are
`alert_instances_active (org_id, rule_id, labels_hash) WHERE state <> 'normal'` and
`alert_transitions_rule (org_id, rule_id, at, id)`. #792's is `alert_transitions_open (org_id, at, id)
WHERE kind = 'state' AND to_state IN ('firing','nodata','error')`, the starts of the alert events
(T16-043), under every retention class: the class parents that exist are indexed `ON ONLY` and
attached, and a class created later inherits it. #851's is `notification_deliveries_group (org_id,
contact_point_id, group_key, at)`, a group's own attempts at a contact point, built in the same way: which
alerts are new to a group's ticket (`ToldInGroup`) is asked within 900 ms, however many messages the
contact point's other groups sent. The status is not in it, so that the update that ends an attempt can
leave the indexes alone. A follow-up statement whose lock conflicts with writes (`ON ONLY`, `ATTACH`, `DROP INDEX` of a parent) MUST
NOT wait for it longer than about 1.5 s for one lock at a time: every later write waits behind it. It is tried again after a
pause, within an overall limit (#851).

#### T11-014 — Backfills are jobs
**MUST** — Data backfills MUST be idempotent, batched jobs (`backfills` table with a cursor), not
migrations, so a 10⁷-row backfill never holds a migration lock.

#### T11-015 — Migration runner and compatibility window
**MUST** — The runner is `pulsus-dash migrate`, run by a Helm pre-upgrade Job
([T19](T19-deployment.md) §4.5). It MUST take `pg_advisory_lock(<constant>)`, and MUST refuse to
start if the database is *ahead* of the binary by more than the N+1 compatibility window. Replicas at
start-up MUST check `goose_db_version` and refuse to serve if the schema is older than they require.

#### T11-016 — Document upcasters are golden-tested
**MUST** — Every historical `schema_version` fixture MUST upcast to the current version in CI.

The web client may be older than the server. For a board, it MUST take a member it doesn't know, and from board spec v40 on a value it doesn't know
of a member with a list of values (a kind of panel or of variable, an option, a state, a unit), for a newer version's. A wrong type, a number out
of its limits or a text too long is none. The rules themselves say which lists they ask (`boards/listed.ts`), so there is no second list to keep.
For such a board the client writes nothing and draws what its own rules allow of each panel: without the setting, and with a note; a threshold's
state that it doesn't know, or a value mapping's, is Unknown, and nothing that is left out makes a bad value a good one. A list of value mappings ends at a match that it doesn't know; in a field's
(T28-005) nothing is judged then, and a line loses its mappings when anything of its fields is taken out. **A cut panel MUST judge nothing** (#423): where a key that it doesn't know was
taken out anywhere in a panel, or anything of its fields or thresholds, or where the panel's unit is one that it doesn't know, the panel has no thresholds, its fields have none of their own, no mappings and no colour, and the figures stay. Lines and bars over time keep
theirs. A setting that gives values a state is released only after the clients that do this. A panel of an unknown kind, language or query, and what uses a variable that it doesn't
understand, says so instead (`unit:board-newer-values`). On any board, a panel that throws while it is drawn MUST NOT take the board with it: it
says so in its place, and is tried again with its next data (`unit:panel-boundary`).

An open page SHOULD hear of an update: the server names its commit to callers who are known ([T18](T18-security.md) T18-002), and a page of another commit offers to reload, once only other
commits have answered for 2 minutes, until only its own have for as long. It MUST NOT reload by itself, nor say so when either side doesn't know its commit (`unit:another-version`, `unit:updated-hint`).

### 4.9 Config-as-code: YAML, Git sync, Terraform

**YAML format.** Each versioned kind has a documented resource envelope:

```yaml
apiVersion: dash.pulsus.io/v1
kind: Board                       # Board|LensTemplate|Perspective|AlertRule|SLO|ContactPoint|NotificationPolicy|Journey|Folder|DataScope|Silence
metadata: { uid: payments-overview, folder: payments, labels: {team: payments} }
spec: { … }                       # same JSON Schema as board_versions.spec
```

JSON Schemas are taken from the components of `api/openapi.yaml` and published, so editors and CI can
validate. Secrets in YAML are always references (`secretRef: vault://kv/pulsus/slack#token`), never
values. Export → import → export MUST yield byte-identical canonical YAML (ENT-023).

**Canonical YAML encoding** (#672; every kind; first built for `AlertRule` by Go
`internal/alerting/ruleyaml` and TS `client/src/alerts/ruleYaml.ts`, held to
`wire/fixtures/alert-rule-yaml/`). A document is written from the object's canonical JSON by a fixed,
hand-written encoder, never by a general YAML library, so its bytes are pinned:

| Element | Output |
|---|---|
| Document | `---\n`, then `apiVersion`, `kind`, `metadata` (`uid`, `folder`), `spec`, in that order. Each line ends in `\n`, with no trailing spaces, no comments and no document end marker; a stream is its documents by uid in byte order (zero documents: an empty body) |
| `metadata.folder` | The folder's uid |
| Spec key order | Sorted by UTF-16 code units (RFC 8785; the JS default sort) at every depth; never insertion order |
| Mapping member | `key: <scalar>`, or `key:` then the non-empty child block indented 2 more |
| Sequence under a key | Items at the key's indent + 2: `- <scalar>`; a mapping item puts its first member on the dash line and the rest at the dash's indent + 2; a sequence item is `-`, newline, its child at + 2 |
| Empty mapping / sequence | `{}` / `[]` inline |
| String | Always double-quoted. `"` → `\"`, `\` → `\\`, U+000A `\n`, U+0009 `\t`, U+000D `\r`; every other U+0000–U+001F, U+007F–U+009F, U+2028, U+2029 and U+FEFF → `\uXXXX` (uppercase hex); everything else raw UTF-8 |
| Number | The canonical JSON number text verbatim (Go `json.Number`; TS `String(n)`, RFC 8785 for a double) |
| Boolean | `true` / `false` |
| null | Refused: the canonical form omits absent members |
| Key | Plain if it matches `^[A-Za-z_][A-Za-z0-9_]*$` and its lowercase form is not one of `y n yes no on off true false null`; otherwise quoted as a string |

Empty optional members are omitted, as in the canonical JSON: a standalone rule has no `links` key
(mockup 50's `links: []` is illustrative).

**Reading YAML back** (#682; `internal/alerting/ruleyaml` `ParseStream`). An import reads a stream
strictly: only what the encoder above writes, plus plain scalars a hand edit may leave.

| YAML | Result |
|---|---|
| Empty document (`---` alone) | Skipped, not counted |
| Root not a mapping; keys other than exactly `apiVersion` (`"dash.pulsus.io/v1"`), `kind` (`"AlertRule"`), `metadata` {`uid`, `folder`}, `spec` (a mapping) | `import.document.{notMapping,unknownKey,required,apiVersion,kind,type}` |
| `metadata.uid` / `.folder` not matching `^[a-z0-9-]{1,40}$` (empty too) | `import.metadata.{uid,folder}.invalid`; never classified or written |
| Alias, anchor, `<<` key, explicit tag, duplicate key, nesting past 64, non-scalar key | `import.yaml.{alias,anchor,merge,tag,duplicateKey,tooDeep,key}`; never expanded |
| Key | The scalar's text, whatever tag it resolves to |
| Mapping, sequence, string or date, `true`/`false`, null | Object, array, string of the text, boolean, `null` (which the spec refuses) |
| Integer or float | Its text verbatim when it matches `^-?(0\|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$`, else `import.yaml.number` (`+1`, `.5`, `0x1F`, `.inf`) |

Each refusal is at its JSON pointer from the document root, at most 50 per document; a body that is
not YAML is refused whole with the 0-based document and line, and over 500 documents with their
count.

**Git sync** (M-UI6). Each repo binding is in `git_repos`, and the layout is
`<path>/<kind>/<folder>/<uid>.yaml`. Three modes:

| Mode | Behaviour |
|---|---|
| `pull` (Git → Dash) | A webhook or 60 s poll reads the commit. Changed files are validated and applied as versions with `source='git'` and `source_ref=<sha>`, and the objects get `managed_by='git:<repo>'`. UI edits are **blocked** with a "managed by Git" badge; the "Propose change" action creates a PR instead. |
| `pr` (Dash → Git) | A UI save on a managed object becomes a branch + PR through the provider REST API (GitHub, GitLab, Bitbucket, Azure DevOps). It lands when the PR merges and the pull runs. The live object is unchanged until then. |
| `push` (Dash → Git, mirror) | Every save commits to a branch; Git is used for audit and backup only. |

- A file deleted in Git moves the object to trash. Objects are never deleted silently.
- Conflicts can only arise in `pr` mode, and they are resolved in Git.
- Git operations use `gix` (gitoxide) for fetch and read, plus provider REST APIs for commits and
  PRs. That avoids `git2`/libgit2's C dependency and a need to push over SSH. `gix`'s push support is
  still maturing (to be verified in M-UI6), and REST commits avoid needing it.

#### T11-019 — Managed objects cannot diverge
**MUST** — An object with `managed_by` set MUST NOT accept a direct UI or API write that would make
it diverge from its source: per folder policy the write is refused (`409 managed`) or turned into a
PR. The only writer for a `terraform`-managed object is a request carrying the Terraform provider's
token kind.

**Terraform provider** (M-UI6, [ADR-0011](../adr/0011-terraform-provider-in-go.md)). It is a thin
Go client of the same public REST API, generated where possible from the OpenAPI description, with
resources `pulsus_dash_board`, `_folder`, `_alert_rule`, `_slo`, `_contact_point`,
`_notification_policy`, `_silence`, `_team`, `_role`,
`_data_scope`, `_service_account`, `_api_token`, `_lens_template`, `_perspective` and `_journey`,
and data sources for users, teams and entities.
- Managed objects get `managed_by='terraform'`, which locks them in the UI like Git does.
- Board specs are passed as YAML/JSON strings (`spec = file("…")`), with a diff-suppress function
  on canonical JSON, so `terraform plan` after `apply` is empty.

### 4.10 Importers

`internal/importer` package, exposed as `POST /api/dash/v1/import/{dashboard|alerting}` and
as `pulsus-dash import` CLI.

#### T11-020 — Imports are dry-run first
**MUST** — Every import MUST first produce an `import_jobs.report` with each item marked `mapped`,
`approximated (note)` or `unmapped (fallback)`, and MUST commit nothing until the user accepts it.
Imported alert rules MUST start paused. For native YAML (§4.9, #682) the report is the stateless
dry run and its digest, recomputed under lock at commit (another digest: nothing written); no
`import_jobs` row. For dashboards (#888) the preview is the conversion without the write, in the client or the command
line; no `import_jobs` row.

**Existing dashboard JSON → Board** ([05](../product/05-visualisation-catalogue.md) §11). The converter is the client's
([ADR-0091](../adr/0091-one-dashboard-converter-in-the-client.md),
[T28](T28-field-configuration-and-import.md) T28-009); the server keeps the record of §4.3 and gives the board a uid of its
own:

| Source dashboard | Board |
|---|---|
| `uid`, `title`, `tags`, folder | the uid as the record's key; the others kept |
| `schemaVersion` | Older dashboards are upgraded first by our port of the source format's documented schema migrations, to the extent covered by a fixture corpus. Unknown versions are flagged. |
| `panels[].gridPos` (24 columns) | 12-col grid: `x/2`, `w/2` rounded, with heights preserved in rows. `collapsed` rows become collapsible sections. |
| `panels[].type` | Mapped per the [05](../product/05-visualisation-catalogue.md) §11 table. Unknown plugin → Table of the same query + report. |
| `targets[]` with datasource `{type, uid}` | Prometheus/Loki/Tempo/Pyroscope-type datasources map to a tenant binding chosen in the import dialog. The query text is kept verbatim and parsed by our parsers, and parse failures are reported. Other datasource types are unmapped. |
| `fieldConfig.defaults/overrides`, `options` | Units, thresholds, mappings, overrides, links, legend and tooltip ([05](../product/05-visualisation-catalogue.md) §10) |
| `transformations[]` | Mapped by `id` to local-engine transforms; unknown → report |
| `templating.list` | `query`, `custom`, `constant`, `interval`, `textbox` and `datasource` (→ tenant binding picker) map to variables. `adhoc` maps to Context filters. Repeat options map to viewport repeat. |
| `annotations.list` | Change-feed overlays where the query is LogQL/PromQL; others reported |
| `links` | Board links (URL allowlist, [T18](T18-security.md) §4.5) |
| Canvas panel JSON | Schematic ([05](../product/05-visualisation-catalogue.md) §8). Element actions → *unmapped*, because raw HTTP calls are replaced with audited actions. |

**Existing alerting provisioning → rules, contact points, policies** ([07](../product/07-alerting.md)
§7–§8). Input is the file-provisioning YAML (`apiVersion: 1`; `groups`, `contactPoints`,
`policies`, `muteTimes`, `templates`) or the Alerting provisioning HTTP API export.
- **Rules:** each rule's `data[]` holds query nodes and server-side expression nodes (reduce, math,
  threshold, classic condition). Single-query + reduce + threshold chains collapse to our `query +
  condition`. Math across queries becomes a multi-query rule with an expression. Anything else is
  reported.
- `for`, `keep_firing_for`, `noDataState` and `execErrState` map to our NoData/Error policies
  ([07](../product/07-alerting.md) Table 3.2). Labels, annotations and `folderUID` → folder are kept.
- **Contact points** map 1:1 for every type available at import time ([07](../product/07-alerting.md)
  Table 7.1; v1 at M-UI4, v2 at M-UI5). Types not yet available are listed as unmapped (ALR-059).
  Secrets present in the export (often redacted) produce *"secret required"* placeholders that block
  activation until filled.
- **Policies** keep the tree as-is, including `group_by`, timings (an imported `group_wait: 30s` is
  kept, not replaced by Dash's default), `matchers`/`object_matchers`, `mute_time_intervals` and
  `continue`.
- **Templates:** Go templates are kept. Our renderer is Go-template-compatible
  ([T16](T16-alert-evaluator.md) §4.11), and functions with no equivalent are reported.
- **Imported rules start paused**, with a "backtest before enabling" prompt that uses the live
  backtest ([07](../product/07-alerting.md) §4).

### 4.11 Retention

#### T11-008 — Native time partitioning, retention by DROP
**MUST** — Every high-volume time-series table (§4.13, `audit_events`, `rule_eval_stats`,
`entities`, `entity_edges`) MUST be natively partitioned by time (`PARTITION BY RANGE`), and
retention MUST be enforced by detaching and dropping whole partitions, never by bulk `DELETE`.
Partition maintenance is Dash's own job (about 300 lines in `dash-store::partitions`), run by the
`worker` role under a `job_leases` lease; it MUST NOT depend on `pg_partman`, `pg_cron` or
TimescaleDB, which not every managed Postgres offers.

*Until that job exists (#61, 2026-11-20):* `audit_events` is the first partitioned table. The
`SECURITY DEFINER` function `pulsus_audit_partitions_maintain(months)` (owned by `pulsus_owner`,
`search_path = pg_catalog, pg_temp`, every name qualified, executable by `pulsus_app`, months 1–12)
creates the class-13 leaves `audit_events_r13_YYYY_MM` for the current UTC month and 3 months
ahead, and detaches and drops a leaf once it is over for every organisation (T11-009; until #992: 13 months). `migrate`
calls it on every run, and `serve` at start and then every 24 h (1 h after a failure). Leaves are
validated, never trusted by name: a relation with a leaf's name that is not an ordinary table, a
direct child of `audit_events_r13`, owned by `pulsus_owner`, with exactly the month's bounds, fails
the call with `audit_partition_collision` (SQLSTATE `PD001`). Migration 2 revokes `CREATE` on
`public` from `PUBLIC`, `pulsus_app` and `pulsus_maint`; it, and every later `migrate`, fails with
`schema_create_grant` (SQLSTATE `PD002`) while any role other than `pulsus_owner` may create in
`public`.

*Retention classes (#641, migration 25):* the alerting maintenance drops an expired leaf of any
class parent only after it locks the class parent (`ONLY`) and the leaf in `ACCESS EXCLUSIVE` mode
(5 s lock timeout; an insert locks the class parent before its leaf, so the order is the same) and
then probes, under that lock, for rows an organisation of another class still needs (rows of that
class at or above the organisation's own floor, not yet moved). A leaf with such rows is **held**
(kept, no time limit); one not locked within 5 s is **busy** and retried on the next run. Both are
counted (`held`, `busy`) and exported ([T19](T19-deployment.md) §4.10).

#### T11-009 — Per-org retention through retention classes
**MUST** — Per-org retention MUST be implemented as **retention classes**: each derived-state table
is `PARTITION BY LIST (rclass)`, and each class is sub-partitioned `BY RANGE` on time. Every row is
stamped at insert with its org's current class for that domain (from `retention_policies`, read
once per transaction by `pulsus_bind_org`, which sets `pulsus.rclass.<domain>`; inserts stamp
`pulsus_rclass('<domain>')`, and an unset class fails the insert). Dropping a class's expired time partition enforces that class's retention for every
org in it.

```sql
-- as built (#641, migration 25); audit since migration 59 (#992); the other domains (anomaly, pyramids,
-- change_events) are added with their tables
CREATE TABLE retention_policies (org_id uuid NOT NULL REFERENCES orgs (id),
  domain text NOT NULL, rclass bigint NOT NULL, changed_at timestamptz NOT NULL, changed_by uuid,
  floor_min timestamptz, converged_at timestamptz, back_until timestamptz, back_floor timestamptz,
  purged_rows bigint NOT NULL DEFAULT 0, moved_rows bigint NOT NULL DEFAULT 0,
  CHECK ((domain = 'alert_history' AND rclass IN (3,6,13,25,37))
      OR (domain = 'eval_health' AND rclass IN (30,90))
      OR (domain = 'audit' AND rclass IN (13,25,37,61,84))),
  PRIMARY KEY (org_id, domain));
-- the converge job's rotation: one row per (policy, unit), the policy version of the visit
CREATE TABLE retention_progress (org_id uuid NOT NULL, domain text NOT NULL, tbl text NOT NULL,
  last_worked_at timestamptz NOT NULL, clean boolean NOT NULL, changed_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, domain, tbl),
  FOREIGN KEY (org_id, domain) REFERENCES retention_policies ON DELETE CASCADE);

-- example: alert_transitions, class 13 (months), monthly sub-partitions
CREATE TABLE alert_transitions_r13 PARTITION OF alert_transitions
  FOR VALUES IN (13) PARTITION BY RANGE (at);
CREATE TABLE alert_transitions_r13_2026_11 PARTITION OF alert_transitions_r13
  FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
```

**Table 4.11a — Retention domains and classes**

| Domain | Tables | Partition grain | Classes offered | Default |
|---|---|---|---|---|
| `alert_history` | `alert_transitions`, `alert_transition_carries`, `notification_deliveries`, `notification_job_log`, `alert_notifications` | Month | 3, 6, **13**, 25, 37 months | 13 months ([07](../product/07-alerting.md) ALR-084) |
| `anomaly` | `anomaly_scores`, `anomaly_baselines` | Day | 7, 14, **30**, 90 days | 30 days ([11](../product/11-enterprise.md) Table 6.2) |
| `pyramids` | `pyramid_tiles` | Day | 3, **7**, 14 days | 7 days, regenerated on demand |
| `change_events` | `entity_change_events` | Week | 30, **90**, 180, 400 days | 90 days |
| `eval_health` | `rule_eval_stats` | Day | **30**, 90 days | 30 days |
| `audit` | `audit_events`, all in the partitions of class 13 | Month | **13**, 25, 37, 61, 84 months | 13 months |

Fixed classes keep the partition count bounded (worst case for one table: the sum of its classes'
periods, e.g. 84 monthly partitions for `alert_history`) regardless of org count; partitions are
created only for classes that at least one org uses.

*The audit log (#992, migration 59):* an entry can't be moved, so all stay in the partitions of class 13, and a class is a floor only. A month MUST NOT be dropped before it is over for every organisation. What is hidden of one that keeps less stays on disk for that long.
A shorter class MUST be confirmed after the caller was told the new floor and how many entries go, the confirmation MUST be of what was told (if the class has changed since, it MUST be refused, also where the new one would now be longer), and for 7 days nothing that it hides is dropped and every longer class shows it again, whatever was chosen in between. The database MUST see to those 7 days itself, whoever changes the row. After a jump of its clock, or days without a run, nothing is dropped until the runs have gone on for a day. An access token MUST NOT change the class. A change and a drop exclude each other by a lock. If the
function that drops can't read the policies or the log, it MUST fail and drop nothing.

#### T11-010 — Expired rows are invisible before they are dropped
**MUST** — A partition is dropped only when its whole range is older than its class's retention, so
up to one partition grain of expired rows can still exist on disk. The RLS policy of every
retention-managed table MUST therefore also filter on the org's **retention floor**
(`at >= pulsus_floor('<domain>')`, set by `Db::tx` to `now() − retention`), so the application
never sees a row older than the org's retention. An unset floor yields `NULL`, which hides every row
(fail closed).

```sql
CREATE POLICY org_isolation ON alert_transitions
  USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history'))
  WITH CHECK (org_id = pulsus_org());
```

*As built (#641, migration 25):* the policy of every retention-managed alerting table also
requires the organisation's **committed policy floor**, so the database enforces it for every
binary, the previous release included:

```sql
USING (org_id = pulsus_org() AND at >= pulsus_floor('alert_history')
       AND at OPERATOR(public.>=|) (SELECT pulsus_policy_floor('alert_history')))
```

`pulsus_policy_floor` reads the organisation's `retention_policies` row (the default class without
one) and no session setting, so no session can lower it; as an uncorrelated scalar subquery it runs
once per statement (an InitPlan) against the statement's snapshot, so under `READ COMMITTED` a
change applies from a bound transaction's next statement. `>=|` is `timestamptz >=`
(`timestamptz_ge`, leakproof) with the estimator `neqsel`, which estimates that nearly every row
passes the unknown InitPlan value; row estimates, index conditions and partition pruning come from
the session floor. Trade-off: for a session whose floor is below the policy's (a previous-release
binary, or a hand-set value) the policy floor is enforced by a filter rather than by pruning:
correct, only slower. A floor is `greatest(now − retention, floor_min)` in UTC.

**Changing an org's retention:**
- **Shorter:** new rows get the new class at once; the floor hides older rows at once; the
  converge job deletes that org's rows of other classes below the new floor **and moves the rest**
  to the new class.
- **Longer:** new rows get the new class; `floor_min` keeps the shorter class's floor of the change,
  so rows that had already expired under the old retention stay hidden (they may already be
  dropped); the converge job moves the org's other rows to the new class.
- **The converge job** is `pulsus_retention_converge(unit, lim)`, a `pulsus_owner` definer (not
  `pulsus_maint`): it locks the policy row, then, only while `pulsus.retention_converge` is set and
  only for the bound organisation, purges and moves batches of at most 10,000 rows (1,000 jobs),
  oldest first, `FOR UPDATE SKIP LOCKED`, each move one `DELETE … RETURNING` into `INSERT`
  statement. Live rows are skipped: a live delivery job's rows, and the current and previous
  hour's stats (merged on conflict). `notification_job_log` and `alert_notifications` move **per
  job as one unit**, so every commit leaves a job's log row and members in one class. Every
  (policy, unit) pair is re-checked on every daily run, least recently worked first, with its own
  quota; the unit's progress (`retention_progress`) is written under the policy row's lock with
  its `changed_at`, and a change is marked converged (and audited) only when every unit is clean
  under the current version. Late writes in an earlier class are moved by the next run; their
  leaves are held meanwhile (T11-008).

#### T11-021 — Partitions exist ahead of time
**MUST** — The maintenance job MUST keep partitions created at least 2 grains ahead (7 days ahead
for daily tables) for every class in use, and there MUST be no `DEFAULT` partition. A horizon below
1 grain MUST raise a self-telemetry alert ([T19](T19-deployment.md) §4.10); an insert that finds no
partition fails loudly rather than landing in a catch-all.

*Audit partitions (#61, 2026-11-20):* until the self-telemetry exporter publishes the same state, the
low-horizon alert is the `/readyz` check `audit_partitions` plus the error record
`audit_partition_horizon_low`. The check is `unknown` before the first maintenance run; `error`
(503) after 3 consecutive failed runs or when the current month has no valid leaf; `low` (200)
after 1 or 2 failed runs or with a horizon of 0 or 1 month, below the 2 grains this rule requires;
otherwise `ok`. Operators alert on `audit_partitions != ok`.

*Retention classes (#641):* for each alerting table and class in use (the domain's default and
every class in `retention_policies`) the maintenance creates the class parent `<table>_r<class>`
when absent and keeps its leaves from the class's retention back (the **past window**, where the
converge job moves older rows) to the horizon: months −class … +3, days −class … +7. A relation with
a class parent's or leaf's name that is not the expected partition fails with `PD001`.

**Table 4.11b — Retention of other tables**

| Table | Default retention | Mechanism |
|---|---|---|
| `entities`, `entity_edges` | 30 d after `last_seen_day` (EST-046) | Daily partitions, dropped |
| `alert_events` outbox | 7 d after consumption | Batched delete (small, unpartitioned) |
| `delivery_jobs`, `nflog` | Until done; `nflog`: the rows of an open lineage but the latest, and closed lineages (or ones whose latest row is `all_resolved`) with their rows, `repeat_interval` + 1 d after that row (#601) | Batched delete, at most 10,000 rows per organisation and table per daily run |
| `notify_alerts` (episodes) | Until no deadline needs them; those of deleted groups at the daily run | Deleted by the dispatcher's flush; batched delete |
| `sessions`, `kiosk_pairings` | Expiry + 1 d | Batched delete |
| `*_versions` | All (or org policy) | Pruning job keeps head and tagged versions |
| Trash (`deleted_at`) | 30 d | Hard delete |
| `tool_call_log` payloads | 90 d (payload artefact); row 13 months | Artefact lifecycle (§4.15) |
| Investigations, incidents | Indefinite | — |

### 4.12 Backup/restore & HA

- **HA:** one primary + ≥ 1 synchronous standby, run with CloudNativePG or Patroni on Kubernetes,
  or a managed service (RDS/Aurora Multi-AZ, Cloud SQL HA, Azure Flexible Server). Dash needs only
  a single read-write endpoint. Read replicas are optional, for the audit viewer and import
  dry-runs.
- **Backups:** continuous WAL archiving + daily base backups (pgBackRest, or CNPG's Barman Cloud),
  35-day PITR. Targets: **RPO ≤ 5 min** with WAL shipping (≈ 0 with a synchronous standby for
  failover), **RTO ≤ 30 min** for a typical (< 50 GB) database. With derived state, the L profile
  database is ≈ 1 TB (§6.2), so its RTO is dominated by base-backup restore; L installs SHOULD use
  storage snapshots plus WAL replay (target RTO ≤ 60 min).
- **Key dependency:** `secrets` ciphertext is useless without the KEK ([T18](T18-security.md)
  §4.8). Backup runbooks must cover KEK availability. A restore drill without the KEK is a
  deliberate test case.
- **Logical export:** `pulsus-dash export --org <slug>` writes a YAML bundle of all versioned kinds
  plus identity metadata without secrets. It is used for org migration between cells and as an
  "escape hatch" backup. `import` is its inverse. Derived state is not part of the logical export;
  an org move copies it with `COPY … TO STDOUT (FORMAT binary)` per table, filtered by `org_id`.
- **Restore semantics:** after a PITR, alert instance state may be behind the last transition. On
  start, the evaluator reconciles `alert_instances` against the latest `alert_transitions` row per
  instance (same database, same snapshot) and then re-evaluates ([T16](T16-alert-evaluator.md)
  §4.3).

### 4.13 Dash-derived state (ADR-0012)

#### T11-007 — Derived state only in Postgres
**MUST** — Alert transitions and their carries, notification deliveries, notification job logs and per-alert
notification rows, anomaly baselines and scores, entity change events and fallback pyramid tiles
MUST be stored only in the tables of this section. No code path in
Dash MAY write them to PulsusDB ([ADR-0012](../adr/0012-derived-state-in-postgres.md)); the only
PulsusDB writes are self-telemetry and the optional audit export ([T19](T19-deployment.md) §4.10).

All tables in this section are `PARTITION BY LIST (rclass)` with `BY RANGE` time sub-partitions
(§4.11), under the floor-filtered RLS policy of T11-010, and are written only by fenced jobs
(T11-011).

#### 4.13.1 `alert_transitions`

One row per state transition **or flag change** (ack, unack, silence on/off, maintenance on/off,
flapping on/off) of an alert instance. Each row closes the interval that began at `from_since`, so
a state-over-time query is an interval-overlap scan with no look-back.

```sql
CREATE TABLE alert_transitions (
  org_id uuid NOT NULL, rclass smallint NOT NULL, at timestamptz NOT NULL, id uuid NOT NULL,  -- UUIDv8 (below)
  rule_id uuid NOT NULL, rule_version int NOT NULL, labels_hash bytea NOT NULL,
  kind text NOT NULL CHECK (kind IN ('state','flag')),
  from_state text, to_state text NOT NULL,          -- Table 3.2 names of 07
  from_since timestamptz NOT NULL,                  -- start of the interval this row closes
  flags_before smallint NOT NULL, flags_after smallint NOT NULL,
  active_at timestamptz,                            -- Pending start (ALERTS_FOR_STATE value)
  value double precision, threshold double precision, severity text NOT NULL,
  entity_id uuid, tenant_binding_id uuid NOT NULL, incident_id uuid,
  actor_kind text, actor_id uuid,                   -- for ack / silence / maintenance changes
  labels jsonb NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, at, id)
) PARTITION BY LIST (rclass);                        -- each class: RANGE (at), monthly
CREATE INDEX ON alert_transitions (org_id, rule_id, labels_hash, at);       -- instance / rule history
CREATE INDEX ON alert_transitions (org_id, incident_id, at) WHERE incident_id IS NOT NULL;
CREATE INDEX ON alert_transitions (org_id, entity_id, at);                  -- Lens, viewport bands, scope filter
CREATE INDEX ON alert_transitions (org_id, from_since);                     -- interval overlap (§5.3)
```

Row size ≈ 1 KB including `labels` and index entries (the ADR-0012 reference figure).

*#694 (migration 33), `incident_id`:* written once, by the incident grouper, on a `state` row it
folds: an Enter's row with the incident it touched, a Leave's with the incident it left (T16
§4.6.1); never on a `flag` row, never changed. `GRANT UPDATE (incident_id) ON alert_transitions TO
pulsus_app` is the app role's only UPDATE on the table: every other column stays append-only
(42501), and the org-isolation policy applies.

*#640 (migration 23), human rows:* an ack or unack writes one `flag` row from the API replica that
took it (unfenced, `fencing` 0): a random UUIDv4 id, `actor_kind` and `actor_id` set, `from_state`
= `to_state` = the instance's state, `from_since` = the start of its episode (its `state_since`),
`flags_before`/`flags_after` differing in bit 0, `value` = the instance's last value, the head's
severity and the binding of the instance's newest row. A human row closes no interval: the
state-at query (#666) excludes it.

*#666 (migration 30), row timers:* the table gains `state_since`, `fired_at` and `resolved_at`
(`timestamptz`, nullable, no default). The leader writes them, and the instance's `entity_id`, on
every row as the same tick upserts
them on the instance, so a row holds the instance's timers at its tick, never the next tick's; a
human row and every row of the previous release leave them `NULL`. The state at a past time (§5.3)
refuses an opening row without `state_since` (`olderRelease`) and reconstructs nothing. The
retention converge's move copies them.

*#569 (migration 9):* the table gains `data_status text NOT NULL` (`ok`, `noData`, `error`; T16 §4.4
note 8), `rclass` and `rule_version` are `bigint`, and `id` is deterministic: the first 16 bytes of
SHA-256 over `"h1"` and the outbox key's inputs (organisation, rule, `labels_hash`, from, to, tick),
as a UUIDv8, so a re-run of a tick inserts nothing (`ON CONFLICT DO NOTHING`).

#### 4.13.2 `notification_deliveries`

One row per delivery **attempt**, plus one row per routing **decision** that suppressed a
notification (muted, silenced, inhibited, coalesced into a digest), so per-alert notification
status and the routing Sankey are computed from one table.

```sql
CREATE TABLE notification_deliveries (
  org_id uuid NOT NULL, rclass smallint NOT NULL, at timestamptz NOT NULL, id uuid NOT NULL,
  incident_id uuid, rule_id uuid, labels_hash bytea, group_key bytea NOT NULL,
  route_id text NOT NULL, route_path text[] NOT NULL,          -- Sankey (ALR-071)
  contact_point_id uuid, integration_idx smallint, integration_kind text,
  attempt smallint NOT NULL,                                   -- 0 for decision rows
  status text NOT NULL CHECK (status IN ('delivered','retrying','failed','rate_limited',
                                         'coalesced','muted','silenced','inhibited','test')),
  reason text,                                                 -- e.g. 'quiet hours weekends'
  response_code int, response_excerpt text,                    -- ≤ 512 B, redacted
  latency_ms int, payload_hash bytea, error text, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, at, id)
) PARTITION BY LIST (rclass);                                  -- each class: RANGE (at), monthly
CREATE INDEX ON notification_deliveries (org_id, contact_point_id, at);     -- health, "Last 7 d"
CREATE INDEX ON notification_deliveries (org_id, incident_id, at) WHERE incident_id IS NOT NULL;
CREATE INDEX ON notification_deliveries (org_id, rule_id, labels_hash, at);
-- notification_deliveries_group (org_id, contact_point_id, group_key, at): built by migrate, CONCURRENTLY (T11-013 note)
```

Row size ≈ 0.5 KB. Same retention domain as transitions (ALR-084).

*#572 (migration 11, [ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md)):*
- **Columns.** `rclass`, `attempt`, `response_code` and `latency_ms` are `bigint`, and there is no
  `response_excerpt`: no response body text is kept (T16-016). The table adds `job_id`,
  `error_class`, `response_content_type` (`json`, `text`, `html`, `xml`, `other`, `none`) and
  `response_length`.
- **Statuses.** `status` adds `in_flight` (a send started), `unknown` (its claim expired first)
  and `expired` (a decision row of a job past its lifetime).
- **Index.** `(org_id, job_id, attempt)`. `(job_id, attempt)` is unique by construction: the
  attempt number is incremented under the job row's lock by the statement that writes the mark.
- **Grants.** `pulsus_app` holds `SELECT, INSERT` and `UPDATE` of the outcome columns only
  (`status`, `response_code`, `response_content_type`, `response_length`, `latency_ms`, `error`,
  `error_class`).
- **Partitions.** Class 13 leaves are kept by `pulsus_alerting_partitions_maintain()`: monthly,
  3 ahead, 13 months.

*#600:* a test send's attempt row has status `test` and its job's `job_id`; the API reads the
job's last attempt (attempt ≥ 1) by `(org_id, job_id, attempt)` for its answer, and a job with an
`in_flight` row counts as a pending test.

*#662 (migration 31):* `send_seq bigint`, nullable and without a default (metadata only,
T11-014): a push attempt's send sequence (§4.6), NULL for every other kind.

#### 4.13.3 `anomaly_scores` and `anomaly_baselines`

The anomaly sweep (a per-tenant [T06](T06-bff-architecture.md) job, every 30 s) keeps scores in memory and persists them at
**5-minute resolution** (the maximum score in each 5-minute bucket, so peaks survive). To avoid
per-point rows and update churn, closed hours are written once as immutable **hour blocks**; the
open hour lives in a small upserted table.

```sql
CREATE TABLE anomaly_scores (                       -- immutable hour blocks
  org_id uuid NOT NULL, rclass smallint NOT NULL, hour timestamptz NOT NULL,
  tenant_binding_id uuid NOT NULL, entity_id uuid NOT NULL, signal smallint NOT NULL,  -- signal dictionary
  scores real[] NOT NULL CHECK (cardinality(scores) = 12),    -- 5-min slots; NaN = not computed
  model_version int NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, hour, entity_id, signal)
) PARTITION BY LIST (rclass);                                  -- each class: RANGE (hour), daily
CREATE INDEX ON anomaly_scores (org_id, entity_id, signal, hour);

CREATE TABLE anomaly_scores_open (                  -- current hour, upserted every 5 min
  org_id uuid, tenant_binding_id uuid, entity_id uuid, signal smallint, hour timestamptz,
  scores real[] NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, entity_id, signal)) WITH (fillfactor = 50);

CREATE TABLE anomaly_baselines (                    -- one fitted model per entity × signal × day
  org_id uuid NOT NULL, rclass smallint NOT NULL, valid_from timestamptz NOT NULL,
  tenant_binding_id uuid NOT NULL, entity_id uuid NOT NULL, signal smallint NOT NULL,
  model_version int NOT NULL, trained_window tstzrange NOT NULL,
  profile bytea NOT NULL,          -- Arrow IPC, zstd: weekly profile at 5-min slots (expected) + hourly scale
  fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, valid_from, entity_id, signal)
) PARTITION BY LIST (rclass);                                  -- each class: RANGE (valid_from), daily
CREATE INDEX ON anomaly_baselines (org_id, entity_id, signal, valid_from);
```

- At hour close, the sweep owner inserts the hour block and deletes the `anomaly_scores_open` row in
  one fenced transaction. The `pulsus_anomaly_score` virtual source reads both (§5.3).
- Baselines are refit hourly in memory and **persisted at most every 6 h** (a new row per day, then
  replaced in place only when the fit drifts beyond tolerance), so "as of then" re-runs (AI-015)
  and score explanations use the baseline that was active at that time.

#### 4.13.4 `entity_change_events`

Changes that **Dash derives**: version transitions (R8 fallback), executed actions
([T18](T18-security.md) §4.7), detected new log patterns and error types, scaling and failover
inferred from inventory. Changes that arrive as customer telemetry stay in PulsusDB and are only
read. Both are merged by the change feed ([T12](T12-entity-catalogue.md)).

```sql
CREATE TABLE entity_change_events (
  org_id uuid NOT NULL, rclass smallint NOT NULL, at timestamptz NOT NULL, id uuid NOT NULL,
  tenant_binding_id uuid NOT NULL, entity_id uuid, entity_key text NOT NULL,
  kind text NOT NULL,              -- version | config | flag | scale | failover | pattern_new | error_new | action
  summary text NOT NULL, before jsonb, after jsonb, author text, ref_url text,
  source text NOT NULL,            -- derived | action
  dedup_key bytea NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, at, id)
) PARTITION BY LIST (rclass);                                  -- each class: RANGE (at), weekly
CREATE INDEX ON entity_change_events (org_id, entity_id, at);
CREATE UNIQUE INDEX ON entity_change_events (org_id, rclass, at, dedup_key);   -- idempotent re-derivation
```

#### 4.13.5 `pyramid_tiles`

Fallback health pyramids for when PulsusDB cannot serve rollups (R4 absent): compressed Arrow tiles,
one row per entity × signal × level × tile, retained 7 days **after build** and regenerated on
demand. Partitioning is on `built_at`, so a coarse tile for an old window is not dropped the moment
it is built.

```sql
CREATE TABLE pyramid_tiles (
  org_id uuid NOT NULL, rclass smallint NOT NULL, built_at timestamptz NOT NULL, id uuid NOT NULL,
  tenant_binding_id uuid NOT NULL, entity_id uuid NOT NULL, signal smallint NOT NULL,
  level smallint NOT NULL,                     -- 60 | 720 | 7200 | 86400 s (PulsusDB lattice; 10 s live is not stored)
  tile_start timestamptz NOT NULL, buckets smallint NOT NULL,   -- 240 buckets per tile
  complete bool NOT NULL,                      -- false for the tile containing now
  arrow bytea NOT NULL,                        -- Arrow IPC record batch, zstd; schema per signal (T04)
  schema_version int NOT NULL, fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, built_at, id)
) PARTITION BY LIST (rclass);                  -- each class: RANGE (built_at), daily
CREATE INDEX ON pyramid_tiles (org_id, tenant_binding_id, entity_id, signal, level, tile_start, built_at);
ALTER TABLE pyramid_tiles ALTER COLUMN arrow SET STORAGE EXTERNAL;   -- already compressed: no TOAST recompression
```

A lookup takes the newest `built_at` per `(entity, signal, level, tile_start)`; rebuilding a tile
inserts a new row, and the superseded one expires with its partition.

#### 4.13.6 `notification_job_log` and `alert_notifications`

What was sent for each alert (#576 part A, ALR-068): one log row per frozen notification job and
one row per alert its frozen body actually carries, written by the delivery worker in the
transaction that freezes the body ([ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md)).
Same retention domain as the transitions (`alert_history`, 13 months).

```sql
CREATE TABLE notification_job_log (org_id uuid NOT NULL, rclass bigint NOT NULL,
  at timestamptz NOT NULL,                            -- delivery_jobs.created_at
  job_id uuid NOT NULL, contact_point_id uuid NOT NULL, integration_uid text NOT NULL,
  integration_kind text NOT NULL, route_id text NOT NULL, reason text NOT NULL,
  alerts bigint NOT NULL, truncated bigint NOT NULL,  -- payload alerts; dropped by maxAlerts or size
  outcome text NOT NULL CHECK (outcome IN ('retrying','delivered','failed','expired')),
  attempts bigint NOT NULL, frozen_at timestamptz NOT NULL, finished_at timestamptz,
  PRIMARY KEY (org_id, rclass, at, job_id)) PARTITION BY LIST (rclass);   -- each class: RANGE (at), monthly
CREATE INDEX ON notification_job_log (org_id, job_id);                    -- the attempts route
CREATE TABLE alert_notifications (org_id uuid NOT NULL, rclass bigint NOT NULL, at timestamptz NOT NULL,
  job_id uuid NOT NULL, rule_id uuid NOT NULL, labels_hash bytea NOT NULL,
  starts_at timestamptz NOT NULL,                     -- the episode's start
  sent_as text NOT NULL CHECK (sent_as IN ('firing','resolved')),
  alert_state text NOT NULL CHECK (alert_state IN ('firing','nodata','error')),
  PRIMARY KEY (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at)) PARTITION BY LIST (rclass);
CREATE INDEX ON alert_notifications (org_id, rule_id, labels_hash, at);  -- an instance's notifications
CREATE INDEX ON alert_notifications (org_id, rule_id, at, job_id, labels_hash, starts_at);  -- a rule's notifications
```

- **Membership at freeze.** The members are the prefix of the integration's selected alerts the
  body carries: alerts dropped by `maxAlerts` or the 4 MiB body limit are counted in `truncated`
  and are not members. A test job, a job never frozen, a payload without alert keys (an older
  dispatcher) and a job frozen by an older worker write no rows (a rollout gap).
- **Outcome by trigger.** `delivery_jobs_job_log` (`AFTER UPDATE OF status, attempt, done_at`, when
  one of them changes, `kind = 'notification'`) runs `pulsus_notification_job_log()` as the
  invoker under RLS: `outcome` is the job's status with `pending` read as `retrying`, `attempts`
  its `attempt`, `finished_at` its `done_at`. Whichever binary retries, finishes or prunes the job,
  the log is final before the job can be pruned; the prune never touches it.
- **Partitions.** A member's `at` is its log row's, so a job's rows share a leaf and drop
  together. Both `_r13` parents are kept by `pulsus_alerting_partitions_maintain()` (monthly, 3
  ahead, 13 months, the same validation and PD001). RLS with the `alert_history` floor on the
  parents and `_r13`; the leaves are revoked from `pulsus_app`.
- **Grants.** `pulsus_app`: `SELECT, INSERT` on both, and `UPDATE (outcome, attempts,
  finished_at)` on `notification_job_log` (the trigger runs as the writer).

#### 4.13.7 `alert_transition_carries`, `alert_replay_coverage` and `alert_replay_hours`

*#666 (migration 30).* A **carry** is a full snapshot of a live (non-`normal`) instance written by
the leader in the tick transaction ([T16](T16-alert-evaluator.md) §4.3): at the first tick of a new
rule version without a History row (`rule`), and at the instance's checkpoint tick 24 h or more
after its episode start or last carry (`interval`). It is not a transition: no outbox event goes
with it (T16-007), the transition lists never show it, and the previous release never reads it.

```sql
CREATE TABLE alert_transition_carries (org_id uuid NOT NULL, rclass bigint NOT NULL, at timestamptz NOT NULL,
  id uuid NOT NULL,                                 -- UUIDv8: SHA-256("c1" ‖ org ‖ rule ‖ labels_hash ‖ tick)
  rule_id uuid NOT NULL, rule_version bigint NOT NULL,
  labels_hash bytea NOT NULL CHECK (octet_length(labels_hash) = 8),
  reason text NOT NULL CHECK (reason IN ('interval','rule')), state text NOT NULL, state_since timestamptz NOT NULL,
  flags smallint NOT NULL, data_status text NOT NULL,
  active_at timestamptz, fired_at timestamptz, resolved_at timestamptz, severity text NOT NULL,
  labels jsonb NOT NULL, entity_id uuid, tenant_binding_id uuid NOT NULL,
  acked_by uuid, acked_at timestamptz,              -- the episode's effective ack, copied in SQL
  fencing bigint NOT NULL,
  PRIMARY KEY (org_id, rclass, at, id)) PARTITION BY LIST (rclass);   -- each class: RANGE (at), monthly
CREATE INDEX alert_transition_carries_rule ON alert_transition_carries (org_id, rule_id, at);
```

It is in the `alert_history` domain (Table 4.11a): stamped with the organisation's class, kept and
dropped like `alert_transitions`, a converge unit of its own (`alert_transition_carries`), under the
two floors of T11-010 and the `retention_converge` and `retention_hold` policies. `InsertCarries`
runs after the tick's upserts and reads the ack from the instance row the upsert locked, so an ack
in flight waits for the tick and its own human row is newer than the carry. Size ≈ 0.5 KB a row;
one a day per live instance plus one per rule version.

`alert_replay_coverage` and `alert_replay_hours` (§4.6) are the leader's evidence that it
evaluated: a state-at read refuses a window with a run over 21 h that no hour covers.

### 4.14 Interaction with the virtual query sources

The planner ([T07](T07-scene-query-planner.md)) resolves the reserved selectors against these
tables and never sends them to PulsusDB. The read contracts T11 guarantees indexes for:

| Selector | Tables | Access path |
|---|---|---|
| `ALERTS`, `ALERTS_FOR_STATE` | `alert_instances` (open intervals) ∪ `alert_transitions` (closed intervals) | `at >= start AND from_since <= end`, by `(org_id, from_since)` / `(org_id, rule_id, labels_hash, at)` |
| `pulsus_anomaly_score` | `anomaly_scores` ∪ `anomaly_scores_open` | `(org_id, entity_id, signal, hour)` |
| `{source="pulsus-dash", kind="alert_transition"}` | `alert_transitions` | `(org_id, rclass, at)` keyset |
| `{source="pulsus-dash", kind="notification_attempt"}` | `notification_deliveries` | `(org_id, rclass, at)` keyset |
| `{source="pulsus-dash", kind="entity_change"}` | `entity_change_events` | `(org_id, rclass, at)` / `(org_id, entity_id, at)` |

Label names and PromQL semantics are fixed in [T16](T16-alert-evaluator.md) §4.7.

### 4.15 Large artefacts

#### T11-018 — Object storage is optional
**MUST** — Large immutable artefacts (evidence snapshots, flight-recorder segments, AI tool-call
payloads, rendered chart images, import uploads, vis modules, detached audit partitions) MUST be
referenced through `artefacts`. With object storage configured
([ADR-0009](../adr/0009-optional-object-storage.md)) the bytes go to the bucket; without it they
MUST go to `lo_blobs` in Postgres, with the tighter default retention below, and reopen identically.

```sql
CREATE TABLE artefacts (org_id uuid, id uuid, kind text, sha256 bytea NOT NULL, bytes bigint,
  store text NOT NULL CHECK (store IN ('object','postgres')), object_key text,
  expires_at timestamptz, created_at timestamptz, PRIMARY KEY (org_id, id));
CREATE TABLE lo_blobs (org_id uuid, artefact_id uuid, chunk int, data bytea NOT NULL,
  PRIMARY KEY (org_id, artefact_id, chunk));       -- 1 MiB chunks; bytea, not pg_largeobject (RLS-able)
```

`bytea` chunks are used rather than `pg_largeobject` because large objects cannot be put under
RLS. Without object storage, flight-recorder segments default to 30 days and chart images to 7
days.

## 5. Interfaces

### 5.1 Crates and APIs

- `internal/store` package *(revised 2026-11-19, ADR-0015)*: per-domain repositories (`BoardRepo`,
  `RuleRepo`, `HistoryRepo`, `DerivedRepo`, …) over `pgxpool.Pool` and the sqlc queries. All take
  an `OrgTx`, a transaction with `pulsus.org_id` and the retention floors set.

#### T11-023 — The repository is the only SQL path
**MUST** — `internal/store` MUST be the only package that issues SQL; other packages depend on its
repository interfaces. `depguard` bans `pgx` and the sqlc output outside `internal/store`.

- REST: `/api/dash/v1/{kind}` CRUD with `If-Match`; `/api/dash/v1/{kind}/{uid}/versions`,
  `/versions/{a}/diff/{b}`, `/versions/{n}/restore`; `/api/dash/v1/import/*`;
  `/api/dash/v1/export`; `/api/dash/v1/admin/retention` (per-domain class). The OpenAPI document
  `api/openapi.yaml` is written first and the server is generated from it (ADR-0015).

### 5.2 Cross-doc ownership

- **T10 (draft)** owns the semantics of the identity tables (§4.2).
- **[T12](T12-entity-catalogue.md)** owns `entity_schema`, `entity_overrides`, `entities`, `entity_edges`,
  `catalogue_snapshots`, `entity_change_events` and `label_mappings`.
- **T13 (draft)** owns `pyramid_tiles` content and the anomaly model inside `anomaly_baselines`.
- **T14 (draft)** owns `layout_positions`.
- **T15 (draft)** owns `ai_*`, `incident_embeddings` and `evidence` producer semantics.
- **[T16](T16-alert-evaluator.md)** owns `alert_*`, `notification_*`, `nflog`, `delivery_jobs`,
  `silences`, `silence_windows`, `silenced_alerts`, `escalation_*`, `rule_eval_stats`,
  `noise_reports`, and the alerting rows of `job_leases` (`alerting/*`,
  [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md)).
- **[T06](T06-bff-architecture.md)** owns the generic `job_leases` and `members` shapes.
- **T17 (draft)** owns `timeline_events`, `participants` and `recordings`, plus its own
  `collab_ops` (op log, monthly partitions), `text_docs` (yrs state), `recorder_chunks` (hot
  flight-recorder segments), `collab_room_leases` and short links. DDL for those is T17's to add
  here, following §4.0 and §4.11.
- **[T18](T18-security.md)** owns `secrets`, `data_keys`, `actions`, `action_definitions` and
  `vis_modules`.

Owners may add columns and indexes. Changing a primary key, the `org_id` convention, the RLS
template or the retention-class scheme needs a change here.

Assumed from [T06](T06-bff-architecture.md): one `PgPool` per replica (default 20 connections,
configurable); PgBouncer in transaction mode is supported because we use only
`set_config(..., true)`.

### 5.3 Virtual-source read contracts

- **State at time t** (ALR-021 replay, #666): for each instance of the readable rules visible at
  `t`, its **opening row**: the newest evaluator row (`actor_kind IS NULL`) of `alert_transitions`
  or row of `alert_transition_carries` at or before `t`, by `(at, source, id)`. Its after-values
  (`to_state`, `state_since`, `flags_after`, `data_status`, the timers, `labels`) are the instance
  as that tick wrote it, so the closing tick's values never leak in; severity is the rule head's at
  `t`; the ack is the newest of the episode's human rows (`from_since = state_since`) and carries
  (`state_since`) in the window. Only `[t − 48 h, t]` is scanned (one streamed statement over
  `alert_transitions_rule` and `alert_transition_carries_rule`, at most 2 leaves per class): the
  carries keep every live interval's opening row and ack evidence in it. The read is refused, with a
  reason, rather than answered from an incomplete window: before the later of the `alert_history`
  and `eval_health` floors plus 48 h (`outOfRetention`), before the coverage start plus 48 h
  (`beforeCoverage`), a run over 21 h without a replay hour (`evaluatorGap`) or, for a readable
  rule, without an evaluated hour in `rule_eval_stats` (`ruleGap`), an opening row without
  `state_since` (`olderRelease`), or over 1 000 000 window rows (`tooBroad`). Normal instances are
  not returned.
- **Range** `[s, e]`: closed intervals `at >= s AND from_since <= e`, plus open intervals with
  `state_since <= e`; the BFF turns intervals into step series at the query step.
- **Event streams**: keyset pagination on `(at, id)`, newest first, page size ≤ 10 000, returned as
  Arrow ([T04](T04-wire-format-and-data-plane.md)).

## 6. Data & storage

### 6.1 Where things live

| Store | Holds |
|---|---|
| Postgres | Everything in §4, including all Dash-derived state |
| Object storage (optional; S3/GCS/Azure/MinIO) | Bytes of `artefacts` when configured; detached audit partitions (optional archive) |
| PulsusDB | Customer telemetry (read only). Dash writes only its self-telemetry and, if configured, the audit export |
| Redis (optional) | Session cache, pub/sub fan-out. Never authoritative |

**Object map** (IA-001 schema review):

| Object ([02](../product/02-information-architecture.md) §2) | Table(s) |
|---|---|
| Entity | `entities`, `entity_edges`, `catalogue_snapshots` (derived); `entity_overrides` (user) |
| Context | Inside `board_versions.spec`, `investigations.context`, `evidence.params`, `waypoints.context` |
| Scene / Viewport | `board_versions.spec`, `lens_template_versions.spec` |
| Lens / Edge Lens | `lens_templates`, `lens_overrides` |
| Board | `boards`, `board_versions`, `folders` |
| Investigation | `investigations`, `evidence`, `hypotheses`, `timeline_events`, `participants`, `recordings`; payloads via `artefacts` |
| Waypoint | `waypoints` |
| Alert rule | `alert_rules`, `alert_rule_versions`; state `alert_instances`; history §4.13.1–§4.13.2 |
| Journey | `journeys`, `journey_versions` |
| Perspective | `perspectives`, `perspective_versions` |
| Incident | `incidents`, `incident_alerts`, `org_sequences` |
| Change | `entity_change_events` (Dash-derived); ingested changes read from PulsusDB |
| Annotation / Event | `annotations`; alert transitions and changes via the event stream (§4.14) |

### 6.2 Size estimates for derived state

Assumptions (to be validated by `bench:pg-derived-state` before GA): 0.5 transitions (state or
flag) per alert instance per day; 0.5 delivery rows per transition; 4 health signals per entity;
baseline profile ≈ 5 KB compressed; 6.6 pyramid tiles built per entity × signal per day (1 m and
12 m levels) at ≈ 4 KB; 2 Dash-derived change events per entity per day at ≈ 0.6 KB. Profiles are
those of [T19](T19-deployment.md) §4.7.

**Table 6.2 — Derived-state volume at default retention** (data + indexes)

| Table | Formula | S (5k inst., 2k ent.) | M (50k inst., 10k ent.) | L (500k inst., 50k ent.) |
|---|---|---|---|---|
| `alert_transitions` (13 mo) | inst × 0.5/d × 395 d × 1 KB | 1 GB | 10 GB | 100 GB |
| `notification_deliveries` (13 mo) | transitions × 0.5 × 0.5 KB | 0.25 GB | 2.5 GB | 25 GB |
| `anomaly_scores` (30 d) | ent × 4 × 24 h-blocks/d × 30 × 200 B | 1.2 GB | 5.8 GB | 29 GB |
| `anomaly_baselines` (30 d) | ent × 4 × 30 × 5 KB | 1.2 GB | 6 GB | 30 GB |
| `pyramid_tiles` (7 d, only if R4 absent) | ent × 4 × 6.6/d × 7 × 4 KB | 1.5 GB | 7.4 GB | 37 GB |
| `entity_change_events` (90 d) | ent × 2/d × 90 × 0.6 KB | 0.2 GB | 1.1 GB | 5.4 GB |
| `rule_eval_stats` (30 d) | rules × 24 × 30 × 120 B | < 0.1 GB | 0.2 GB | 1.7 GB |
| **Derived state total** | | **≈ 5.5 GB** | **≈ 33 GB** | **≈ 228 GB** |
| Config, content, audit (13 mo), investigations | | ≈ 3 GB | ≈ 15 GB | ≈ 60 GB |
| **With 1.5× headroom** (bloat, WAL, one extra partition per class) | | **≈ 13 GB** | **≈ 72 GB** | **≈ 430 GB** |

Content can dominate for a large org: 10k boards × 50 versions × 20 KB ≈ 10 GB. Specs are
TOAST-compressed with `lz4`. [T19](T19-deployment.md) §4.7 turns these figures into disk sizing.

## 7. Performance budget

| Operation | p99 target | Note |
|---|---|---|
| Load board head (spec ≤ 1 MB) | 15 ms | One PK lookup on head + version |
| Save board version | 30 ms | Insert + head update + audit, one transaction |
| Library search (10k boards/org) | 50 ms | Built-in `tsvector` GIN; `pg_trgm` if present |
| Alert instance batch upsert (5k rows) | 150 ms | Per shard per cycle |
| Transition insert batch (1k rows) | 50 ms | Same transaction as instance upsert and outbox |
| `ALERTS` range read, 24 h, 5k instances | 100 ms | Interval overlap (§5.3), pruned to 1–2 monthly partitions |
| Transition explorer page (10k rows of 10⁶) | 150 ms | Keyset on `(org_id, rclass, at)` |
| Contact-point Sankey, 7 d | 200 ms | Aggregate on `(org_id, contact_point_id, at)`; cached 60 s |
| `pulsus_anomaly_score`, 1 entity × 30 d | 30 ms | 720 hour blocks |
| Pyramid tile fetch, 100 tiles | 40 ms | One index range per entity × signal × level |
| Audit filter (actor + action) over 10⁴ events | 50 ms | Composite indexes |
| Partition drop | < 1 s | Metadata only; `DETACH … CONCURRENTLY` first |
| Version diff (two 1 MB specs) | 40 ms | In the BFF, not SQL |

Write load at L: transitions ≈ 3/s average; anomaly open-hour upserts ≈ 670/s (200k series every
5 min), hour blocks ≈ 55/s; alert instance upserts ≤ 1.7k/s at 50k instances per 30 s, changes only.

## 8. Security, tenancy & RBAC

Row-level isolation and RLS are covered in §4.1, and authorisation checks happen in the repository
layer's callers (T10 (draft)), with list filtering in SQL (T11-024). Derived-state rows carry
`tenant_binding_id` and `entity_id`, so the BFF can apply data scopes (ENT-006) to alert history,
anomaly scores and change events exactly as to telemetry; derived state has no path around the
scope filter because it is only reachable through the virtual sources. The audit table is
append-only for the app role. Secrets are envelope-encrypted with AAD that binds `(org_id, table,
row, field)`, so ciphertext moved between rows fails to decrypt. Exports exclude secrets.

## 9. Failure modes & degradation

| Failure | Effect |
|---|---|
| Primary failover (≈ 30 s) | API writes return 503 with retry-after. The UI shows "saving paused" and retries with the same `If-Match`. Reads are served from cache where possible. The evaluator keeps evaluating from in-memory state, cannot notify (no outbox), and flushes on recovery. |
| Migration fails mid-way | goose records per-migration success, and the runner is re-entrant. Old replicas keep serving because the changes are expand-only. |
| Partition horizon exhausted | Inserts into that table fail loudly; self-telemetry alert at < 1 grain (T11-021). The evaluator keeps state in memory and retries the history write. |
| Retention purge or class move interrupted | Both are cursor-driven and idempotent; the floor already hides expired rows. |
| Disk pressure from derived state | Pyramid tiles are dropped first (regenerable); the admin sees which domain is largest per org. |
| Git provider down | `pull`: stale with a badge. `pr`: saves queue as pending PRs. |
| Import partial | Nothing is committed until the user accepts the dry-run report. Commit is one transaction per object. |
| Object store down | New artefacts fall back to `lo_blobs` if enabled; reads of object-stored artefacts show "snapshot unavailable". |

## 10. Testing

- Migration tests: apply all migrations to an empty database and to a snapshot of each previous
  release's schema. Run release N−1's repository tests against schema N (`itest:migration-compat-n-1`).
- `itest:no-extensions`: the full suite on a vanilla Postgres 15 with `pg_available_extensions`
  emptied of non-core entries.
- `itest:rls-isolation`: every repository function under the wrong org returns zero rows; direct
  `SELECT` on every table and every partition as `pulsus_app` with another org's context returns
  zero rows or a privilege error (T11-026).
- `itest:retention-drop`: 14 months of synthetic transitions → after maintenance, partitions older
  than 13 months are gone and nothing older than 13 months is visible; same for each domain.
- `itest:retention-class-change` (built as `itest:retention-converge`, #641): shorten and lengthen an org's class; verify floor, purge and
  move.
- `itest:no-pulsusdb-writes`: storyboard and RCA replay runs, without `audit_copy`, against a PulsusDB proxy that records
  writes; only self-telemetry and the configured audit export appear.
- `ci:squawk-migrations` on every migration.
- Importer golden corpus: about 300 public dashboards in the common open dashboard JSON format across schema versions, plus alerting
  exports. Reports are snapshot-tested (`itest:dashboard-import-corpus`).
- Round-trip: export → import → export yields byte-identical canonical YAML (`itest:yaml-roundtrip`).
- `bench:pg-derived-state`: L-profile synthetic load for 24 h; asserts §7 and the §6.2 sizes.
- `drill:pitr-restore`: PITR to a new cluster, verify audit chain, secrets with the KEK, and
  evaluator reconciliation.

## 11. Rollout

| Milestone | Scope |
|---|---|
| M-UI1 | `orgs`, `tenant_bindings`, `install_state`, `user_preferences`, `saved_views`, `folders`, `boards` and `board_versions` (minimal Boards, #48), `audit_events` (config only), `annotations` (event markers, #64 Part C), migration runner, RLS template, partition maintenance framework |
| M-UI2–3 | Entities tables, `layout_positions`, `waypoints`, lens templates (versioned), `entity_change_events`, `anomaly_*`, `pyramid_tiles` |
| M-UI4 | Alerting domain incl. `alert_transitions` and `notification_deliveries`, investigations/evidence, incidents, AI tables, `actions`, `secrets`, `artefacts` |
| M-UI5 | Boards versions UI, diff and restore, legacy dashboard import, playlists, schematics, `noise_reports` |
| M-UI6 | Identity tables with authentication (D12), Git sync, Terraform provider, data scopes, kiosks, audit hash chain and data-access audit, per-org retention classes in the admin UI |

## 12. Alternatives considered

- **Schema-per-tenant / database-per-tenant:** see §4.1. Dedicated cells cover the extreme cases.
- **Event-sourced config:** an append-only event log with projections. Rejected: versions tables
  already give history, and event sourcing complicates every query and import.
- **Storing specs normalised (viewports as rows).** Rejected: specs are read and written whole,
  Git/Terraform want documents, and JSONB with schema-versioned upcasters is simpler.
- **`refinery` / `diesel` migrations:** see §4.8.
- **Alert instance state in Redis:** not durable enough to be authoritative
  ([07](../product/07-alerting.md) §10 requires surviving restart).
- **Per-org partitions** (`LIST (org_id)` then time) for exact per-org retention: 10⁴ orgs ×
  13 monthly partitions is 1.3 × 10⁵ partitions per table, beyond what the planner and catalogue
  handle well. Retention classes give per-org retention with a bounded partition count.
- **Bulk `DELETE` for per-org retention:** violates ADR-0012's drop-partition rule and bloats the
  heap.
- **TimescaleDB hypertables / compression:** attractive for scores, but ENT-020 and ADR-0012 forbid
  depending on an extension.
- **Writing derived series into PulsusDB** (ADR-0010): rejected by the product owner
  (ADR-0012).

## 13. Open questions

1. Should `layout_positions` be per user as well as per org (personal spatial memory)? Leaning: org
   default plus a per-user offset table later.
2. pgvector dimension is fixed per column. Support for multiple embedding models needs one
   generated column per model. T15 (draft) to decide; the portable `real[]` column is always kept.
3. How far back do we port the source format's dashboard `schemaVersion` migrations? This depends on the age
   of design partners' dashboards.
4. Are the retention class lattices of Table 4.11a acceptable to the product owner, given that
   [11](../product/11-enterprise.md) Table 6.2 says "configurable" without values?
5. Size assumptions in §6.2 (0.5 transitions per instance per day) need confirmation from design
   partners' Alertmanager history.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-18 | Promoted from plans/ draft; ADR-0012 derived-state tables added; formal design rules; Satisfies table |
| 1.0-rc | 2026-11-19 | Roadmap D5 ([12](../product/12-roadmap.md#21-delivery-order-2026-11-19) §2.1): §11 `folders`, `boards` and `board_versions` move M-UI5 → M-UI1; versions UI, diff and restore stay M-UI5 |

**Changes versus the draft:**
1. **Derived state in Postgres (ADR-0012).** The draft's non-goal "alert transitions and long-term
   delivery logs go to PulsusDB" is removed. `alert_transitions_hot` (30 d) becomes
   `alert_transitions` (13 months, monthly); the draft's `notification_log` (30 d, daily) becomes
   `notification_deliveries` (13 months, monthly) and now also records suppression decisions; the
   Alertmanager-style dedup log is a separate `nflog`. New: `anomaly_scores`,
   `anomaly_scores_open`, `anomaly_baselines`, `pyramid_tiles`; `change_events` is renamed
   `entity_change_events` (weekly partitions). The store table in §6.1 no longer lists PulsusDB as a
   history store.
2. **No required extensions (ENT-020, T11-001).** The draft required `pgcrypto`, `ltree`,
   `btree_gist`, `citext` and `pg_trgm`. These are replaced by core features (text paths,
   `lower(email)` index, B-tree silence index, built-in `tsvector`); `pgvector` and `pg_trgm` are
   optional accelerators. `incident_embeddings` keeps a portable `real[]` column.
3. **Per-org retention by dropping partitions** (ENT-020, ALR-084): retention classes (T11-009) and
   the RLS retention floor (T11-010) are new; the draft had one global retention per table.
4. **RLS completeness.** `sessions` was exempt from RLS in the draft; ENT-020's acceptance covers
   every table, so pre-auth lookups move to `SECURITY DEFINER` functions (T11-027) and partitions
   are made unreachable directly (T11-026).
5. **Product alignment:** `users.totp_secret_ref` removed, because MFA is the IdP's (ENT-011); evidence producer `human` → `user` plus `external` (AI-014); waypoints get
   team visibility (IA-008); `org_sequences` for `INC-n`/`INV-n` (IA-009); `ai_feedback` carries
   engine version and model id (AI-054); `kiosk_pairings`, `identity_links`, `rule_routes`,
   `rule_eval_stats`, `noise_reports`, `escalation_*`, inhibition rules (in the policy tree since #635), `annotations` and
   `artefacts`/`lo_blobs` (ENT-021 fallback) added.
6. **Restore semantics:** reconciliation after PITR uses `alert_transitions` in Postgres, not the
   PulsusDB copy, which no longer exists.
7. The Terraform-in-Go question is closed as Proposed ADR-0011 (tracked under O2), so it is no
   longer an open question here.
| 1.1-rc | 2026-11-19 | [ADR-0015](../adr/0015-go-bff.md): migrations by `goose` and repositories on `pgx` + `sqlc` (§4.8, T11-013, T11-015); `internal/store` replaces `dash-store` (§5.1, T11-023); Rust-specific mentions made language-neutral; OpenAPI spec first |
| 1.2-rc | 2026-11-20 | #59 Part A and D12 (authentication deferred to M-UI6): header milestones and §11 move the identity tables from M-UI1 to M-UI6; §4.2 notes that `orgs` and `tenant_bindings` ship first; §3 ENT-020 row marks the #59 subset (ENT-020 stays M-UI1); `tenant_bindings.credentials_ref` becomes `text`, a secret reference (`env:NAME` or `file:/path`; `secret:<uuid>` with the `secrets` table) under a CHECK, never a value; §4.1 adds the roles script and the non-tenant `install_state`; T11-002 note on the root table `orgs` |
| 1.3-rc | 2026-11-20 | #61 Part A (migration 2): §3 ENT-020 row adds the board tables, `audit_events` and its partitions; §4.3 notes the boards subset (no `tags`, `search`, `managed_by`, `incident_open_count`; `bigint` columns; no `lz4`), the `stars` and `recent_views` DDL and the root folder; §4.7 adds `audit_chain_heads` (the chain head outside the retention floor) and T11-017 reads the previous hash from it; T11-008, T11-021 and T11-026 note the audit partition function owned by `pulsus_owner` until the worker job exists (3 months ahead, drop after 13 months, leaf validation, `REVOKE CREATE ON SCHEMA public`), and the `/readyz` check `audit_partitions` as the low-horizon alert |
| 1.4-rc | 2026-11-21 | #61 Part C: §4.3 `recent_views.viewed_at` is the client's navigation time when given (clamped to now − 1 day … now + 5 min), else `now()`; an upsert keeps the greater time; the ordering guarantee of D-RECENT-window (no schema change) |
| 1.5-rc | 2026-11-21 | [ADR-0021](../adr/0021-query-planning-is-server-side.md): §4.6 `alert_rule_versions.spec` query entries gain `vars`, `rate` and an optional `plan_step_ms` (the panel's planning step for a rule created from a panel; T16 §4.2); `expr` is the raw query |
| 1.6-rc | 2026-11-22 | #64 Part B: §4.0 note: board spec schema version 2 (`vis.thresholds`, `vis.legend`); v1 upcasts unchanged (T11-016); no SQL migration (`schema_version` is an existing column) |
| 1.7-rc | 2026-11-23 | #64 Part C (migration 3, [ADR-0023](../adr/0023-chart-event-markers.md)): §4.4 `annotations` DDL as built: `kind` (deploy, config, flag, annotation), the text, tag-count and 31-day range CHECKs, `created_at`, the named index, RLS and grants; §11 M-UI1 adds `annotations`; §3 ENT-020 row adds it |
| 1.8-rc | 2026-11-25 | #181 ([T24](T24-geo-schematic-and-widget-panels.md) part B1, migration 4): §4.3 adds `boards.tags` (a cache of the head spec's tags, `NOT NULL DEFAULT '{}'`) and `tags_version`, fresh iff equal to `head_version`; `boards_tags_max` `NOT VALID`, validated by I4 in the next release; the bounded repair on read (T24-029); `search` still not added |
| 1.9-rc | 2026-11-25 | #181 ([T24](T24-geo-schematic-and-widget-panels.md) part B2, migration 5): §4.4 `annotations` gains `entity jsonb` and `annotations_entity_pair` (`NOT VALID`, validated by I7 in the next release); `entity_key` is the canonical `EntityId` (T12-010) when the change has an entity; the list, create and delete statements each hold the data scope (T12-018) |
| 1.10-rc | 2026-11-30 | [ADR-0069](../adr/0069-alert-rules-own-their-queries-and-links.md) (alerts on charts and standalone): §4.6 `alert_rules.title`, the spec gains `filters`, `fan_out` and optional `links`, and the derived `alert_rule_links` table, written by rule saves and recomputed by board saves in the same transaction ([T16](T16-alert-evaluator.md) §4.17) |
| 1.11-rc | 2026-12-02 | [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md) (leader-elected alerting): §4.6 `job_leases` gains `acquired_at` and `renewed_at`, seeded `alerting/leader` and `alerting/watchdog` rows; `members` gains `name`, `started_at`, `stats` and NOT NULLs; `alert_events.idem_key` unique per org and `fencing` nullable for human flag rows; `delivery_jobs` gains `idem_key`, `claim_token`, `claim_expires_at`, `done_at`; `rules_for_eval(n, k)` replaces `rules_for_shard`; T11-011 requires the `FOR SHARE` lease-row guard and a token unchanged by renewal. Removed: `evaluator_members`, `rule_shard_leases`, `dispatch_leases` |
| 1.13-rc | 2026-12-02 | #569 (migration 9): §4.6 `alert_instances` gains `eval_state`, `history_since`, `is_placeholder` and `idle_since`; `rule_eval_stats.missed_ticks` becomes `missed_ranges` (grid ranges), it gains `late`, and `dur_p50_ms` becomes `dur_sum_ms`; `alert_events` loses the `(created_at)` index (#572 adds an org-led one); the `(shard, org_id)` index waits for sharding; `alert_instances` gains `series_labels`; `rules_for_eval` returns `uid`, `owner_sa_id`, `owner_team_id`, `last_eval_at` and binds each organisation in turn (only the organisation list has an owner policy, gated by `pulsus.rules_for_eval`); §4.13.1 `alert_transitions` gains `data_status` and a deterministic UUIDv8 `id` |
| 1.12-rc | 2026-12-02 | #524 Part A (migration 8): §4.6 the stored `spec` is the T16 §5.3 JSON (camelCase) at `schema_version` 1, replacing the snake_case sketch; `alert_rule_links.link_state` gains `unverified` and defaults to it, `checked_at` is nullable, four CHECKs keep the state columns consistent; the Part A subset note (`bigint`, `deleted_at`, `owner_team_id` null until teams; the `(shard, org_id)` index and `rules_for_eval()` with the evaluator loop) |
| 1.14-rc | 2026-12-03 | #571 (migration 10): §4.7 `data_keys` with its CHECKs and the partial unique index `data_keys_active`; `secrets` with owner columns, the slot UNIQUE, CHECKs, `created_at` and the `dek_id` foreign key; per-owner and per-slot advisory locks before the audit lock |
| 1.15-rc | 2026-12-03 | #572 (migration 11), [ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md): §4.6 `contact_points` as built (`is_default`, `version`, timestamps, `deleted_at`, secrets as `{"ref"}`) and `delivery_jobs` (`contact_point_id`, the integration, `kind`, `max_attempts`, `lost_resends`, `timeout_ms`, `expires_at`, the stored body, `status`, `last_error`, an org-led due index); `alerting_org_ids()`; §4.13.2 `notification_deliveries` gains `job_id`, `error_class`, `response_content_type` (a class), `response_length` and the `in_flight`, `unknown` and `expired` statuses, loses `response_excerpt`, and grants only the outcome columns to `UPDATE` |
| 1.16-rc | 2026-12-03 | #604 (migration 12): §4.7 `redaction_policies` (one versioned document per organisation, RLS, never deleted), superseding `ai_settings.redaction_rules`; `UPDATE (at)` on `notification_deliveries` for the delivery worker's `redaction_unavailable` row |
| 1.17-rc | 2026-12-03 | #600 (no migration): §4.6 the `integrations[]` shape, secrets owned by `"<integration uid>.<key>"`, create with `'[]'` then refs, soft delete keeps the uid reserved, a test job's absolute `expires_at`; §4.13.2 test attempt rows read by job id, an `in_flight` row keeps a test pending |
| 1.18-rc | 2026-12-03 | #601 (migration 13), [ADR-0076](../adr/0076-notification-episodes-and-lineages.md) (Proposed): §4.6 `notify_route_state`, `dispatch_state`, `notify_groups`, `notify_alerts` (episodes), `nflog_lineages` and `nflog` (random-id lineages, `(lineage, seq)` keys, sent identities) replace the earlier `nflog` sketch; `alert_rules.notify_revision` and `alert_events.visible_at`; the notify and route revision triggers; `alert_events_pending`; §4.11 lineage retention; T11-013 note on the plain `alert_events_pending` build |
| 1.19-rc | 2026-12-04 | #573 (migration 15): §4.6 `contact_points.templates`, `delivery_jobs.template_fallback` and `notification_deliveries.template_fallback`, nullable without a default, and the trigger copying the job's flag to its delivery rows |
| 1.20-rc | 2026-12-04 | #574 (migration 16): §4.6 `delivery_jobs.integration_kind` (constant default `webhook`) and `nflog_lineages.msgid_domain`; the route revision trigger compares each integration's kind; the payload's `thread` and `msgDomain` |
| 1.21-rc | 2026-12-04 | #575 (migration 17), [ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) (Proposed): §4.6 `notification_policies`; `dispatch_state.policy_version`, `switched_at`; `notify_groups` routed columns and nullable `rule_id`; `notify_alerts.route_ids` and `notify_alerts_key`; `contact_points.receiver_revision`; the receiver revision, in-use and dispatch guard triggers |
| 1.22-rc | 2026-12-04 | #576 part A (migration 18): §4.13.6 `notification_job_log` (one row per frozen notification job, its outcome kept by the `delivery_jobs_job_log` trigger) and `alert_notifications` (one row per alert in the frozen body); Table 4.11a adds both to `alert_history`; T11-007 names them; T11-013 note on the follow-up indexes built concurrently by `migrate` (`alert_instances_active`, `alert_transitions_rule`) |
| 1.23-rc | 2026-12-04 | #577 part A (migration 19), [ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md): §4.6 `job_leases.vacant_since`, the dispatcher's progress columns on `dispatch_state`, the six pipeline tables (alerts, notify state, lanes, member sent, integration health and outcomes), the outcome trigger on `delivery_jobs`, `pipeline_lanes_job`, and the follow-up unique index `contact_points_fallback` |
| 1.24-rc | 2026-12-08 | #629 (migration 20): §4.6 `alert_rule_idempotency`, a rule create's `Idempotency-Key` for 24 h with the spec hash, the rule it made and the create's 201 answer (replayed verbatim), claimed in the create's transaction (deferred foreign key), pruned by keyed creates |
| 1.25-rc | 2026-12-08 | #645 (migration 21), [ADR-0079](../adr/0079-heartbeat-synthetic-tick-outside-the-groups.md): §4.6 `contact_points.is_heartbeat`, `delivery_jobs.send_at`, the CHECKs `contact_points_heartbeat_not_fallback`, `delivery_jobs_parked` and `notify_groups_no_heartbeat`, `heartbeat_state`, `deployment_heartbeat`, the definer `heartbeat_org_ids()`, the follow-up indexes `contact_points_heartbeat` and `delivery_jobs_ready` |
| 1.26-rc | 2026-12-08 | #633 (migration 22): §4.6 `members.capabilities`, `delivery_activation` and its `members_noncapable` trigger, `pulsus_limits_active()`, `pulsus_digest_backlog()`, the digest jobs' `digest_due_at` and `digest_lifetime`, the `rate_limits_inactive` kind, and the tables `notify_rate_buckets`, `notify_integration_hosts`, `notify_digests`, `notify_digest_members` |
| 1.27-rc | 2026-12-09 | #640 (migration 23): §4.6 `alert_instances.episode` and `acked_episode`, the triggers `alert_instances_episode`, `alert_instances_feed` and `alert_instances_feed_update` (NOTIFY `dash_alert_feed`), `alert_ack_seq` (with `pruned_through`) and `alert_ack_log` (7 days, contiguous-prefix prune), `DeleteInstances` deletes Normal rows only; §4.13.1 human ack rows (UUIDv4, fencing 0, `from_since` the episode's start, no interval closed) |
| 1.28-rc | 2026-12-09 | #530 (migration 24): §4.6 `alert_rule_versions.author_name` (the author's display name then; `NULL` for the local principal and older rows) and its `CHECK`, validated by a follow-up; the audit action `alert_rule.detach` |
| 1.29-rc | 2026-12-09 | #641 (migration 25): T11-009 `retention_policies` and `retention_progress` as built (`rclass bigint`, two domains now), classes read in `pulsus_bind_org` and stamped by `pulsus_rclass`; Table 4.11a `eval_health` 90 days staged until #667; T11-010 the committed policy floor in the RLS qual (any binary), `floor_min`, shorter changes also move, the `pulsus_owner` converge definer instead of `pulsus_maint`, live rows skipped, per-job moves of the job log and its members, versioned progress and fair rotation; T11-008 the locked hold probe before a drop, held and busy leaves; T11-021 the past window per class in use |
| 1.30-rc | 2026-12-09 | #527 (migration 26): §4.6 `alert_rule_batch_idempotency`, the keys of `POST …/rules/batch` (the batch hash, the rules' uids and the 201 answer, replayed verbatim for 24 h), a key live in at most one of the two key tables under `pg_advisory_xact_lock(org, key)`, both pruned by every keyed create and batch |
| 1.31-rc | 2026-12-12 | #579 (migration 27): §4.6 `alert_rule_links.checked_board_version` and `checked_board_deleted` (the board head a row was computed from) and their CHECKs, validated by a follow-up; board create also recomputes; the link locks |
| 1.32-rc | 2026-12-12 | #672: §4.9 the canonical YAML encoding (every kind): document order, `metadata.folder` the folder's uid, keys by UTF-16 code units, block layout, string escapes, numbers, null refused, plain or quoted keys; empty optional members omitted. No schema change |
| 1.33-rc | 2026-12-13 | #682 (migration 28): §4.6 `alert_rules.eval_epoch`, the audits `alert_rule.import.create`, `.update` and `.restore`, a restore keeps the rule's id; T11-020 for native YAML the stateless dry run and digest, recomputed under lock at commit, no `import_jobs` row; §4.9 reading YAML back strictly |
| 1.35-rc | 2026-12-13 | #667: Table 4.11a `eval_health` offers 90 days (no longer staged, no 422): the previous release (#641) counts every class in its alerting status |
| 1.36-rc | 2026-12-14 | #678 (migration 29): §4.5 the incident tables as built (`org_sequences`, `incidents` with `last_onset_at` and the status CHECK, `incident_alerts` with `entity_key`, `last_enter_at`, `active` and `left_at`, `incident_grouper_state` with `cursor_at`, `incident_grouper_pending`; their indexes and grants; numbering by upsert in the grouper's fenced transaction); §4.6 the outbox prune bounded by the grouper's cursor, the lock and the 14-day `failed_at` mark at the Postgres time |
| 1.37-rc | 2026-12-14 | #666 (migration 30): §4.6 `alert_instances.history_version` and `carry_since`, `alert_replay_coverage` and `alert_replay_hours`, `alert_rule_deletions` (written by a restore); §4.13.1 the row timers `state_since`, `fired_at`, `resolved_at`; new §4.13.7 `alert_transition_carries` (class `alert_history`, a converge unit); Table 4.11a and T11-007 add the carries; §5.3 the state at `t` read from the opening row within `[t − 48 h, t]`, with its refusals |
| 1.38-rc | 2026-12-14 | #662 (migration 31): §4.6 `push_subscription_state`, the `push_send_seq` sequence and the conditional outcome write; §4.13 `notification_deliveries.send_seq` |
| 1.39-rc | 2026-12-14 | #628 (migration 32): §4.6 `notification_templates` as built (CHECKs on name and body, `id` new on each create, `bigint` version replacing `head_version int`), a mutable, audited row with its advisory library lock and the render's one-statement read; §4.1 the table leaves the `<kind>_versions` list |
| 1.40-rc | 2026-12-14 | #694 (migration 33, [ADR-0080](../adr/0080-incident-groups-wait-for-the-grouper.md)): §4.5 `incident_grouper_state.frontier`, `incident_routes` and `incident_route_fallbacks` with their grants; §4.13.1 `incident_id` written once by the grouper, the app role's only UPDATE on `alert_transitions` (`UPDATE (incident_id)`) |
| 1.42-rc | 2026-12-14 | #693 part 1 (migration 35, [ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md)): §4.5 `incidents.merged_into` and the origin columns with their `NOT VALID` foreign key and CHECK, `incident_alerts.role`, the `incident_origin_results` table (RLS template, `SELECT, INSERT, DELETE` and `UPDATE (at)` for the app role), the resolve guard extended to merged incidents (re-pointing allowed, clearing never), the follow-up index `incidents_merged` |
| 1.43-rc | 2026-12-15 | #706 (migration 36, [ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md)): §4.5 the `incident_origin_runs` table (RLS template, `SELECT, INSERT, UPDATE, DELETE` for the app role, a composite foreign key to the incident), `incident_origin_results.onset` and the `NOT VALID` unit CHECK that admits a clear |
| 1.65-rc | 2026-12-27 | #888 part A3d ([ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)): T11-001 note and §4.6: an alert rule with a data interval (`scrapeMs`) is stored at `schema_version` 2, any other at 1 |
| 1.66-rc | 2026-12-28 | #60 part E (migration 50): §4.3 row security by viewer, the shared Personal area on the day sign-in is turned on, leavers |
| 1.67-rc | 2026-12-28 | #60 access tokens part A (migration 51, [ADR-0093](../adr/0093-access-tokens-for-programs.md)): §4.2 `service_accounts`, `api_tokens` and `audit_events.token_id` as built; T11-027 no access to `api_tokens` at all |
| 1.68-rc | 2026-12-28 | Migration 52: §4.3 ids of the caller's choice for boards, folders, rules and contact points, and what a uid means after a deletion; §4.6 `alert_rules.starts_fresh`, `boards.links_gone`, `alert_rule_links.board_gone` |
| 1.64-rc | 2026-12-27 | #888 part A1 (migration 49, [ADR-0091](../adr/0091-one-dashboard-converter-in-the-client.md)): §4.3 `board_imports`, recognition and replace; §4.10 the dashboard converter is the client's; §3 SRF-025 |
| 1.63-rc | 2026-12-26 | #60 part A (migration 48, [ADR-0089](../adr/0089-local-users-beside-oidc.md)): §4.2 `users`, `user_passwords`, `sessions`, `known_devices`, `sign_in_failures` and the switch as built, the two forms of `pulsus_bind_org`, `job_leases_sign_in_bar`; T11-027 the password hashes |
| 1.62-rc | 2026-12-26 | #879 part A, code review: §4.3 one lock order for rules in any locale, at most 10 000 boards in a move between areas |
| 1.61-rc | 2026-12-26 | #879 part A (migration 47): §4.3 the areas Shared and Personal: `folders.owner_id` with its trigger and root index, `boards.shared_version`, the audience of each statement, the locks of a move between areas; §3 IA-029 |
| 1.60-rc | 2026-12-26 | #877 part 1a (migration 46): §4.3 `folders.parent_id`, `deleted_at`, the sibling-title index, paths of uids, the soft delete that moves the contents up, the tree lock |
| 1.59-rc | 2026-12-25 | #848: T11-011 a transaction that may hold the lease's row has the server's limits, also when it is refused. #851: T11-013 the follow-up index `notification_deliveries_group`; a follow-up's lock that writes wait behind is tried briefly and again |
| 1.58-rc | 2026-12-25 | #757 (migration 45, [ADR-0088](../adr/0088-a-tickets-create-is-stamped-before-it-is-sent.md)): §4.6 `notify_tickets`; §4.5 a note at `external_refs` |
| 1.57-rc | 2026-12-23 | #832: T11-011's guard and the renewal judge the lease's expiry by the current time once they hold the row, not by the start of the transaction; the guard sets the transaction's 2 s limits |
| 1.55-rc | 2026-12-23 | #771 (migration 44): §4.6 the in-use check by the policy versions that can still send; `pulsus_dispatching`, `pulsus_dispatch_idle`, `pulsus_policy_waits` |
| 1.54-rc | 2026-12-22 | #765 (migration 43): §4.6 `notification_hour_counts`, `pipeline_integration_health.last_failed*`, `contact_points.counts_since`, the outcome trigger's delivery record |
| 1.53-rc | 2026-12-22 | #790: §4.6 `EnqueueInLane`, `WakeEarlierInLane`; two jobs can share an `order_seq`; no migration |
| 1.51-rc | 2026-12-22 | #772 ([ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md), Proposed): §4.6 `order_key` for every dispatcher job, the claim's order, `OrderLaneState`, `PreviousInLane` and `DisableJIT`; no migration |
| 1.49-rc | 2026-12-22 | #754 (migration 41): §4.6 `delivery_jobs.order_key`, `order_seq`, `delivery_order_seq`, the order index and the outcome function |
| 1.52-rc | 2026-12-22 | #792 part 1: T11-013 the follow-up index `alert_transitions_open` under every class of `alert_transitions` |
| 1.50-rc | 2026-12-22 | #603 (migration 42): §4.1 `pulsus_maint` runs the KEK rotation commands; §4.7 `secrets_data_keys` and `secrets_kek_census`, executable by `pulsus_maint` only |
| 1.48-rc | 2026-12-17 | #602 ([ADR-0085](../adr/0085-credential-requests-in-webhook-delivery.md), Proposed): §4.6 migration 40, the jobs' credential-request columns, `not_sent_attempts` and `receiver_unknown`, the `delivery_jobs` RLS predicate on `needs_webhook_auth` and `pulsus.caps`, the `delivery_jobs_flag_auth` trigger, `capability_activation` and its heartbeat trigger; the coordination tables add `capability_activation` |
| 1.47-rc | 2026-12-16 | #737: §4.5 numbering as built: one `org_sequences` upsert per grouper visit takes n numbers (`next = next + n RETURNING next − n`), in state order, rolled back with the visit |
| 1.46-rc | 2026-12-16 | #635 (migration 39, [ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) amended): §4.6 drops the planned `inhibition_rules` table (the rules are in the policy tree); `rule_routes` as built; `inhibit_sources`, `cut_plan`, `nflog.carried`, `alert_rule_versions.effective_at`, `notify_alerts.inhibited_by`, the cut columns of `dispatch_state`; the three stamp triggers; the guard's `'3'` and its refusal of `'2'` mid-cut; the sources guard |
| 1.45-rc | 2026-12-16 | #593 (migration 38): §4.6 `job_leases.successor` and `handoff_until`, and the trigger `job_leases_handoff_bar` that bars every acquire but the successor's during a handoff |
| 1.44-rc | 2026-12-15 | #703 part 1 (migration 37, [ADR-0083](../adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md)): §4.6 the owner groups' `effective_ref` and `routing_entity_key`, `nflog_lineages.superseded_at`, the gated rows' `lineage_id`, `gate_due_at` and `gate_expires_at`, the members' `lineage_id`, the roll-barrier trigger, the in-use check of `@owner:` groups, no outcome for a superseded job, the retention of a superseded lineage, three follow-up indexes |
| 1.41-rc | 2026-12-14 | #695 part 1 (migration 34): §4.5 `incidents.acked_at`, `acked_by`, `unacked_at`, `resolved_by`; the resolve guard on `incidents` and `incident_alerts`; the incident feed's NOTIFY triggers; the grouper's reopen clears the ack; the follow-up index `incident_alerts_member_active` |
| 1.67-rc | 2026-12-28 | #888: T11-016 an unknown value of a known member is a newer board's too, from board spec v40 on |
| 1.69-rc | 2026-12-29 | #423 part B1: T11-016 the value mappings of fields on a newer board |
| 1.70-rc | 2026-12-29 | #422 part D: T11-016 a cut panel loses the thresholds of its fields too |
| 1.71-rc | 2026-12-30 | Migration 53, [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md): §4.6 `silences`, `silence_windows` and `silenced_alerts`, the marks of a mute; no `maintenance_windows` and `mute_timings` |
| 1.74-rc | 2026-12-31 | [ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md) §10: §4.6 a digest's member has a place from `delivery_order_seq`; T11-013 the follow-up index `delivery_jobs_digests`; no migration |
| 1.73-rc | 2026-12-31 | §4.6 what `delivery_jobs.after_mute` and the digest cause `after_mute` do ([ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md) §4) |
| 1.72-rc | 2026-12-31 | Migration 54: §4.3 `saved_queries` and new T11-028; §3 SRF-083 |
| 1.76-rc | 2026-12-31 | §4.6 how long `silenced_alerts` and `silences` are kept ([ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md) §11); no migration |
| 1.78-rc | 2027-01-01 | #990: T11-031 what was deleted or written in private shows to everybody only once its author says so |
| 1.77-rc | 2027-01-01 | #990 (migration 55, [ADR-0104](../adr/0104-what-changed-in-a-board-is-worked-out-at-the-save.md)): §4.3 `board_events`, the facts and the mark `private` of a version, `boards.delete_event`, `alert_rule_links.board_gone_id`; T11-006 the facts are kept and there is no retention of versions; new T11-029 to T11-031; §3 SRF-023, SRF-092 |
| 1.75-rc | 2026-12-31 | §4.3 saved queries of leavers: what the audit log has |
| 1.68-rc | 2026-12-28 | #423 part A: T11-016 a cut panel judges nothing; an open page hears of an update |
| 1.78-rc | 2027-01-01 | Migration 56: §4.6 `notify_alerts.unseen` (T16-003) |
| 1.79-rc | 2027-01-01 | #992 (migration 57): §4.7 `audit_events.subject_id`, `subject_version` and four indexes; T11-017 the subject, the fields in the hash, the mask, the list of actions; T11-013 note on the builds |
| 1.80-rc | 2027-01-01 | #992: T11-017 reading the audit log, and what an answer withholds; §3 ENT-018 its tests |
| 1.82-rc | 2027-01-01 | #992: T11-017 the client's address |
| 1.83-rc | 2027-01-01 | #992: T11-017 refused attempts |
| 1.84-rc | 2027-01-01 | Migration 58: §4.3 `saved_queries.lang` takes `traceql` |
| 1.85-rc | 2027-01-01 | #992 (migration 59): T11-009, Table 4.11a how long the audit log is kept; T11-008 when a month of it goes; T11-017 `audit_chain_cuts` |
| 1.86-rc | 2027-01-01 | #992 (migration 59): T11-017 the hash is that of the event as it is stored, and says so; `audit_chain_heads.new_since`; the time of a cut |
| 1.87-rc | 2027-01-01 | #992: T11-017 the check |
| 1.88-rc | 2027-01-01 | #992: T11-017 the check: events of the old form, what was cut off, a hash that was kept |
| 1.89-rc | 2027-01-01 | #992: T11-017 refused attempts are written every minute |
| 1.90-rc | 2027-01-02 | T11-017 what is done in Personal areas is written and read in full; T11-028, T11-031 the log is outside them (ADR-0106) |
| 1.91-rc | 2027-01-02 | §4.3 events in a Personal area have their diff (ADR-0106) |
| 1.92-rc | 2027-01-02 | Migration 60 (ENT-019): §4.7 `audit_export_cursors` as built; T11-017 the copy of the log |
| 1.93-rc | 2027-01-02 | T11-017 the copy: entries that the sink refuses, and the sentence (ENT-019) |
| 1.94-rc | 2027-01-02 | Migration 60: `from_at`, where the copy began, in place of `started_at`; the kind `audit_copy_behind` of `pipeline_alerts` (ENT-019) |
