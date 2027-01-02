# Server database

Pulsus Dash keeps its configuration and derived state in Postgres
([ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md),
[T11](../../designs/technical/T11-postgres-schema.md)). This page covers the roles, the
migrations, the row-level security model, the audit partitions, the connections each replica opens, how migrations run
and are checked, and the integration tests. PostgreSQL 15 or newer is required, and no extension is needed (T11-001).

## Roles

`server/deploy/postgres-roles.sql` creates three roles. A database administrator runs it once
per cluster, before the first `migrate`. It is idempotent and sets no passwords: set them with
`ALTER ROLE … PASSWORD`, or use another authentication method.

| Role | Attributes | Used by |
|---|---|---|
| `pulsus_owner` | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` | `migrate`; owns the database and every table |
| `pulsus_app` | same | `serve`; DML on the tenant tables as [granted below](#grants), `SELECT` on `install_state` and `goose_db_version`, `EXECUTE` on the audit partition functions |
| `pulsus_maint` | same, but `BYPASSRLS` | the [KEK rotation commands](../operations/secrets-kek.md#rotating-the-kek) and future maintenance jobs; `SELECT` on `install_state` and `goose_db_version`, `SELECT (org_id, id, kek_ref)` on `data_keys`, `EXECUTE` on `secrets_data_keys` and `secrets_kek_census` |

Create the database owned by the owner role, so that it may create objects in `public`:

```sql
\i server/deploy/postgres-roles.sql
CREATE DATABASE pulsus_dash OWNER pulsus_owner;
```

`serve` refuses to start as a role that is a superuser or has `BYPASSRLS`, because either would
defeat row-level security.

No role other than `pulsus_owner` (and the schema's owner, `pg_database_owner` on PostgreSQL 15
and newer) may hold `CREATE` on schema `public`. Migration 2 revokes it from `PUBLIC`,
`pulsus_app` and `pulsus_maint`, and fails, as does every later `migrate`, while any other role
holds it:

```
schema_create_grant: roles other than pulsus_owner hold CREATE on schema public: <roles>
```

(SQLSTATE `PD002` inside the migration.) Fix it with `REVOKE CREATE ON SCHEMA public FROM <role>`
and rerun `migrate`. The reason: a role that can create relations in `public` could plant a table
with the name of an audit partition before the partition function looks for it.

## Schema (migration 1)

`server/migrations/00001_tenancy.sql` creates the tenancy subset of T11 §4.2:

| Table | Tenant | Key | Contents |
|---|---|---|---|
| `orgs` | yes (the root: `id` is the organisation) | `id`; `slug` unique | `name`, `settings`, `perms_epoch`, `created_at`, `deleted_at` |
| `tenant_bindings` | yes | `(org_id, id)`; `(org_id, slug)` unique | the organisation's PulsusDB binding: `datasource_url`, `database`, `scope_org_id`, `credentials_ref`, `kind` (`pulsusdb`) |
| `install_state` | no (one row) | `singleton` | `bootstrap_org_id`, `seeded_at`: the record of the first-run seed |

It also creates two functions. `pulsus_org()` returns the current organisation from the
`pulsus.org_id` setting. `pulsus_floor(domain)` returns a retention floor, which is used once
retention domains exist.

`tenant_bindings.credentials_ref` holds a secret **reference** (`env:NAME` or `file:/path`), never
a value (T11-004, T19-010). A CHECK constraint enforces this: `env:` followed by a name matching
`[A-Za-z_][A-Za-z0-9_]{0,127}`, or `file:PATH` with an absolute `PATH` of 1 to 1023 **bytes**
containing no ASCII whitespace or control character (bytes 0x01–0x20 and 0x7F; multibyte UTF-8 is
allowed). The rule is byte-wise and independent of the database locale: `octet_length` bounds the
length (Postgres regular expressions cap repeat counts at 255) and an explicit byte class
`[\x01-\x20\x7f]` excludes the characters. The server's configuration check applies the same
rule, and both are tested against one shared case list
(`server/internal/config/testdata/credentials_refs.json`).

Users, passwords and sessions came with [migration 48](#schema-migration-48). `teams`, `memberships`, `roles`,
`role_permissions`, `grants` and `idps` follow with teams, grants and OIDC.

## Schema (migration 2)

`server/migrations/00002_boards.sql` adds boards, their versions, the audit trail and the
principal's starred and recent boards (T11 §4.3, §4.7). Every table is tenant-scoped, every key
leads with `org_id`, and every integer column is `bigint`.

| Table | Key | Contents |
|---|---|---|
| `folders` | `(org_id, id)`; `(org_id, uid)` unique | `uid`, `title`, `path`, `parent_id`, `deleted_at` ([migration 46](#schema-migration-46)), `owner_id` ([migration 47](#schema-migration-47)), `owner_team_id`, `managed_by`. Every organisation has a root folder (`uid` `root`, path `/`), written by the seed and ensured by the first board |
| `boards` | `(org_id, id)`; `(org_id, uid)` unique | the head: `uid` (`^[a-z0-9-]{1,40}$`), `folder_id`, `title` (1–200 characters), `head_version`, `etag`, `deleted_at` (soft delete) |
| `board_versions` | `(org_id, board_id, version)` | immutable versions (T11-006): `spec` (canonical JSON, `jsonb`), `schema_version`, `content_hash` (SHA-256, 32 bytes), `author_kind` (`local`, `user`, `service_account`), `author_id`, `message` (≤ 500), `source` (`ui` for now), `source_ref`, `created_at` |
| `audit_events` | `(org_id, rclass, at, id)` | partitioned, see [audit partitions](#audit-partitions): `actor_kind`, `actor_id`, `on_behalf_of`, `action`, `resource_kind`, `resource_id`, `reason`, `diff` (an RFC 6902 patch), `ip`, `request_id`, `prev_hash`, `hash`; what they mean is on [the audit log's page](audit-log.md); `token_id` since [migration 51](#schema-migration-51), the subject since [migration 57](#schema-migration-57). Indexed on `(org_id, actor_id, at)`, `(org_id, action, at)` and `(org_id, resource_kind, resource_id, at)` |
| `audit_chain_heads` | `org_id` | the organisation's hash-chain head: `last_at`, `last_id`, `last_hash` (T11-017) |
| `stars` | `(org_id, user_id, kind, object_id)` | starred objects (`kind` `board`), `created_at` |
| `recent_views` | `(org_id, user_id, kind, id)` | `viewed_at`: the client's navigation time when given (clamped to `now()` − 1 day … `now()` + 5 min), else `now()`; an upsert keeps the greater time; on a tie (a time in the same millisecond as other rows of the user) those rows are renumbered, in order, to the millisecond's microseconds 998, 997, … and the new time becomes its microsecond 999 (the later write first, never leaving the millisecond); indexed on `(org_id, user_id, kind, viewed_at)`; kept to 200 per user (each view's upsert and trim hold `pg_advisory_xact_lock(hashtext(org_id ‖ ':' ‖ user_id))`) |

The boards API that uses these tables is described in [the boards API page](boards-api.md).

### Grants

| Relation | `pulsus_app` |
|---|---|
| `folders`, `boards` | `SELECT`, `INSERT`, `UPDATE` (a delete is a soft delete) |
| `board_versions`, `audit_events` | `SELECT`, `INSERT`: append-only (T11-006, T11-017) |
| `audit_chain_heads` | `SELECT`, `INSERT`, `UPDATE` |
| `stars` | `SELECT`, `INSERT`, `DELETE` |
| `recent_views` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` |
| `audit_events_r13` and every leaf partition | none: partitions are reached only through `audit_events`, where RLS applies (T11-026) |
| `pulsus_audit_partitions_maintain`, `pulsus_audit_partition_horizon`, `pulsus_audit_leaf_state` | `EXECUTE` (revoked from `PUBLIC`) |

`pulsus_maint` has no privilege on these tables. `pulsus_owner` owns everything.

### Audit partitions

`audit_events` is partitioned the way T11 specifies for retention-managed tables (T11-008,
T11-009): `PARTITION BY LIST (rclass)`, then each class `PARTITION BY RANGE (at)` monthly. Only one
audit class exists (`audit_events_r13`): every row is stamped `rclass` 13, however long its organisation
keeps its log ([retention](retention.md#the-audit-log)). Leaves are named `audit_events_r13_YYYY_MM` and span
`[YYYY-MM-01 00:00 UTC, next month)`. There is no `DEFAULT` partition (T11-021): an insert whose
month has no leaf fails with SQLSTATE `23514`, and the save that caused it answers 503.

Three functions in `public`, all with `search_path = pg_catalog, pg_temp` and every name
schema-qualified, manage the leaves:

| Function | What it does |
|---|---|
| `pulsus_audit_partitions_maintain(months_ahead)` | `SECURITY DEFINER`, owned by `pulsus_owner` (creating and detaching a partition needs the parent's owner). Takes an advisory lock, so concurrent callers serialise. Creates the leaves of the current UTC month and the next `months_ahead` months (1–12, else SQLSTATE `22023`), each with RLS enabled, forced and the `org_isolation` policy, and no privilege for `PUBLIC` or `pulsus_app`. Then detaches and drops every leaf that is older than every organisation keeps or can take back ([retention](retention.md#the-audit-log)), and notes the last entry of each log in it in `audit_chain_cuts`. After a gap or a jump of more than 2 days it drops nothing until it has run steadily for a day. Returns `created`, `dropped` and `horizon`. Lock timeout 5 s |
| `pulsus_audit_partition_horizon()` | The number of consecutive valid leaves after the current month (0–12), or −1 when the current month has no valid leaf |
| `pulsus_audit_leaf_state(month)` | `ok`, `absent` or `collision` for one month's leaf name |

A leaf is never trusted by its name. It is `ok` only if it is an ordinary table, a direct child of
`public.audit_events_r13`, owned by `pulsus_owner`, with exactly the bounds of its month. Any other
relation with that name is a collision: `maintain` fails with

```
audit_partition_collision: public.audit_events_r13_YYYY_MM exists but is not the expected partition
```

(SQLSTATE `PD001`), and the horizon stops counting at that month. Drop or rename the relation, then
let the next run create the leaf. A leaf is dropped only once every row in it is older than
every organisation keeps, so expired rows can remain on disk; the retention floor hides them.

**Who calls it.** `migrate` runs `maintain(3)` after the migrations on every run that is not a dry
run, also when nothing was pending; an error fails `migrate` (exit 1). `serve` runs it right after
the listener opens, then every 24 hours after a successful run or every hour after a failed one,
and stops with the server. There is no maintenance role pool yet; the worker's partition job (T11-008)
replaces this when it lands.

**Readiness and alerting.** Each run in `serve` logs, and `/readyz` reports the state as
`checks.audit_partitions` on every response:

| `audit_partitions` | When (first match) | `/readyz` |
|---|---|---|
| `unknown` | no run yet | from the other checks |
| `error` | 3 or more consecutive failed runs (about 2 hours of failures), or the current month has no valid leaf (audited saves fail now) | 503 `not_ready` |
| `low` | 1 or 2 consecutive failed runs, or a horizon of 0 or 1 month (below the 2 months T11-021 requires) | 200 `ready` |
| `ok` | no failed run and a horizon of 2 months or more (3 after every successful run) | 200 `ready` |

| Record | Level | Fields | When |
|---|---|---|---|
| `audit partitions` | info | `created`, `dropped`, `horizon_months` | a successful run |
| `audit_partitions_failed` | error | `error` (a collision names the relation) | a failed run |
| `audit_partition_horizon_low` | error | `state`, `horizon_months` (`unknown` when not known), `failures` | after any run whose state is `low` or `error` |

Alert on `audit_partitions != ok` in the `/readyz` body and on the `audit_partition_horizon_low`
record. This is the observable alert until the self-telemetry exporter publishes the same state
(T19 §4.10).

### Retention floor

`Db.Tx` binds the transaction with one statement (since [migration 25](#schema-migration-25)):

```sql
SELECT public.pulsus_bind_org($1::uuid, $2::timestamptz)
```

`$2` was the audit floor; it isn't used since [migration 59](#schema-migration-59). The function
sets `pulsus.org_id` and `pulsus.floor.audit`, from the organisation's policy or 13 months, and for the `alert_history` and `eval_health`
domains the organisation's class (`pulsus.rclass.<domain>`, which inserts stamp) and floor
(`pulsus.floor.<domain>`), from its retention policy or the default class (13 months, 30 days),
in UTC. The history tables also apply the committed policy floor in their RLS
([retention classes](retention.md#floors)). The audit policy is
`org_id = pulsus_org() AND at >= pulsus_floor('audit')` on `audit_events`, `audit_events_r13` and
every leaf, so the app never sees an audit row older than the retention (T11-010). An unset floor
hides every row. The chain head lives in `audit_chain_heads`, which has no floor, so the hash chain
continues across it (T11-017).

## Schema (migration 3)

`server/migrations/00003_annotations.sql` (#64 Part C) adds the events that boards draw as markers
on their time panels (T11 §4.4,
[ADR-0023](../../designs/adr/0023-chart-event-markers.md)). It creates one new, empty table, with
no backfill and no lock on an existing table (T11-012, T11-013).

| Table | Key | Contents |
|---|---|---|
| `annotations` | `(org_id, id)`; indexed on `(org_id, at)` (`annotations_at`) | `at`, `end_at` (null for a point), `kind` (`deploy`, `config`, `flag` or `annotation`), `entity_key` (the `EntityId` of the change's entity, or null; see migration 5), `text` (1–500 characters), `tags` (`text[]`, default `{}`, at most 16), `author_kind` (`local`, `user`, `service_account`), `author_id`, `created_at` |

CHECKs repeat the API's rules: the four kinds, the text length, the tag count, and
`end_at IS NULL OR (end_at >= at AND end_at - at <= interval '31 days')`. A violation is SQLSTATE
`23514`. Because a range is at most 31 days, the list query's lower bound
`at >= from − 31 days` is exact and keeps the index scan bounded. The table is not partitioned
(annotations are few). The API that uses it is described in
[the annotations API page](annotations-api.md).

`pulsus_app` holds `SELECT`, `INSERT` and `DELETE` on `annotations` (no update: delete and post
again). RLS is the template of [row-level security](#row-level-security), and every query also
names `org_id = $1` (T11-002).

## Schema (migration 4)

`server/migrations/00004_board_tags.sql` (#215) adds the board tags cache that the board list
searches and returns (T24-029, T24 §6, T11 §4.3):

| Column of `boards` | Type | Meaning |
|---|---|---|
| `tags` | `text[] NOT NULL DEFAULT '{}'` | the tags of the head version's spec, in their order |
| `tags_version` | `bigint NOT NULL DEFAULT 0` | the head version the cache was taken from |

and the constraint `boards_tags_max CHECK (cardinality(tags) <= 16) NOT VALID`. The defaults are
constants, so the columns are added without rewriting a row (the table keeps its `relfilenode`),
and `NOT VALID` skips the scan of existing rows: the migration holds its lock only for a catalog
change (T11-013). New and updated rows are checked at once (SQLSTATE `23514` for 17 tags); the
existing rows are validated by `VALIDATE CONSTRAINT` in a later release (I4, #218). There is no
grant change: `pulsus_app` already holds `UPDATE` on `boards`.

**Freshness.** A row is fresh when `tags_version = head_version`. Every head move by this release
sets both in the same statement: a create writes the spec's tags with `tags_version` 1, a save
writes them with `tags_version` set to the new head version. A row is stale after migration 4 (its
default `tags_version` 0) and after any head move by an older release, which does not know the
columns.

**Repair.** Each `GET /boards` first runs `RepairBoardTags` in a transaction of its own, bound to
the request's organisation (`Db.Tx`), and commits it before the list:

- it sets `statement_timeout` to 2 s and `lock_timeout` to 500 ms for that transaction;
- it takes at most 200 stale live rows of the organisation (`ORDER BY id LIMIT 200 FOR UPDATE SKIP
  LOCKED`: a row a save holds is skipped, never waited for) and sets `tags` from the head version's
  `spec->'tags'` and `tags_version` to `head_version`;
- it writes no audit event and does not change the `etag`;
- a failure (a timeout, a lock wait, any error) rolls back only the repair: the server logs
  `level=WARN msg="boards: tag repair failed" op=repair_tags sqlstate=<SQLSTATE> request_id=<id>`
  (never the error's text, which could hold titles or tags) and goes on to the list. A cancelled
  request logs nothing and stops.

The list itself is one statement (`ListBoards` in `server/queries/boards.sql`), so its rows, its
truncation and its count of stale rows (`tagsStale`) are one snapshot even under `READ
COMMITTED`. A stale row is listed with its tags unknown (`null`) and never matches by tag. See
[listing and search](boards-api.md#listing-and-search) for the API.

### Old binaries and `make itest-old-binary`

During a rolling upgrade the previous release runs beside this one on the same database (T11-015).
It can list, create, save and delete boards as before, but it cannot read or move a head this
release saved at a newer board spec version: it answers 503 `board saved by a newer server
version` and writes nothing. Against a previous release at spec 3 (before #215), its creates and
saves also leave the tags cache row stale, and the next list by this release repairs them.

`make itest-old-binary` proves this with the real previous binary
(`server/scripts/itest-old-binary.sh`). It builds the merge-base of `HEAD` with `OLD_BINARY_REF`
(default `origin/main`) in a git worktree under `build/old-binary/`, removed on exit, reads the
board spec version of both trees (`BoardSchemaVersion` in `server/internal/spec/board.go`; either
missing fails the gate) and their highest migration numbers (`server/migrations/NNNNN_*.sql`;
either missing fails the gate), and runs every `Test*OldBinary` test in `server/cmd/pulsus-dash` with:

| Variable | Value |
|---|---|
| `DASH_OLD_BINARY` | the previous release's binary |
| `DASH_OLD_SPEC_VERSION` | its board spec version (a positive integer, else the tests fail) |
| `DASH_OLD_FIXTURE` | its own fixture of that version: the first, by name, of `api/fixtures/board-spec/v<P>-*.json` in its tree |
| `DASH_OLD_RULE_SPEC_VERSION` | its alert rule spec version (`SchemaVersion` in `server/internal/alerting/spec/types.go`; missing in either tree fails the gate) |
| `DASH_OLD_SCHEMA` | its highest migration number (a positive integer, else the tests that need it fail) |

The selector is `^Test[A-Za-z0-9_]*OldBinary$` (any test name ending in `OldBinary`, digits and
`_` included); `make itest-old-binary` first runs `server/scripts/itest-old-binary.sh --self-test`,
which checks that selector against a fixture package with `go test -list`, and the PASS-line
pattern against sample output, without a database. The gate passes only when the run exits 0, no
test fails, at least one `Test*OldBinary` test passes, `TestBoardSpecOldBinary` passes whenever
the previous release's spec version is older than this one's, `TestAnnotationsOldBinary`
passes whenever the previous release's schema is older than 5 and this one's is 5 or later, and
`TestTemplatesOldBinary` passes whenever the previous release's schema is older than 15 and this
one's is 15 or later, and `TestRuleSpecOldBinary` passes whenever the previous release is at rule spec
version 1 and this one is not. A missing or failing binary fails the tests; plain `make itest` skips them (no
`DASH_OLD_BINARY`). It needs `DASH_ITEST_PG_URLS`, and is a required local gate for every change to
the board schema or spec and to the annotations schema.

- **`TestBoardSpecOldBinary`** (`itest:board-spec-old-binary`,
  `boards_spec_old_binary_itest_test.go`) skips when the spec version is unchanged. Per Postgres
  version it migrates a database with this release, starts the previous release as `serve
  --api-only` on a free loopback port beside this one, and checks: this release creates W from the
  newest version's fixture (`newFixture`, now `v7-geomap.json`, whose first panel is a geomap)
  and reads it back at its `schema_version` (7) as the canonical form of the parsed fixture (a
  `null` option is stored absent); the previous release gets 503 on
  `GET` and on `PUT` of W (W keeps one version) and still lists it; it refuses W's spec on `POST`
  (400 `oldRefusal`: against a v6 release `board.vis.kind.invalid` at `/panels/0/vis/kind`); it
  creates V from its own fixture, refuses W's spec saved over V the same way (V's head and version
  count unchanged); this release reads V canonical and saves it with a geomap panel; the previous
  release then gets 503 on V; and the board round trip still passes on the previous release.
  Each spec version change updates `newFixture` and `oldRefusal`.
- **`TestBoardTagsOldBinary`** (`itest:board-tags-old-binary`,
  `boards_old_binary_itest_test.go`) checks the tags transition, so it needs a previous release
  before board spec 4 and skips against a later one ("the tags transition needs a previous release
  before board spec 4"). Run it with `make itest-old-binary OLD_BINARY_REF=e748875` (the last
  release at spec 3, before #215). The test migrates a database to 3, seeds 5 000 schema-3 boards
  in each of two organisations, applies migration 4 while a reader queries `boards` (its longest
  wait must be at most 1 s, and the table's `relfilenode` must not change), starts the old binary
  beside this release, runs the board round trip on it, and checks that 25 lists repair org 1's
  5 000 rows 200 at a time (`tagsStale` 4 800, 4 600, … 0) without touching org 2, that the old
  binary's create and save go stale and are repaired, and that it refuses to save over a head this
  release wrote.
- **`TestAnnotationsOldBinary`** (`itest:annotations-old-binary`,
  `annotations_old_binary_itest_test.go`) checks the annotation entity transition, so it needs a
  previous release before migration 5 (`DASH_OLD_SCHEMA` < 5) and skips against a later one. The
  test migrates a database to 4, seeds 2 000 annotations in each of two organisations, applies
  migration 5 while a reader queries `annotations` (its longest wait must be at most 1 s, and the
  `relfilenode` must not change), and starts the old binary beside this release. The old binary
  creates an annotation (201), refuses one with `entity` (400 `annotation.unknown` at `/entity`),
  and answers lists with exactly `items` and `truncated`; this release answers with `applied`
  (`{}`) and lists the old rows with `"entity": null`; this release's create with an entity (binding
  `default`) is listed by the old binary; and no row has only one of `entity_key` and `entity`.
- **`TestTemplatesOldBinary`** (`templates_old_binary_itest_test.go`, #573) needs a previous
  release before migration 15 and skips against a later one. On a database migrated to 15 the old
  binary (with a KEK and delivery on) creates a contact point; its `templates` column is then set;
  a firing notification job is enqueued; the old binary delivers it, its body without `title` or
  `message`, and the job and its rows keep `template_fallback` NULL.

## Schema (migration 5)

`server/migrations/00005_annotation_entity.sql` (#222) adds the canonical entity of an annotation
(T24 §6, T11 §4.4):

| Column of `annotations` | Type | Meaning |
|---|---|---|
| `entity` | `jsonb`, nullable | the canonical entity, or null for an organisation-wide change |

and the constraint `annotations_entity_pair CHECK ((entity_key IS NULL) = (entity IS NULL)) NOT
VALID`: `entity_key` and `entity` are set or null together. The column has no default and the
constraint is `NOT VALID`, so the migration rewrites no row (the table keeps its `relfilenode`) and
holds its lock (`lock_timeout` 5 s) only for a catalog change (T11-012, T11-013). New and updated
rows are checked at once: one column without the other is SQLSTATE `23514`. The existing rows are
all null/null; the next release validates the constraint (I7, #224). There is no grant change.

The stored entity is

```json
{"id": "bb7487bd-100d-a998-e0f0-3c65f11da1a7", "binding": "prod-eu",
 "binding_id": "00000000-0000-4000-8000-0000000000e1", "kind": "service",
 "ident": [null, "checkout"], "attrs": {"service.name": "checkout"}}
```

`id` is the `EntityId` and equals `entity_key`; `binding` and `binding_id` are the tenant binding's
slug and id; `ident` holds the identifying values in schema order (null for an absent optional
position); `attrs` is the canonical map (see
[the annotations API page](annotations-api.md#entity-identity)). The data scope predicate reads
`kind`, `binding_id` and `attrs` only. A binary at schema 4 does not know the column: its inserts
write null/null, which passes the constraint, and it lists entity rows without their entity.

## Schema (migration 6)

`server/migrations/00006_scope_seq.sql` (#304, [ADR-0038](../../designs/adr/0038-page-range-store-and-scope-lease.md))
adds the binding's scope sequence, which orders the scope epochs the BFF sends:

| Object | Meaning |
|---|---|
| `tenant_binding_scope_seq` | one global `bigint` sequence, starting at 2; `pulsus_app` has `USAGE` |
| `tenant_bindings.scope_seq` | `bigint NOT NULL DEFAULT 1`: existing rows keep 1 (a constant default rewrites no row, T11-013) |
| `pulsus_scope_seq()` and trigger `tenant_bindings_scope_seq` | `BEFORE INSERT OR UPDATE`: an insert takes the next value (a deleted and recreated binding never reuses a lower one); an update that changes `datasource_url`, `database`, `scope_org_id`, `credentials_ref` or `kind` takes the next value; an update that lowers `scope_seq` fails with SQLSTATE `23514` (`scope_seq_lowered`) |

A slug change, or `credentials_ref` set to the same reference (a credential rotated behind it),
changes nothing. Any later access-determining change (roles, data scopes) MUST take the next value
in the same transaction. `itest:scope-seq` (`internal/store/scope_seq_itest_test.go`) holds these
rules. A binary at schema 5 does not read the column; its inserts get a value from the trigger.

## Schema (migration 7)

`server/migrations/00007_alerting_lease.sql` (#568,
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md), T11 §4.6) adds the two
coordination tables of the [alerting leader lease](alerting-leader.md):

| Table | Columns | Seed and grants |
|---|---|---|
| `job_leases` | `job_key text PRIMARY KEY` (`^[a-z0-9._/-]{1,200}$`), `holder uuid`, `fencing bigint` (≥ 0), `acquired_at`, `renewed_at`, `expires_at` (`timestamptz`) | seeded `alerting/leader` and `alerting/watchdog`, each with the nil holder, token 0 and `-infinity` times (free); `pulsus_app` has `SELECT, UPDATE` only, so it can never insert or delete a lease: the rows come only from migrations |
| `members` | `instance uuid PRIMARY KEY`, `name` (1 to 253 characters), `roles text[]`, `version` (1 to 64), `started_at`, `heartbeat` (`timestamptz`), `stats jsonb` (NULL unless the process abdicated, [members](alerting-leader.md#members)) | `pulsus_app` has `SELECT, INSERT, UPDATE, DELETE` |

Neither table has `org_id` or row-level security: they hold no organisation's data, only which
process leads and which processes are alive (T11 §4.6). They are the only exceptions to the RLS
template besides `install_state` and `goose_db_version`, and `job_leases_pkey` and `members_pkey`
are the matching exceptions to the rule that indexes lead with `org_id`
(`TestSchemaConventions`). `'-infinity'` reads as the zero `time.Time` in Go.

On shutdown `pulsus_app` terminates its own lease backend with `pg_terminate_backend`: both the
lease connection and the reserved release connection use that role, so no `pg_signal_backend`
grant is needed. A role that cannot signal the backend makes the release fall back to the lease
expiry ([shutdown](alerting-leader.md#shutdown)).

## Schema (migration 8)

`server/migrations/00008_alert_rules.sql` (#524 Part A, T11 §4.6) adds the alert rule store. The
tables are new and empty, so the migration rewrites and locks no existing table (T11-012, T11-013).
The API that uses them is described in [the alert rules API page](alert-rules-api.md).

| Table | Key | Columns |
|---|---|---|
| `alert_rules` | `(org_id, id)`; unique `(org_id, uid)`; `(org_id, folder_id)` references `folders` | `uid`, `folder_id` (the root folder), `owner_team_id` (null until teams, T10), `owner_sa_id` (the local principal, D12), `title` (1–200), `kind`, `head_version`, `etag`, `paused`, `managed_by`, `shard` (`smallint` 0–255, `xxh3(id) % 256`), `last_eval_at`, `last_eval_status`, `deleted_at` (soft delete) |
| `alert_rule_versions` | `(org_id, rule_id, version)` | `spec` (`jsonb`, the canonical AlertRuleSpec in camelCase), `schema_version` (2 when a query has a data interval, else 1; #888), `content_hash` (SHA-256), `author_kind`, `author_id`, `source`, `created_at` |
| `alert_rule_links` | `(org_id, rule_id, board_uid, panel_id)`; indexed on `(org_id, board_uid)` and, partially, `(org_id, link_state) WHERE link_state <> 'inSync'` | `refs` (1–4), `origin`, `source_board_version`, `source_query_hash`, `rule_query_hash`, and the state columns `panel_query_hash`, `link_state` (default `unverified`), `drift`, `unlinked_reason`, `checked_at` |

`alert_rule_links` rows are derived from the head spec's `links` and rewritten by every save.
Until #579 they are all `unverified` with null state columns; four CHECKs keep the state columns
consistent (`drifted` ⇔ `drift`, `unlinked` ⇔ `unlinked_reason`, `inSync`/`drifted` ⇔
`panel_query_hash`, `unverified` ⇔ no `checked_at`). A delete soft-deletes the rule, deletes its
link rows and keeps its versions.

`pulsus_app` holds `SELECT, INSERT, UPDATE` on `alert_rules` (soft delete only), `SELECT, INSERT`
on `alert_rule_versions` (immutable, T11-006) and `SELECT, INSERT, UPDATE, DELETE` on
`alert_rule_links` (derived rows). All three carry the RLS template below. The `(shard, org_id)`
index waits for sharding; `rules_for_eval()` came with the evaluator loop ([migration 9](#schema-migration-9)). A binary at schema 7 never reads the
tables; a rule spec of a newer `schema_version` is refused with 503 and nothing is written.

## Schema (migration 9)

`server/migrations/00009_alert_eval.sql` (#569, T11 §4.6, §4.13.1) adds the state the
[alert evaluator](alert-evaluator.md) writes. The tables are new and empty, so the migration
rewrites and locks no existing table's data (T11-012, T11-013).

| Table | Key | Columns beyond T11 |
|---|---|---|
| `alert_instances` | `(org_id, rule_id, labels_hash)`; `(org_id, rule_id)` references `alert_rules`; `fillfactor = 70` | `labels_hash` 8 bytes; `series_labels` (the series labels alone; `labels` adds the rule's); `state` one of the seven state names; `eval_state` (`jsonb`, the `alertcore.InstanceState` a new leader restores), `history_since` (the time of the instance's last transitions row), `is_placeholder` (the rule-level instance), `idle_since` (start of the absent-and-idle run). The API owns `flags` bit 0, `acked_by` and `acked_at` (and `acked_episode`, 23) |
| `alert_transitions` | `(org_id, rclass, at, id)`, `PARTITION BY LIST (rclass)`; class 13 is `alert_transitions_r13`, `PARTITION BY RANGE (at)` monthly | `data_status` (`ok`, `noData`, `error`); `id` is the deterministic UUIDv8 of the record; indexes `alert_transitions_instance`, `_incident`, `_entity`, `_overlap` |
| `alert_events` | `(org_id, id)` (identity); unique `(org_id, idem_key)` | the outbox: `kind` (`transition`, `flag`, `heartbeat`, `meta`), `idem_key` 32 bytes (ADR-0073 §4), `fencing`, `body` (event body v1), `consumed_at`. The pending index comes with the dispatcher (#601), led by `org_id` |
| `rule_eval_stats` | `(org_id, rclass, hour, rule_id)`, `PARTITION BY LIST (rclass)`; class 30 is `rule_eval_stats_r30` and class 90 `rule_eval_stats_r90` (created once an organisation uses it), `PARTITION BY RANGE (hour)` daily | `evals`, `errors`, `late`, `missed` (`int`), `dur_sum_ms` (`bigint`; a median cannot be merged by an upsert), `dur_max_ms`, `missed_ranges` (`jsonb`, one `{"first", "last", "n", "reason"}` per commit that skipped ticks, never truncated) |

Every table and class parent carries the RLS template; `alert_transitions` adds the floor
`at >= pulsus_floor('alert_history')` and `rule_eval_stats` adds `hour >= pulsus_floor('eval_health')`
to `USING` (T11-010). `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` on `alert_instances`,
`SELECT, INSERT` on `alert_transitions` (immutable, T11-006) and `SELECT, INSERT, UPDATE` on
`alert_events` and `rule_eval_stats`; it has no privilege on the class parents or the leaves.
Leader writes run in fenced transactions (T11-011).

**`rules_for_eval(n, k)`.** The alerting leader lists every live rule of every organisation (the
rules with `shard % n = k`; `n = 1, k = 0` until sharding) through this `SECURITY DEFINER`
function, owned by `pulsus_owner`, executable by `pulsus_app` only. It returns `org_id`, `rule_id`,
`uid`, `head_version`, `paused`, `owner_sa_id`, `owner_team_id` and `last_eval_at`, never a spec:
specs, instances and every write go through organisation-bound transactions. No policy reads
`alert_rules` across organisations: the function binds each organisation in turn
(`set_config('pulsus.org_id', …, true)`, as `Db.Tx` does), selects under `org_isolation`, and
restores the caller's binding. Only the list of organisations has a policy of its own,
`rules_for_eval` on `orgs` (`FOR SELECT TO pulsus_owner`), which holds while
`pulsus.rules_for_eval` is `on`; the function sets it around that one read and clears it. A session
that `SET ROLE`s to `pulsus_owner` therefore sees no other organisation's rules or organisations
without setting that parameter deliberately, the same footing as `pulsus.org_id`
(`TestOwnerRoleReadsNoOtherOrg`). A plain `SELECT` on `alert_rules` as `pulsus_app` with no
organisation sees none (`TestRulesForEvalAcrossOrgs`).

### Alerting partitions

Two definer functions, built like the [audit ones](#audit-partitions) (same settings, an advisory
lock of their own, leaf validation, the per-leaf RLS policy with its floor, no privilege on a leaf
for `PUBLIC` or `pulsus_app`), keep the alerting leaves:

| Parent | Leaf | Grain (UTC) | Created | Dropped when the whole range is older than |
|---|---|---|---|---|
| `alert_transitions_r13` | `alert_transitions_r13_YYYY_MM` | month | the current month and 3 ahead | 13 months |
| `rule_eval_stats_r30` | `rule_eval_stats_r30_YYYY_MM_DD` | day | the current day and 7 ahead | 30 days |
| `notification_deliveries_r13` (migration 11) | `notification_deliveries_r13_YYYY_MM` | month | the current month and 3 ahead | 13 months |

Since [migration 25](#schema-migration-25) the maintenance keeps a leaf window per retention class
in use and holds expired leaves another class's organisation still needs; the table above is the
default classes' case.
`pulsus_alerting_partitions_maintain()` returns `created` and `dropped` (and, from migration 25,
`held` and `busy`);
`pulsus_alerting_leaf_state(parent, leaf, lo, hi)` returns `ok`, `absent` or `collision`. A relation
with a leaf's name that is not the expected partition fails the call with
`alerting_partition_collision` (SQLSTATE `PD001`). `migrate` calls it after the audit function
(when the schema has it), and each `serve` maintenance run calls both: the run fails, is logged
(`alerting_partitions_failed`) and is retried after an hour if either fails. A successful run logs
`alerting partitions` with `created` and `dropped`. The `/readyz` check stays the audit one. A
transition or stat whose leaf is missing fails its insert, and the tick is retried, never silently
lost.

## Schema (migration 10)

`server/migrations/00010_secrets.sql` (#571, T11 §4.7, T18-019) adds the
[secret store](secrets.md)'s two tables. Both are new and empty: no existing table is rewritten or
locked (T11-012, T11-013).

| Table | Key | Columns and checks |
|---|---|---|
| `data_keys` | `(org_id, id)`; `org_id` references `orgs` | `wrapped_dek` exactly 60 bytes (nonce ‖ AES-256-GCM of the 32-byte DEK); `kek_ref` matches `^file#[0-9a-f]{16}$` (the KEK id; relaxed when KMS providers land); `created_at`; `retired_at` (null for the active key). The partial unique index `data_keys_active` on `(org_id) WHERE retired_at IS NULL` allows one active key per organisation and serialises concurrent first use and rotation |
| `secrets` | `(org_id, id)`; unique `(org_id, owner_table, owner_id, field)`; `(org_id, dek_id)` references `data_keys`; index `secrets_dek` | `kind` (`inline`; `vault`, `aws_sm`, `gcp_sm`, `azure_kv` reserved); `owner_table` (`contact_points`); `owner_id` (no foreign key: the owner deletes its secrets); `field` (`^[a-z0-9][a-z0-9_.-]{0,99}$`); `ciphertext` (17 to 16400 bytes), `nonce` (12 bytes) and `dek_id`, all set exactly when `kind = 'inline'`; `ref` set exactly when it is not; `aad` (the diagnostic text `v1:<org>:<owner_table>:<owner_id>:<field>`); `last4` (1 to 4 characters, or null); `rotated_at`; `created_at` |

Both carry the RLS template. `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` on `secrets`
(deletes are hard, T11 §4.0) and `SELECT, INSERT, UPDATE` on `data_keys` (keys are retired, never
deleted by the application). No statement crosses organisations; re-wrapping keys under a new
KEK is [#603](https://github.com/digitalis-io/pulsus-dash/issues/603).

**Advisory locks.** Secret writes serialise per owner row and per slot with transaction-scoped
advisory locks (`pg_advisory_xact_lock`): the owner key is the first 8 bytes of
SHA-256(`"pulsus-dash secret owner v1\0"` ‖ org ‖ u16 length ‖ table ‖ owner id), and each slot key
the same hash over `"pulsus-dash secret slot v1\0"` ‖ the value's AAD. They are taken after the
owner's row lock and before the organisation's audit lock
([lock order](secrets.md#lock-order)); a hash collision only makes two writers wait.

## Schema (migration 11)

`server/migrations/00011_alert_delivery.sql` (#572, T11 §4.6, §4.13.2,
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md)) adds the
[delivery engine](alert-delivery.md)'s tables and one function, and replaces the two alerting
partition functions with the same signatures. The tables are new and empty (T11-012, T11-013).

| Table | Key | Columns and checks |
|---|---|---|
| `contact_points` | `(org_id, id)`; unique `(org_id, uid)`; partial unique `contact_points_default` on `(org_id) WHERE is_default AND deleted_at IS NULL` | `uid` (`^[a-z0-9-]{1,40}$`), `name` (1 to 100 characters), `integrations` (`[{uid, kind, disabled, settings}]`; a secret setting holds `{"ref": uuid}`), `delivery` (`{retries, timeoutSeconds, sendResolved}`), `is_default`, `is_fallback`, `version`, `managed_by`, `created_at`, `updated_at`, `deleted_at`. Written by the contact-point API (#600) |
| `delivery_jobs` | `(org_id, id)`; unique `(org_id, idem_key)`; partial index `delivery_jobs_due` on `(org_id, due_at) WHERE done_at IS NULL` | `idem_key` 32 bytes; `contact_point_id`, `integration_uid`, `integration_idx`; `kind` (`notification`, `test`); `due_at`; `attempt` (sends started), `max_attempts` (1 to 11), `lost_resends` (unknown outcomes, no cap), `unknown_pending` (an unknown outcome converted by a claim and not yet decided); `timeout_ms` (1000 to 30000), `expires_at`; `body` (at most 4 MiB, null until rendered) and `body_hash`; `claimed_by`, `claim_token`, `claim_expires_at`; `status` (`pending`, `delivered`, `failed`, `expired`) with `done_at` set exactly when not `pending`; `last_error`; `fencing`; `payload` (the notification) |
| `notification_deliveries` | `(org_id, rclass, at, id)`, `PARTITION BY LIST (rclass)`; class 13 is `notification_deliveries_r13`, `PARTITION BY RANGE (at)` monthly; indexes on `(org_id, contact_point_id, at)`, `(org_id, incident_id, at)` (partial), `(org_id, rule_id, labels_hash, at)` and `notification_deliveries_job` on `(org_id, job_id, attempt)` | T11 §4.13.2 without `response_excerpt`, plus `job_id`, `error_class`, `response_content_type` (`json`, `text`, `html`, `xml`, `other`, `none`) and `response_length`; `status` adds `in_flight`, `unknown` and `expired`; `attempt` is 0 for decision rows; `group_key` is the SHA-256 of the group key |

**Organisation-owned secrets.** `secrets.owner_table` also accepts `orgs`: the CHECK is replaced
by a wider one, added `NOT VALID` (every existing row satisfies it) and validated in the next
release. The delivery engine keeps each organisation's group key there.

**`(job_id, attempt)` is unique by construction.** A partitioned table cannot have a unique index
without its partition keys. Instead, `attempt` is incremented under the job row's lock by the
statement that writes the send mark, so each number is inserted once.

Every table and class parent carries the RLS template. The attempt rows add the
`alert_history` floor (T11-010), like `alert_transitions`.

| Grant to `pulsus_app` | Objects |
|---|---|
| `SELECT, INSERT, UPDATE` | `contact_points` |
| `SELECT, INSERT, UPDATE, DELETE` | `delivery_jobs` (finished jobs are pruned) |
| `SELECT, INSERT`, and `UPDATE` of `status`, `response_code`, `response_content_type`, `response_length`, `latency_ms`, `error`, `error_class` only | `notification_deliveries`: an attempt row's outcome is written once its send returns (a late result included) |
| `EXECUTE` | `alerting_org_ids()` |
| none | the class parent and the leaves |

**`alerting_org_ids()`.** The delivery workers list the live organisations through this
`SECURITY DEFINER` function (owned by `pulsus_owner`, executable by `pulsus_app` only). It returns
ids only. Like `rules_for_eval`, it sets `pulsus.rules_for_eval` to `on` around its one read of
`orgs` and clears it. Every claim, read and write then runs in an organisation-bound transaction.

**Partitions.** `pulsus_alerting_partitions_maintain()` and `pulsus_alerting_leaf_state()` gain
the row for `notification_deliveries_r13`: monthly leaves `notification_deliveries_r13_YYYY_MM`,
the current month and 3 ahead, dropped when the whole range is older than 13 months.

## Schema (migration 12)

`server/migrations/00012_redaction_policies.sql` (#604, T11 §4.7, T18-024) adds the
[tenant redaction policy](redaction.md)'s table. It is new and empty (T11-012, T11-013); no row
means the built-in default.

| Table | Key | Columns and checks |
|---|---|---|
| `redaction_policies` | `org_id`, referencing `orgs` | `version` (≥ 1, the policy's ETag), `schema_version` (≥ 1; 1 today), `doc` (`jsonb`, the canonical document; the server keeps it to 65 536 bytes, and the check allows 131 072 bytes of `doc::text` for the spaces jsonb adds), `updated_at`, `updated_by_kind`, `updated_by` |

It carries the RLS template. `pulsus_app` holds `SELECT, INSERT, UPDATE` on it (a policy is
replaced, never deleted). The migration also grants `UPDATE (at)` on `notification_deliveries`:
the delivery worker moves a job's one `redaction_unavailable` decision row to now on each failed
policy read, so the contact point's health keeps counting it ([alert delivery](alert-delivery.md)).
The privilege takes no lock.

## Schema (migration 13)

`server/migrations/00013_notify_dispatch.sql` (#601, T11 §4.6,
[ADR-0076](../../designs/adr/0076-notification-episodes-and-lineages.md)) adds the
[dispatcher](alert-dispatcher.md)'s state. One transaction: two columns (one nullable, one with a
constant default: metadata only, T11-012), two triggers, six new empty tables and one partial
index on the outbox. A schema-12 binary serves schema 13: it never reads the new columns, and the
triggers record its writes.

| Change | Detail |
|---|---|
| `alert_rules.notify_revision` | `bigint NOT NULL DEFAULT 0`; trigger `alert_rules_notify_revision` (`BEFORE UPDATE OF head_version`, function `pulsus_notify_revision`) adds 1 when the new head's spec `notify` (default true) differs from the old head's |
| `alert_events.visible_at` | `timestamptz`, NULL for older rows; the evaluator stamps `clock_timestamp()` as the tick transaction's last statement |
| `alert_events_pending` | index on `(org_id, rule_id, id) WHERE consumed_at IS NULL`, built plainly under the 5 s lock timeout (`alert_events` is small: consumed rows are pruned after 7 days); an evaluator commit it blocks fails and is retried |
| trigger `contact_points_route_revision` | `AFTER INSERT OR UPDATE OR DELETE` on `contact_points` (function `pulsus_route_revision`): for a row that is or was the live default (`is_default` and not deleted), an insert, a delete or a change of `is_default`, `deleted_at` or the integrations' `(uid, disabled)` list upserts its organisation's `notify_route_state.revision + 1` |

| Table | Key | Columns and checks |
|---|---|---|
| `notify_route_state` | `org_id` | `revision`: the default route's revision |
| `dispatch_state` | `org_id` | `enabled_at`: the organisation's first ingest |
| `notify_groups` | `(org_id, group_hash)` (32 bytes); index `notify_groups_due` on `(org_id, next_flush_at)` | `route_id`, `group_key`, `rule_id`, `next_flush_at`, `cutoff_event_id`, and as of the last decision `receiver`, `notify_revision`, `route_revision`; `created_at`, `fencing` |
| `notify_alerts` | `(org_id, group_hash, alert_key, starts_at)` | an episode: `alert_key` (24 bytes: rule id ‖ `labels_hash`), `state` (`firing`, `nodata`, `error`), `rule_id`, `labels`, `ends_at` (≥ `starts_at`), `event_id` (the last event folded), `origin` (the opening event's visibility) |
| `nflog_lineages` | `(org_id, id)`; partial unique `nflog_lineages_open` on `(org_id, receiver, group_hash) WHERE closed_at IS NULL` | `receiver`, `group_hash`, `last_seq`, `closed_at` |
| `nflog` | `(org_id, lineage_id, seq)` (`seq` ≥ 1); unique `(org_id, idem_key)` (32 bytes) | `route_id`, `group_key`, `firing` and `resolved` (`[{"k", "s", "t"}]`), `firing_set_hash`, `resolved_set_hash`, `reason` (`first`, `new_alerts`, `some_resolved`, `all_resolved`, `repeat`, `reset`), `jobs`, `window_start`, `sent_at`, `fence` |

The six tables carry the RLS template; the triggers run as the writer under its organisation
binding.

| Grant to `pulsus_app` | Objects |
|---|---|
| `SELECT, INSERT, UPDATE, DELETE` | `notify_groups`, `notify_alerts`, `nflog_lineages` |
| `SELECT, INSERT, UPDATE` | `notify_route_state`, `dispatch_state` |
| `SELECT, INSERT, DELETE` | `nflog` (rows are never updated) |
| `DELETE` | `alert_events` (the retention run prunes consumed events) |

## Schema (migration 14)

`server/migrations/00014_delivery_refusal.sql` (#615, #616, T16-016):

| Change | Detail |
|---|---|
| `GRANT UPDATE (reason) ON notification_deliveries TO pulsus_app` | the delivery worker records a refusal reason (`denied_cidr`, `cluster_cidr`, `scheme`, `host`, `mode`, `redirect`) in the attempt row's existing `reason` column when it writes the outcome ([refusals](alert-delivery.md#refusals)) |
| `rule_pause_spans` | new table, key `(org_id, rule_id, span_id)`, foreign key to `alert_rules`; `paused_at` (the pause route), `resumed_at` (the resume route; at least `paused_at`), `settled_at` (the evaluator's settling tick; at least `resumed_at`, only once resumed); partial unique index `rule_pause_spans_open` on `(org_id, rule_id) WHERE resumed_at IS NULL` (one open span per rule); RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` ([dispatcher](alert-dispatcher.md#paused-rules)) |

A new, empty table and a privilege: no backfill and no lock on an existing table's data (T11-012,
T11-013). A schema-13 binary serves schema 14: it never reads or writes the table or updates
`reason`.

## Schema (migration 15)

`server/migrations/00015_notify_templates.sql` (#573, T11 §4.6, [templates](templates.md)) adds
three nullable columns without a default and one invoker trigger: metadata only, no rewrite and no backfill (T11-012,
T11-013), under a 5 s lock timeout. The table-level grants already cover them. A schema-14 binary
serves schema 15: it never reads the columns, and the rows it writes leave them NULL
(`TestTemplatesOldBinary`, `make itest-old-binary`). There is no Down section (T11-012); the
reverse is dropping the trigger, its function and the three columns (`TestMigration15`).

| Column | Type | Meaning |
|---|---|---|
| `contact_points.templates` | `jsonb` | the contact point's overrides, canonical `{"title"?, "text"?}`; NULL renders the defaults |
| `delivery_jobs.template_fallback` | `text` | the code of the override that fell back to its default for the stored body (`parse`, `forbidden`, `exec`, `steps`, `output`, `memory`, `depth`, `deadline`), or NULL; set with the body (`SetDeliveryJobBody`) |
| `notification_deliveries.template_fallback` | `text` | the job's `template_fallback`, copied to each attempt and decision row by the invoker trigger `notification_deliveries_template_fallback` (`BEFORE INSERT`, function `pulsus_delivery_template_fallback`), so a schema-13 worker's rows record it too |

## Schema (migration 16)

`server/migrations/00016_notify_kinds.sql` (#574, T11 §4.6, §4.11, [contact points](contact-points.md#kinds),
[email](email.md#threading)) adds two columns and replaces one trigger function: metadata only,
no rewrite and no backfill (T11-012, T11-014), under a 5 s lock timeout, no new grant.

| Change | Detail |
|---|---|
| `delivery_jobs.integration_kind` | `text NOT NULL DEFAULT 'webhook'`: the kind the job was enqueued for. A constant default is stored in the catalogue, so every existing row and every row a schema-15 binary inserts (webhook only) reads `webhook`. `EnqueueDeliveryJobs` writes it explicitly (the dispatcher and the test send), the claim returns it, and the worker fails a job whose integration now has another kind (`integration kind changed`) |
| `nflog_lineages.msgid_domain` | `text`, nullable without a default: `email.MsgDomain(server.public_url)` when the dispatcher opens the lineage, never changed; NULL for a lineage an older writer opened (its emails use the current `server.public_url`) |
| `pulsus_route_revision()` | as migration 13, with each integration's `kind` in the compared `(uid, disabled, kind)` list: a kind switched in place on the live default (by any writer, an older release included) bumps the route revision, and the dispatcher retires the lineage |

A schema-15 binary serves schema 16 during a roll: it writes no kind (the default applies) and
opens lineages without a domain; it cannot send Slack or email jobs (`integration kind not
supported`), so finish the roll before adding those integrations
([operating alerting](../operations/alerting.md#upgrading-to-schema-16)). There is no Down
section (T11-012); the reverse is restoring migration 13's `pulsus_route_revision` and dropping
the two columns (`TestMigration16`, as the production owner role).

## Schema (migration 17)

`server/migrations/00017_notification_policies.sql` (#575, T11 §4.6, [alert routing](alert-routing.md),
[dispatcher](alert-dispatcher.md#routing)) adds one table, nullable or constant-default columns,
one dropped NOT NULL and three functions with their triggers, in one transaction under a 5 s lock
timeout: metadata only, no rewrite and no backfill (T11-012, T11-013). The routed dispatcher's
index `notify_alerts_key` is not in the migration: `pulsus-dash migrate` builds it after the
migrations (`ensureFollowUpIndexes`, T11-013's note of 2026-12-04) with `CREATE INDEX CONCURRENTLY
IF NOT EXISTS`, outside any transaction, dropping and rebuilding an `INVALID` leftover of a failed
build (`TestFollowUpIndex`). The `route_ids` CHECK is added `NOT VALID` (enforced on new writes at
once, no scan under the migration's locks) and `migrate` validates it afterwards in its own
transaction (`TestFollowUpConstraint`). Until the index exists the dispatcher's reads by alert key
are correct, only slower. A schema-16 binary serves schema 17 (`TestDispatchGuardOldLeaderOldBinary`,
`TestOldReleaseDeleteInUseOldBinary`, `TestRetentionGuardOldBinary`, `make itest-old-binary`).
There is no Down section; see [rolling back](#rolling-back-migration-17).

| Object | Definition |
|---|---|
| `notification_policies` | `(org_id, version)` primary key; `tree jsonb` (at most 2 MiB, the API's JSON without route ids); `created_at`, `created_by_kind`, `created_by`. RLS template; `pulsus_app` has SELECT, INSERT, DELETE |
| `dispatch_state.policy_version`, `.switched_at` | the version the dispatcher routes by (0: the interim route) and the boundary B of its switch |
| `notify_groups.rule_id` | now nullable: NULL on a routed group |
| `notify_groups.receiver_ref`, `.group_labels`, `.receiver_revision`, `.cutoff_holds`, `.cutoff_deadline`, `.decided` | a routed group's receiver reference (a uid or `@default`; NULL on a legacy group reads `@default`), its labels, the explicit receiver's revision of its last decision, the held rules when its cutoff was taken, the deadline that cutoff was taken for, and `false` until its first decision |
| `notify_alerts.route_ids` | `text[]`, the routes placing a routed copy (CHECK `notify_alerts_route_ids_check`: NULL or not empty, added NOT VALID, validated by `migrate`); NULL on a legacy copy |
| `notify_alerts_key` | index `(org_id, alert_key)`: a fingerprint's copies across groups; built by `migrate` after the migrations, concurrently |
| `contact_points.receiver_revision` | `bigint NOT NULL DEFAULT 0`, bumped by `contact_points_receiver_revision` (`BEFORE UPDATE`, `pulsus_receiver_revision`) when `deleted_at` or the integrations' `(uid, disabled)` change; `is_default` does not count |
| `contact_points_in_use` | `BEFORE UPDATE OF deleted_at ON contact_points` when it becomes set (`pulsus_contact_in_use`): takes the organisation's routing lock, then raises SQLSTATE `PD409` when a policy version in `[policy_version, head]` (`jsonb_path_exists(tree, 'strict $.**.receiver ? (@ == $u)')`) or a group's `receiver_ref` names the uid |
| `*_dispatch_guard` | `BEFORE INSERT OR UPDATE OR DELETE` on `notify_groups`, `notify_alerts`, `nflog_lineages`, `nflog`, `dispatch_state`; `BEFORE UPDATE OF consumed_at ON alert_events` when it becomes set; `BEFORE DELETE` on `alert_events` and `rule_pause_spans` (the retention run) (`pulsus_dispatch_guard`): an unmarked write first takes the routing lock in shared mode for its transaction, then raises P0001 if the row's organisation has a saved policy; a write marked by this release's dispatcher (`current_setting('pulsus.dispatcher', true) = '2'`) passes |

The routing lock is `pg_advisory_xact_lock(hashtextextended('pulsus.routing:' || org_id, 0))`,
taken exclusively by the policy save and by the in-use trigger, and in shared mode by the guard for
an unmarked write: an old release's dispatcher write that passed the guard holds the first save
until it commits, and one that starts while a save holds the lock waits for the save and is then
refused.

### Rolling back migration 17

- **Before any organisation saves a policy**, the schema is a superset of schema 16 and every
  routed column is unused (groups keep `rule_id`, copies `route_ids` NULL): roll the replicas back
  to the previous release and leave the schema as it is (it serves schema 17). To remove it as
  well, drop the triggers (`*_dispatch_guard`, `contact_points_in_use`,
  `contact_points_receiver_revision`), their functions, `notify_alerts_key`, the new columns and
  `notification_policies`, restore `notify_groups.rule_id NOT NULL`, and delete version 17 from
  `goose_db_version`.
- **After a first save**, the previous release cannot take over the routed organisations: the
  guard refuses its dispatcher writes and its retention there, so their notifications stop until a
  routing release leads again. Dropping the guard does not help: routed groups have no `rule_id`,
  and their keys, copies and lineages mean nothing to the interim route. Stay on the routing
  release when you can. If a rollback is unavoidable: stop every leader; in a session with
  `SELECT set_config('pulsus.dispatcher', '2', false)`, for each routed organisation delete its
  `notify_groups`, `notify_alerts`, `nflog_lineages`, `nflog` and `notification_policies` rows and
  set `dispatch_state.policy_version` to 0; then start the previous release. It rebuilds the
  organisation's groups from the outbox as new events arrive: alerts still firing are paged again
  with a `first` when they next change, alerts that resolved meanwhile send no resolution, and the
  organisation's `nflog` history is gone (the delivery record, `notification_deliveries`, is kept).

## Schema (migration 18)

`server/migrations/00018_alert_history.sql` (#576 part A, T11 §4.13.6,
[alert state and history API](alert-history-api.md#tables)) adds two class-13 tables, partitioned
by `LIST (rclass)` with `_r13` parents partitioned monthly by `RANGE (at)`, one invoker trigger on
`delivery_jobs`, and replaces `pulsus_alerting_leaf_state` and
`pulsus_alerting_partitions_maintain` with the same signatures so the maintenance keeps both new
parents (monthly, 3 ahead, 13 months, the same validation and PD001). New, empty tables, a trigger
and two replaced functions: metadata only, under a 5 s lock timeout (T11-012, T11-013). A schema-17
binary serves schema 18: it never reads the tables, and its job updates fire the trigger
(`TestHistoryOldBinary`, `make itest-old-binary`). There is no Down section (T11-012); the reverse
is dropping the trigger, its function and the two tables.

| Object | What it is |
|---|---|
| `notification_job_log` | key `(org_id, rclass, at, job_id)`, `at` the job's `created_at`; `contact_point_id`, `integration_uid`, `integration_kind`, `route_id`, `reason`, `alerts`, `truncated`, `outcome` (`retrying`, `delivered`, `failed`, `expired`), `attempts`, `frozen_at`, `finished_at`; index `(org_id, job_id)` |
| `alert_notifications` | key `(org_id, rclass, at, job_id, rule_id, labels_hash, starts_at)`; `sent_as` (`firing`, `resolved`), `alert_state` (`firing`, `nodata`, `error`), `labels_hash` 8 bytes; indexes `(org_id, rule_id, labels_hash, at)` and `(org_id, rule_id, at, job_id, labels_hash, starts_at)` |
| RLS | the template with the `alert_history` floor on both parents and both `_r13`; the leaves get theirs from the maintenance and are revoked from `pulsus_app` |
| Grants | `pulsus_app`: `SELECT, INSERT` on both, `UPDATE (outcome, attempts, finished_at)` on `notification_job_log` |
| `delivery_jobs_job_log` | `AFTER UPDATE OF status, attempt, done_at ON delivery_jobs FOR EACH ROW WHEN` one of them changed `AND NEW.kind = 'notification'`, function `pulsus_notification_job_log()` (invoker, `search_path pg_catalog, public`): sets the log row's `outcome` (`pending` reads `retrying`), `attempts` and `finished_at` |

**Follow-up indexes (T11-013).** After the migrations and the partition maintenance, every
`migrate` runs `ensureFollowUpIndexes` (`internal/store/migrate.go`) on one connection with a
1-minute lock timeout (1.5 s for the statements that others would wait behind, [below](#follow-up-locks)): `alert_instances_active (org_id, rule_id, labels_hash) WHERE state <>
'normal'`, built concurrently (an `INVALID` one or one of another definition is dropped
concurrently and built again), and `alert_transitions_rule (org_id, rule_id, at, id)`, created `ON
ONLY` `alert_transitions` and `alert_transitions_r13`, built concurrently on each leaf without an
attached index (`<leaf>_rule_idx`, an unattached one replaced) and attached. `migrate` fails unless
both end valid; a leaf created later inherits the index (`TestFollowUpIndexes`). The same step builds
`alert_transitions_open (org_id, at, id) WHERE kind = 'state' AND to_state IN
('firing','nodata','error')` (#792: the starts of the [alert events](alert-history-api.md#alert-events)),
`ON ONLY` the parent and every class parent there is, then concurrently on each leaf
(`<leaf>_open_idx`); a leaf or a retention class created later inherits it
(`TestTransitionsOpenIndex`). It takes about 71 MB beside 1.8 GB of rows. No migration belongs to it:
until it is built, the event list is correct and slow. `notification_deliveries_group (org_id, contact_point_id,
group_key, at)` (#851: a group's own attempts, for the [news of a ticket](tickets.md#news)) is built in the same way
(`TestDeliveriesGroupIndex`).

<a id="follow-up-locks"></a>`CREATE INDEX … ON ONLY`, `ATTACH PARTITION` and the `DROP INDEX` of a parent need a lock that writes to the table
conflict with, and every later write waits behind a statement that waits for it. So these wait for 1.5 s for each lock, let the
others pass for 2 s and try again, for up to 5 minutes for each index (`briefLock`). Then `migrate` fails and says so; a later
run goes on from there. `CONCURRENTLY` and `VALIDATE` hold no writer up (`TestFollowUpIndexBesideWriter`,
`TestBriefLockGivesUp`).

## Schema (migration 19)

`server/migrations/00019_pipeline_health.sql` (#577 part A, T11 §4.6, ADR-0078,
[pipeline watchdog](alert-watchdog.md)) adds four nullable columns, six tables, one partial index on
a new table and one trigger: metadata only, no rewrite and no backfill (T11-012), under a 5 s lock
timeout.

| Change | Detail |
|---|---|
| `job_leases.vacant_since` | `timestamptz`: when `alerting/leader` became vacant. `ReleaseLease` stamps its `now()`; the watchdog's `MarkLeaderVacancy` stamps an expiry at `expires_at`, and a lease never held (or released by a schema-18 binary, which leaves no stamp) at its first observation. A stamp older than `acquired_at` is stale. Covered by the table's existing `SELECT, UPDATE` grant |
| `dispatch_state.flush_stamp_capable`, `flush_progress_at`, `flush_progress_token` | `boolean`, `timestamptz`, `bigint`: the dispatcher's capability (written true with the term's token at its first fenced write per organisation in a term) and its progress stamp |
| `pipeline_alerts` | `(org_id, kind, subject, episode)`: one row per episode of a pipeline condition (a refire after a resolution is `episode + 1`), `state` firing or resolved, `since`, `clear_since`, `resolved_at`, `detail jsonb` |
| `pipeline_notify_state` | `(org_id)`: `attempted_at` (the last visit attempt, committed before the visit: the visit order), `checked_at` (the last completed visit), `fallback_uid`, `fallback_generation`, `blocked`; its row lock admits one watchdog per organisation |
| `pipeline_lanes` | `(org_id, fallback_uid, fallback_generation, integration_uid)`: `retired`, `lineage_id`, `seq NOT NULL DEFAULT 0`, `first_key`, `job_id`, `job_members`, `job_outcome`, `job_done_at`, `job_unknown` (not delivered with a send possibly received, or delivered with a body carrying fewer alerts than the job), `last_sent_at`; index `pipeline_lanes_job (org_id, job_id) WHERE job_id IS NOT NULL` |
| `pipeline_member_sent` | `(org_id, fallback_uid, fallback_generation, integration_uid, kind, subject, episode)`: `sent_state` (`firing`, `maybe_firing`, `resolved`), `delivered_at` |
| `contact_points.fallback_generation` | `bigint NOT NULL DEFAULT 0` (a constant default): moved on by the trigger `contact_points_fallback_generation` (`BEFORE INSERT OR UPDATE OF is_fallback`) each time the row becomes the fallback |
| `pipeline_org_ids()` | `SECURITY DEFINER`, executable by `pulsus_app`: the live organisations' ids, the one checked longest ago first (never checked first), under the policy `pipeline_order` (`FOR SELECT TO pulsus_owner` while `pulsus.rules_for_eval` is on, as `rules_for_eval()`) |
| `pipeline_integration_health` | `(org_id, contact_point_id, integration_uid)`: `consecutive_failures` |
| `pipeline_integration_outcomes` | `(org_id, job_id)`: `contact_point_id`, `integration_uid`, `at`, `outcome` (`delivered`, `failed`); the watchdog keeps 16 minutes |
| `delivery_jobs_integration_outcome` | `AFTER UPDATE OF status ON delivery_jobs FOR EACH ROW WHEN (OLD.status = 'pending' AND NEW.status <> 'pending' AND NEW.kind = 'notification')`, function `pulsus_integration_outcome()` (invoker): logs the outcome once, moves the run only when it logged, and copies every terminal status to the job's lane, with `job_unknown` (also set for a delivered meta webhook body with fewer alerts than the payload, or an unreadable one) |

The six tables carry the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` on
each. migrate's follow-up step builds `contact_points_fallback`, `UNIQUE (org_id) WHERE is_fallback
AND deleted_at IS NULL`, `CONCURRENTLY` after the migrations (an INVALID leftover is dropped and
built again). A schema-18 binary serves schema 19 during a roll: it reads none of the new columns,
its workers deliver the watchdog's meta jobs and fire the trigger, and its contact-point PUT keeps
`is_fallback` ([operating alerting](../operations/alerting.md#upgrading-to-schema-19)). There is
no Down section (T11-012); the reverse is dropping the trigger, its function, the six tables, the
index and the four columns, which loses only the watchdog's own state.

## Schema (migration 20)

`server/migrations/00020_rule_idempotency.sql` (#629, T11 §4.6, [alert rules API](alert-rules-api.md#idempotent-create))
adds one table and its index: new and empty, no lock on an existing table and no backfill
(T11-012, T11-013), under a 5 s lock timeout.

| Change | Detail |
|---|---|
| `alert_rule_idempotency` | `(org_id, idem_key)`: `idem_key` 1 to 255 characters from `!` to `~`, `request_hash` (SHA-256 of the canonical spec, 32 bytes), `rule_id`, `created_at`, and the create's answer: `rule_uid`, `etag` and `response` (the 201 body, `bytea`), null only inside the claiming transaction (one CHECK keeps the three null together). `(org_id, rule_id)` references `alert_rules` `DEFERRABLE INITIALLY DEFERRED`: the create claims the key before it inserts the rule, in one transaction. A row older than 24 hours is expired |
| `alert_rule_idempotency_created` | `(org_id, created_at)`: the pruning of expired keys |

The table carries the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` (a claim
replaces an expired row; pruning deletes). The statements are `ClaimRuleIdempotencyKey`
(`INSERT … ON CONFLICT … DO UPDATE … WHERE` the row is expired, clearing the answer),
`SetRuleIdempotencyResponse` (the answer, after the rule's insert), `GetRuleIdempotencyKey` and
`PruneRuleIdempotencyKeys` (up to 100 expired rows per keyed create). A schema-19 binary serves
schema 20 during a roll: it never reads the table and its creates take no key, so a key sent to an
old replica is ignored. There is no Down section (T11-012); the reverse is dropping the table, which
loses only the replays of keys under 24 hours old.

## Schema (migration 21)

`server/migrations/00021_heartbeat.sql` (#645, T11 §4.6, ADR-0079, [heartbeat](alert-heartbeat.md))
adds two columns, three `NOT VALID` CHECKs, two tables and one definer: metadata only, no rewrite
and no backfill (T11-012), under a 5 s lock timeout.

| Change | Detail |
|---|---|
| `contact_points.is_heartbeat` | `boolean NOT NULL DEFAULT false` (a constant default): the organisation's heartbeat point. CHECK `contact_points_heartbeat_not_fallback`: `NOT (is_heartbeat AND is_fallback)` |
| `delivery_jobs.send_at` | `timestamptz`: a parked heartbeat job's target (NULL for every other job). CHECK `delivery_jobs_parked`: `send_at IS NULL OR due_at > expires_at` |
| `notify_groups` | CHECK `notify_groups_no_heartbeat`: `route_id <> '@heartbeat'` |
| `heartbeat_state` | `(org_id)` → `orgs`: `routed_tick_at`, `routed_event_id`, `sched_at`, `sched_tick_at`, `enqueued_at`, `jobs bigint`, `stale_at`, `blocked` (`no_destination` or NULL), `fencing NOT NULL` |
| `deployment_heartbeat` | `(org_id)` → `orgs`: `state` (`unconfigured`, `pending`, `conflict`, `provisioned`), `reason`, `reported_at`, `fencing` |
| `heartbeat_org_ids()` | `SECURITY DEFINER`, executable by `pulsus_app` only: the organisations with a live heartbeat point, ids only; it reads each organisation's contact points under its own `pulsus.org_id` (the list of organisations as `rules_for_eval()` reads it) |

Both tables carry the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` on each.
migrate's follow-up step builds `contact_points_heartbeat` (`UNIQUE (org_id) WHERE is_heartbeat AND
deleted_at IS NULL`) and `delivery_jobs_ready` (`(org_id, coalesce(send_at, due_at)) WHERE done_at
IS NULL`, the claim order) `CONCURRENTLY`, and validates the three CHECKs. A schema-20 binary serves
schema 21 during a roll: it never writes `is_heartbeat` or `send_at` (its PUT keeps the flag) and
never reads the new tables, and its workers' claim (`due_at` only) reaches a parked job only after
it expired ([operating alerting](../operations/alerting.md#upgrading-to-schema-21)). There is no
Down section; the reverse is dropping the definer, the two tables, the three CHECKs and the two
columns, which loses only the heartbeat's own state.

## Schema (migration 22)

`server/migrations/00022_notify_digests.sql` (#633, T11 §4.6, T16-015) adds the notification rate
limits and digests. Metadata only (T11-012): one constant-default column, two nullable columns, a
`NOT VALID` check, one partial index on a new, empty column, four new tables and one row, under a
5 s lock timeout.

| Change | Detail |
|---|---|
| `members.capabilities` | `text[] NOT NULL DEFAULT '{}'`: the features the member's binary obeys; this release writes `rate_limits_v1` on every heartbeat |
| `delivery_activation` | one row (`id` `true`), no RLS (deployment state like `members`): `state` (`pending`, `active`, `deactivated`), `since`, `last_noncapable_at`, which starts at the migration's time when any `members` row exists (they are all an earlier release's), so an older member that never heartbeats again still delays activation by the TTL plus the longest claim. `pulsus_app` holds `SELECT, UPDATE` |
| `pulsus_activation_now()` | the activation clock, `now()` (the activation itest replaces it) |
| trigger `members_noncapable` | `AFTER INSERT OR UPDATE` on `members`, when the row lacks `rate_limits_v1`: `pulsus_noncapable_seen()` stamps `last_noncapable_at` and turns `active` into `deactivated`, in the heartbeat's transaction; the UPDATE waits for every holder of the row `FOR SHARE` |
| `pulsus_limits_active(ttl_ms, lease_ms)` | eligibility: no live member without the capability, and the last non-capable heartbeat older than ttl + lease |
| `pulsus_digest_backlog()` | `SECURITY DEFINER`, `pulsus_app` only: the deployment-wide open digests and unfinished digest jobs (counts only), read under the `digest_backlog` policies for `pulsus_owner` on `notify_digests` and `delivery_jobs`, set as `alerting_org_ids()` sets them |
| `delivery_jobs.digest_due_at`, `digest_lifetime` | a digest job's due time (its `due_at` and `expires_at` stay `infinity` until its first claim) and the lifetime its first claim applies; index `delivery_jobs_digest_due (org_id, digest_due_at) WHERE digest_due_at IS NOT NULL AND done_at IS NULL` |
| `pipeline_alerts_kind_check` | adds `rate_limits_inactive`, `NOT VALID` |
| `notify_rate_buckets` | `(org_id, bucket)`: a limit's spent tokens (`sent_at`, ascending, at most 1000), `updated_at`, `fencing` |
| `notify_integration_hosts` | `(org_id, contact_point_id, integration_uid)`: the destination `host` at `cp_version` |
| `notify_digests` | `(org_id, id)`, unique `job_id`: an integration's digest, `cause` (`rate_limit`, `schedule`), `state` (`open`, `sending`), `opened_at`, `due_at`, `members` (0 to 100), `sealed`, `host`; one unsealed digest per integration and cause (`notify_digests_open`); `notify_digests_due`, `notify_digests_host` |
| `notify_digest_members` | `(org_id, digest_id, seq)`, unique `(org_id, idem_key)`: each member's payload and delivery key, cascading with its digest |

The four organisation tables carry the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE,
DELETE`. A schema-21 binary serves schema 22: its heartbeat writes no capability (so it keeps the
limits inactive, or deactivates them) and its claim never selects a digest job. There is no Down
section (T11-012); the reverse is dropping what this adds, which loses only undelivered digests
(the [rollback procedure](../operations/alerting.md#upgrading-to-schema-22) drains them first).

`SentAfter` and `GroupsInFlight` (no migration) read what was delivered to an integration after a message's place, and whether another message of its groups is being sent, for the [check](alert-delivery.md#nothing-older-than-what-was-sent)
before each send. They read lanes by `delivery_jobs_order` and digests by `delivery_jobs_digests (org_id, contact_point_id, integration_uid, done_at) WHERE order_key IS NULL`, which `migrate` builds concurrently
[after the migrations](../operations/alerting.md#reads-and-follow-up-indexes). `SetDeliveryJobBody` stores a body once.

## Schema (migration 23)

`server/migrations/00023_alert_feed.sql` (#640, T11 §4.6, T16 §4.3, [live alert feed](alert-feed.md))
adds the ack episode, the ack sequence and log, and the feed triggers. Metadata only (T11-012):
one constant-default column, one nullable column, two new tables, two invoker functions and three
triggers, under a 5 s lock timeout.

| Change | Detail |
|---|---|
| `alert_instances.episode` | `bigint NOT NULL DEFAULT 0`: the instance's episode; trigger `alert_instances_episode` (`BEFORE UPDATE OF state`, when the state changes) increments it for every writer |
| `alert_instances.acked_episode` | `bigint`: the episode an ack was written in; the ack is effective only while it equals `episode` |
| `alert_ack_seq` | `(org_id)` → `orgs`: `seq` (the last ack number; each ack locks the row to COMMIT, so seq order is commit order), `pruned_through` (default 0). `pulsus_app` `SELECT, INSERT, UPDATE`; the row is never deleted |
| `alert_ack_log` | `(org_id, seq)`: `at`, `rule_id`, `labels_hash` (8 bytes), `acked`, `actor_kind`, `actor_id`. `pulsus_app` `SELECT, INSERT, DELETE`; 7 days, pruned as a contiguous prefix under the seq row's lock |
| triggers `alert_instances_feed`, `alert_instances_feed_update` | `pulsus_alert_feed_notify()` NOTIFYs `dash_alert_feed` with `org:rule:labels_hash hex` after an insert or delete, and after an update that changed what the feed shows |

Both tables carry the RLS template. `DeleteInstances` (the evaluator) now deletes `state =
'normal'` rows only, never effectively acked, so a stale ack bit no longer pins a row. A schema-22
binary serves schema 23 during a roll: its upserts fire both triggers (episodes move, the feed sees
its rows) and it never reads the new columns or tables; it shows an ack bit as acked after the
episode moved, and its dispatcher folds ack events harmlessly. There is no Down section; the
reverse is dropping the triggers, the functions, the two tables and the two columns, which loses
only the ack log and the episodes.

## Schema (migration 24)

`server/migrations/00024_rule_author_name.sql` (#530, T11 §4.6, [authorization](authorization.md#author-names))
adds one nullable column and a `NOT VALID` CHECK: metadata only, no rewrite and no backfill
(T11-012), under a 5 s lock timeout.

| Change | Detail |
|---|---|
| `alert_rule_versions.author_name` | `text`: the version's author's display name as it was then (`InsertRuleVersion` writes `nullif(name, '')`); `NULL` for the local principal, the server and every older row; never rewritten. CHECK `alert_rule_versions_author_name_len`: `author_name IS NULL OR char_length(author_name) BETWEEN 1 AND 200` |

migrate's follow-up step validates the CHECK in its own transaction. The version, head and list
reads return the name, and `Actor.DisplayName` prefers it. A schema-23 binary serves schema 24: it
never writes or reads the column. There is no Down section; the reverse is dropping the CHECK and
the column, which loses only the names.

## Schema (migration 25)

`server/migrations/00025_retention_classes.sql` (#641, T11-008, T11-009, T11-010, T11-021) adds
per-organisation retention classes ([retention classes](retention.md)). Metadata only (T11-012):
two new, empty tables, policies and functions, under a 5 s lock timeout; no backfill.

| Change | Detail |
|---|---|
| `retention_policies` | `(org_id, domain)`, `domain` `alert_history` or `eval_health`; `rclass` (CHECK: 3, 6, 13, 25, 37 months; 30, 90 days), `changed_at`, `changed_by`, `floor_min`, `converged_at`, `purged_rows`, `moved_rows`. RLS template; `retention_classes` lets `pulsus_owner` read every organisation's row under `pulsus.rules_for_eval`. `pulsus_app` holds `SELECT, INSERT, UPDATE` |
| `retention_progress` | `(org_id, domain, tbl)` → `retention_policies` (cascade): `last_worked_at`, `clean`, `changed_at` (the policy version of the visit). Same RLS and grants |
| `pulsus_retention_default(domain)`, `pulsus_retention_floor(domain, rclass, floor_min)` | 13 or 30; `greatest(now − class, floor_min)` in UTC |
| `pulsus_policy_floor(domain)` | invoker, `STABLE`, cost 5, pinned `search_path` (never inlined): the bound organisation's committed policy floor, the default's without a row; reads no setting; the quals read it once per statement |
| `pulsus_rclass(domain)` | the bound class (`NULL` when unset: inserts fail closed) |
| `pulsus_bind_org(org, audit_floor)` | invoker: binds the organisation, the audit floor, and each domain's class and floor ([retention floor](#retention-floor)) |
| `org_isolation` on the five history parents | adds `<time> OPERATOR(public.>=\|) (SELECT pulsus_policy_floor('<domain>'))` beside the session floor, for every session and binary: one InitPlan per statement, never lowered by a session setting ([floors](retention.md#floors)) |
| existing class parents and leaves | their `org_isolation` gets the same two floors (a `DO` block over `pg_partition_tree`); the maintenance gives those it creates the same policy |
| operator `public.>=\|` | `timestamptz >=` (`timestamptz_ge`), `RESTRICT neqsel`, `JOIN neqjoinsel`: the policy-floor comparison, estimated to keep nearly every row |
| `retention_converge` policies | `pulsus_owner`, on the five history parents (all commands) and `delivery_jobs` (`SELECT`): the bound organisation's rows of every class and age while `pulsus.retention_converge` is on |
| `retention_hold` policies | `pulsus_owner`, `SELECT` on the five history parents under `pulsus.rules_for_eval` (the maintenance's hold probe) |
| `pulsus_alerting_class_state(tbl, cls)` | `absent`, `ok` or `collision` for a class parent `<tbl>_r<cls>` |
| `pulsus_alerting_leaf_state` | replaced: accepts the four history tables' `_r3`, `_r6`, `_r13`, `_r25`, `_r37` and `rule_eval_stats_r30`, `_r90` |
| `pulsus_alerting_partitions_maintain()` | dropped and created with `OUT held int, OUT busy int` added: a leaf window per class in use, class parents created on demand, a locked hold probe before each drop ([partitions](retention.md#partitions)) |
| `pulsus_retention_pending()` | definer: every (policy of a live organisation, converge unit) pair, least recently worked first |
| `pulsus_retention_converge(unit, lim)` | definer: one purge-and-move batch of the bound organisation ([converge](retention.md#converge)) |
| `pulsus_notification_job_log()` | replaced: updates the log row in any class |

Class parents are named `<table>_r<class>` and their leaves `<table>_r<class>_YYYY_MM` (or
`_YYYY_MM_DD` for `rule_eval_stats`). The previous release's binary serves schema 25: it stamps classes 13 and
30 (the converge job moves its rows), its reads are floored by the policy floor, and its
maintenance call reads `created` and `dropped` only. There is no Down section (T11-012). The reverse
restores the replaced functions and policies and drops the two tables and the extra class parents,
after moving every row back to the default classes.

## Schema (migration 26)

`server/migrations/00026_rule_idempotency_batch.sql` (#527, T11 §4.6, [alert rules API](alert-rules-api.md#batch-create))
adds one table and its index for the keys of `POST …/alerting/rules/batch`: new and empty, no
lock on an existing table and no backfill (T11-012, T11-013), under a 5 s lock timeout.

| Change | Detail |
|---|---|
| `alert_rule_batch_idempotency` | `(org_id, idem_key)`: `idem_key` 1 to 255 characters from `!` to `~`, `request_hash` (SHA-256 of `batch\n[` ‖ the canonical specs in order, joined by `,` ‖ `]`; 32 bytes), `created_at`, and the batch's answer: `rule_uids` (1 to 8, request order) and `response` (the 201 body), null together and only inside the claiming transaction (one CHECK). A row older than 24 hours is expired |
| `alert_rule_batch_idempotency_created` | `(org_id, created_at)`: the pruning of expired keys |

The table carries the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE`. The
statements are `ClaimBatchIdempotencyKey`, `SetBatchIdempotencyResponse`, `GetBatchIdempotencyKey`
and `PruneBatchIdempotencyKeys` (as migration 20's), `LockIdempotencyKey`
(`pg_advisory_xact_lock(hashtextextended(org ‖ ':' ‖ key, 0))`, taken by every keyed create and
batch before either table is read), and `RuleIdempotencyKeyLive` and `BatchIdempotencyKeyLive`
(the cross-table check: a key live in one table is refused by the other route with 422). Each keyed
create or batch prunes up to 100 expired rows of each table. `alert_rule_idempotency` is unchanged.
A schema-25 binary serves schema 26 during a roll: its create never reads the batch table nor takes
the lock, and keys are random per submission, so it never meets a batch's key
(`TestBatchKeyMixedVersion` runs its claim beside the new table). There is no Down section
(T11-012); the reverse is dropping the table, which loses only the replays of batch keys under 24
hours old.

## Schema (migration 29)

`server/migrations/00029_incidents.sql` (#678, T11 §4.5, [incident grouping](incidents.md)) adds
five new, empty tables with their indexes: no lock on an existing table and no backfill (T11-012,
T11-013), under a 5 s lock timeout.

| Table | Columns and checks |
|---|---|
| `org_sequences` | `(org_id, kind)`: `kind` `incident` only, `next` ≥ 1, the next number to hand out (`TakeIncidentNumbers`, #737: one upsert per grouper visit adding n and returning `next − n`, the first of n consecutive numbers, the row locked to COMMIT) |
| `incidents` | `(org_id, id)`, `UNIQUE (org_id, number)`: `number` ≥ 1, `title` 1 to 200 characters, `severity` SEV1 to SEV4, `status` `open` or `resolved`, `owner_team_id`, `opened_at`, `last_onset_at`, `last_activity_at`, `resolved_at`; `resolved_at` is set exactly while resolved (CHECK) |
| `incident_alerts` | `(org_id, incident_id, rule_id, labels_hash)`, `labels_hash` 8 bytes, `entity_key` (not empty; null: no entity), `joined_at`, `last_enter_at`, `active`, `left_at` (set exactly while inactive, CHECK), `sticky` (default false; reserved for T16-012); `(org_id, incident_id)` references `incidents` |
| `incident_grouper_state` | `org_id` (primary key): `after_id` ≥ 0, `cursor_at` (the event time of the last event read), `watermark`, `fencing`, `created_at` (the first visit, default `now()`), `updated_at` (the last visit), `failed_at`, `gap_until` |
| `incident_grouper_pending` | `(org_id, event_id)`: `at`, `rule_id`, `labels_hash`, `body` (jsonb) |

| Index | Serves |
|---|---|
| `incidents_team_opened` `(org_id, owner_team_id, opened_at)` | per-team incident lists (T11 §4.5) |
| `incidents_open` `(org_id, last_activity_at) WHERE status = 'open'` | the grouper's load of open incidents |
| `incidents_resolved` `(org_id, resolved_at) WHERE status = 'resolved'` | the grouper's load of recently resolved incidents |
| `incident_alerts_entity` `(org_id, entity_key, incident_id) WHERE entity_key IS NOT NULL` | the backtest's history read by entity |
| `incident_alerts_active` `(org_id, rule_id) WHERE active` | the deleted rules with active alerts |

All five carry the RLS template. `pulsus_app` holds `SELECT, INSERT, UPDATE` on the first four and
`SELECT, INSERT, DELETE` on `incident_grouper_pending`. The statements are in
`server/queries/incidents.sql`; the dispatcher's `PruneConsumedEvents` gains the cursor bound and
`LockGrouperState` and `MarkGrouperFailed` come with it (`server/queries/dispatch.sql`). A schema-28
binary serves schema 29: it never reads or writes the new tables, and its prune ignores the
cursor, which only matters for events older than the 7-day keep (the grouper detects such a loss on
its next visit and recovers, [incident grouping](incidents.md#the-outbox-prune-and-recovery)) (`TestIncidentsOldBinary`, `make
itest-old-binary`). There is no Down section (T11-012); the reverse is dropping the five tables,
which loses the incidents and the grouper's state (a new grouper starts from the retained outbox).

## Schema (migration 30)

`server/migrations/00030_alert_replay.sql` (#666, T11 §4.6, §4.13.1, §4.13.7, §5.3,
[state at a past time](alert-history-api.md#state-at-a-past-time)) adds what the state of the alert
instances at a past time is read from. It is additive and metadata only (T11-012, T11-013):
nullable columns without a default (no rewrite), four new empty tables, and the alerting definers
replaced with the carries' table added, under a 5 s lock timeout.

| Change | Detail |
|---|---|
| `alert_transitions.state_since`, `fired_at`, `resolved_at` | `timestamptz`, nullable: the instance's timers as the tick that wrote the row upserts them. `NULL` on human rows and on every row of the previous release. The leader's rows now also carry the instance's `entity_id` |
| `alert_instances.history_version`, `carry_since` | `bigint`, `timestamptz`, nullable: the rule version of the last History row or carry, and the time of the last state change or carry ([carries](alert-evaluator.md#carries-and-replay-hours)) |
| `alert_transition_carries` | list-partitioned by `rclass` (class `alert_history`), leaves monthly like `alert_transitions`; primary key `(org_id, rclass, at, id)`; `reason` (`interval`, `rule`), `state`, `state_since`, `flags` (bits 1–4), `data_status`, the three timers, `severity`, `labels`, `entity_id`, `tenant_binding_id`, `acked_by`, `acked_at` (the episode's effective ack, copied in SQL), `fencing`. Index `alert_transition_carries_rule (org_id, rule_id, at)` |
| `alert_replay_coverage` | `(org_id)` → `orgs`: `since`, the organisation's first recorded hour, set once |
| `alert_replay_hours` | `(org_id, hour)` → `orgs`: one row per hour the leader evaluated in |
| `alert_rule_deletions` | `(org_id, rule_id, deleted_at)` → `alert_rules`: `restored_at`; written by a restore (#682) for the deletion it ends, so the state at a past time does not see the rule while it was deleted |
| RLS | all three: enabled and forced, `org_isolation`; the carries' with both alert history floors and the `retention_converge` and `retention_hold` policies of migration 25 |
| grants | `pulsus_app`: `SELECT, INSERT` on the carries and the coverage, `SELECT, INSERT, DELETE` on the hours; no privilege on a partition (T11-026) |
| `pulsus_alerting_leaf_state`, `pulsus_alerting_class_state`, `pulsus_alerting_partitions_maintain()`, `pulsus_retention_pending()`, `pulsus_retention_converge(unit, lim)` | replaced as migration 25's, with the carries added: their leaves and class parents, the converge unit `alert_transition_carries`, and the `alert_transitions` move copying the three new columns |

`migrate` runs the maintenance after the migrations, which creates the carries' class parent and
leaves. The daily prune deletes the replay hours older than the alert history floor less 3 days.
The previous release's binary serves schema 30. It never reads or writes the new tables or
columns, its calls of the replaced functions behave as before for its tables, and it skips the new
converge unit (its retention status may list the unit as pending). There is no Down section
(T11-012): the reverse restores migration 25's functions and drops the four tables and the five
columns, which loses only the replay history.

## Schema (migration 31)

`server/migrations/00031_push_state.sql` (#662, T11 §4.6, [push](push.md#gone-subscriptions)) adds
one new, empty table, one sequence and one nullable column without a default: no backfill and no
table rewrite (T11-012 to T11-014), under a 5 s lock timeout.

| Object | Columns and checks |
|---|---|
| `push_subscription_state` | `(org_id, contact_point_id, integration_uid)`: `endpoint_ref` and `endpoint_rotated_at` (the endpoint secret's version the outcome is for), `send_seq`, `job_id`, `attempt`, `state` `ok` or `gone`, `status` a 2xx or 404 or 410 |
| `push_send_seq` | a `bigint` sequence: one value per push attempt, taken in its mark transaction; no tenant data, never reset |
| `notification_deliveries.send_seq` | `bigint`, nullable: a push attempt's send sequence; NULL for every other kind and every earlier row |

The table carries the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE` on it and
`USAGE` on the sequence. The statements are in `server/queries/pushstate.sql`: `NextPushSendSeq`,
`SecretVersion`, `PushGone` and `RecordPushOutcome`. The last is one statement that inserts from
the endpoint's `secrets` row with the given ref and `rotated_at`, locked `FOR SHARE`, so it writes
nothing for a version no longer current. On conflict it updates only a row of another version, or
of the same version with a smaller `send_seq`. `InsertDelivery` writes `send_seq`. A schema-30
binary serves schema 31: it never reads the table or the sequence, its attempt rows leave
`send_seq` NULL, and it fails push jobs as `integration kind not supported` (remove push
integrations before a rollback). There is no Down section (T11-012); the reverse drops the table,
the sequence and the column.

## Schema (migration 32)

`server/migrations/00032_notification_templates.sql` (#628, T11 §4.6,
[the template library](templates.md#the-template-library)) adds one new, empty table: no backfill
and no table rewrite (T11-013), under a 5 s lock timeout.

| Object | Columns and checks |
|---|---|
| `notification_templates` | `(org_id, name)`, `UNIQUE (org_id, id)`: `name` matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`; `id` (new on each create); `body` of 1 to 65 536 bytes; `version` ≥ 1; `created_at`, `updated_at` |

The table carries the RLS template; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE`. An entry
is one mutable, audited row (T11-005, T11-017): `version` moves on every save, and
`"<id>.<version>"` is its ETag and its key in the render cache, so a deleted and recreated entry
never repeats one. The statements are in `server/queries/notifytemplates.sql`:
`LockTemplateLibrary` and `ShareTemplateLibrary` (the transaction-scoped advisory lock
`'pulsus.tpllib:' ‖ org`, exclusive for a library write, shared for a contact point save with
overrides), `NotificationTemplateBodies`, `NotificationTemplateByName`, the writes
`InsertNotificationTemplate`, `UpdateNotificationTemplate` and `DeleteNotificationTemplate` (each
matching the id and version), `ContactPointOverrides`, and `ContactPointForRender`: the delivery
worker's one statement, `contact_points LEFT JOIN notification_templates` on the organisation when
the contact point has overrides, so the contact point and its library come from one snapshot. A
schema-31 binary serves schema 32: it never reads the table, and an override calling a library
entry falls back to the default there (`template_fallback` `exec`). There is no Down section
(T11-012); the reverse drops the table.

## Schema (migration 33)

`server/migrations/00033_incident_routing.sql` (#694, T11 §4.5 and §4.13.1,
[incident grouping](incidents.md), [routing by incident](alert-routing.md#routing-by-incident))
is metadata and two new, empty tables: no backfill and no lock on an existing table's data
(T11-012, T11-013), under a 5 s lock timeout and a 1 min statement timeout.

| Change | Detail |
|---|---|
| `GRANT UPDATE (incident_id) ON alert_transitions TO pulsus_app` | the grouper's stamp, written once per state transition it folds: the only UPDATE the app role may run on `alert_transitions`, on that one column (every other column is 42501) |
| `incident_grouper_state.frontier` | nullable `timestamptz`: the evaluator's frontier the grouper last used (exclusive); the evaluator's floor |
| `incident_routes` | `(org_id, incident_id, ref)`: `ref` 1 to 200 characters, `group_key`, `created_at`, `fencing`; `(org_id, incident_id)` references `incidents`. One incident's group key per receiver reference, written once |
| `incident_route_fallbacks` | `(org_id, rule_id, labels_hash, starts_at, ref)`: `labels_hash` 8 bytes, `group_key`, `created_at`; index `incident_route_fallbacks_created (org_id, created_at)` for the 7-day prune. An episode placed in its rule's fallback group |

Both tables carry the RLS template. `pulsus_app` holds `SELECT, INSERT` on `incident_routes` and
`SELECT, INSERT, DELETE` on `incident_route_fallbacks`. The dispatcher's statements are in
`server/queries/dispatch.sql` (`GrouperGate`, `FirstVisibleAbove`, `IncidentsAt`, `IncidentRoute`,
`InsertIncidentRoute`, `InsertRouteFallback`, `MemberFallbacks`, `PruneRouteFallbacks`,
`IncidentNumber`), the grouper's in `server/queries/incidents.sql` (`StampTransitions`,
`SetInstanceIncidents`, `ClearInstanceIncidents`, `GrouperFrontier`). `alert_instances.incident_id`
(migration 9) is now kept current by the grouper. A schema-32 binary serves schema 33: it reads and
writes none of it (`TestIncidentRoutingOldBinary`, `make itest-old-binary`). There is no Down
section (T11-012); the reverse drops the two tables and the column and revokes the grant.

## Schema (migration 34)

`server/migrations/00034_incident_api.sql` (#695 part 1, T11 §4.5,
[the incident API](incidents.md#the-incident-api)) is metadata only (T11-012): four nullable
columns, two invoker functions and six triggers; no backfill, no rewrite and no new grant, under a
5 s lock timeout and a 1 min statement timeout.

| Change | Detail |
|---|---|
| `incidents.acked_at`, `acked_by` | the incident's ack (an incident ack acks no member); cleared by an unack and by the grouper's reopen |
| `incidents.unacked_at` | the last unack (the incident is unowned from it) |
| `incidents.resolved_by` | the human who resolved it, set once by a resolve through the API; null for an open incident or one the grouper resolved |
| `pulsus_incident_resolve_guard()`, triggers `incidents_resolve_guard` (BEFORE UPDATE on `incidents`) and `incident_alerts_resolve_guard` (BEFORE INSERT OR UPDATE on `incident_alerts`) | a human-resolved incident keeps `status`, `resolved_at` and `resolved_by`; a member of one is never inserted, changed, or moved out of or into it. Runs as the invoker, for every role ([the resolve guard](incidents.md#the-resolve-guard)) |
| `pulsus_incident_feed_notify()`, triggers `incidents_feed`, `incidents_feed_update`, `incident_alerts_feed`, `incident_alerts_feed_update` | `org:incident id` on `dash_incident_feed` for every insert and every update that changed the row; a member inserted or changing `active` also notifies `dash_alert_feed` with its instance key ([incident subscriptions](alert-feed.md#incident-subscriptions)) |

After the migrations `migrate` builds the follow-up index `incident_alerts_member_active
(org_id, rule_id, labels_hash) WHERE active` concurrently (T11-013): the feed reads' lookup of an
instance's incident (`FeedInstancesByKeys`, `FeedLiveInstances`, `FeedLiveRange`). The incident
API's statements are in `server/queries/incidents.sql` (`IncidentPage`, `IncidentOpenPage`,
`IncidentsOfRule`, `IncidentsByID`, `IncidentByNumber`, `IncidentByNumberForUpdate`,
`IncidentFactMembers`, `IncidentLaneTransitions`, `IncidentLaneNotifications`,
`GrouperStateShare`, `AckIncident`, `UnackIncident`, `LeaveIncidentMembers`, `ResolveIncident`,
and the grouper's `ClearIncidentAcks`), each naming `org_id` (T11-002).

A schema-33 binary serves schema 34 (`TestIncidentAPIOldBinary`, `TestKeepsHumanResolveOldBinary`,
`make itest-old-binary`): it never reads the new columns, its writes fire the notifies (harmless),
and the guard keeps a human resolve against its grouper. There is no Down section (T11-012); the
reverse drops the triggers, the functions, the index and the four columns.

## Schema (migration 35)

`server/migrations/00035_incident_origins.sql` (#693 part 1, T11 §4.5,
[origins, merges and roles](incidents.md#origins-merges-and-roles-693),
[ADR-0081](../../designs/adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md)) is
metadata, one new empty table and one function replaced (T11-012): nullable columns, a constant
default, `NOT VALID` constraints (validated by the next release, T11-013); no backfill and no
rewrite, under a 5 s lock timeout and a 1 min statement timeout.

| Change | Detail |
|---|---|
| `incidents.merged_into` | the incident this one merged into: always a root (one hop), never itself; null when not merged. Composite foreign key `incidents_merged_into (org_id, merged_into)` to `incidents`, `NOT VALID` |
| `incidents.origin_unit`, `origin_entity_key`, `origin_explained`, `origin_at` | the latest stage-1 origin: unit (1 to 200 characters), origin entity, explained entities (at most 500), the result's event time |
| `incidents_origin` CHECK, `NOT VALID` | `origin_unit` and `origin_at` set together; the bounds above; `merged_into` only on a resolved incident and never its own id |
| `incident_alerts.role` | `origin`, `victim` or `none` (default; CHECK `incident_alerts_role`, `NOT VALID`) |
| `incident_origin_results` | the stage-1 results (ADR-0081): `id` (identity), `incident_id` (composite foreign key to `incidents`), `unit`, `entity_key` (null or 1 to 256), `explained` (at most 500), `created_at` (`clock_timestamp()`), `at` (the event time, set once by the grouper's first read). RLS template (T11-003); `pulsus_app` may select, insert and delete, and update `at` only |
| `pulsus_incident_resolve_guard()` | replaced: an incident is frozen once `resolved_by` or `merged_into` is set; an update of a frozen one keeps `status`, `resolved_at`, `resolved_by` and its merge (`merged_into` re-pointed, never cleared), and a merged one its ack (`acked_at`, `acked_by`); its members are never inserted, changed or moved ([the resolve guard](incidents.md#the-resolve-guard)) |

After the migrations `migrate` builds the follow-up index `incidents_merged (org_id, merged_into)
WHERE merged_into IS NOT NULL` concurrently (T11-013): the path compression's `RepointMerged`. The
statements are in `server/queries/incidents.sql`: `InsertOriginResult`, `OriginResults`,
`StampOriginResults`, `DeleteOriginResults`, `DeleteAllOriginResults` and `RepointMerged` (new);
`LoadIncidents`, `LoadIncidentMembers`, `UpsertIncidents`, `UpsertIncidentMembers`,
`IncidentHistory`, `IncidentPage`, `IncidentOpenPage`, `IncidentsOfRule`, `IncidentsByID`,
`IncidentByNumber` (with `merged_into_number`, one read) and `IncidentFactMembers` (changed); each
names `org_id` (T11-002).

A schema-34 binary serves schema 35 (`TestIncidentOriginsOldBinary`, `make itest-old-binary`): it
never reads the results (they wait for this release), its upserts list their columns (the role and
the origin stay as written), and the guard keeps a merged incident resolved and merged against its
re-entry (the re-activation it believes it made is dropped: the alert stays out of an incident
until its next Enter). There is no Down section (T11-012); the reverse drops the table, the
columns, the constraints and the index and restores migration 34's guard.

## Schema (migration 36)

`server/migrations/00036_incident_origin_runs.sql` (#706, T11 §4.5, [RCA stage 1](rca-stage1.md),
[ADR-0082](../../designs/adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md)) is
metadata and one new empty table (T11-012): a nullable column and a `NOT VALID` constraint
(validated by the next release, T11-013); no backfill and no rewrite, under a 5 s lock timeout and a
1 min statement timeout.

| Change | Detail |
|---|---|
| `incident_origin_runs` | one row per incident: its latest stage-1 run's `inputs_hash` (32 bytes), `engine_version` (1 to 32 characters), `degraded`, `unit` (1 to 200 characters; null: no candidate), `fencing` (the run's term) and `ran_at` (`clock_timestamp()`). Primary key and composite foreign key `(org_id, incident_id)` to `incidents`. RLS template (T11-003); `pulsus_app` may select, insert, update and delete |
| `incident_origin_results.onset` | the origin episode's start (null: not checked at fold, the test writer) |
| `incident_origin_results_unit` CHECK, `NOT VALID` | replaces `incident_origin_results_unit_check`: a unit of at most 200 characters, and `''` (a clear) only with no entity and nothing explained |

The statements are in `server/queries/rca.sql` (new): `RCAIncident`, `RCAIncidentForShare`,
`RCAIncidentEntities`, `RCAEntityOnsets`, `RCARun`, `RCAPendingResults`, `RecordOriginRun`,
`RCAOpenIncidentsAfter`, `OriginEpisodeLive` and `DeleteAllOriginRuns`; `InsertOriginResult`
(the onset and an optional `created_at`) and `OriginResults` (the onset) change in
`server/queries/incidents.sql`. Each names `org_id` (T11-002). The run records and the results are
written by the stage-1 runner in the leader's fenced transaction; the grouper's recovery deletes
both.

A schema-35 binary serves schema 36 (`TestStage1ClearOldBinary`, `make itest-old-binary`): it never
reads the run records or the onset, deletes a clear as undecodable (counted as `decode`) and folds a
result without the fold-time check; once this release leads, its next run writes the clear again
(ADR-0082 decision B). There is no Down section (T11-012); the reverse drops the table and the
column and restores migration 35's unit CHECK.

## Schema (migration 37)

`server/migrations/00037_owner_routing.sql` (#703 part 1, T11 §4.6,
[ADR-0083](../../designs/adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md),
[owner of origin](alert-dispatcher.md#owner-of-origin), [the send gate](alert-delivery.md#the-send-gate))
is metadata, one new trigger and two functions replaced (T11-012): nullable columns, no backfill and
no rewrite, under a 5 s lock timeout and a 1 min statement timeout.

| Change | Detail |
|---|---|
| `notify_groups.effective_ref`, `routing_entity_key` | an owner group's recorded contact point uid; the entity fixed at its first page (`''` none) |
| `nflog_lineages.superseded_at` | set only by an owner change, in the deadline's fenced transaction |
| `delivery_jobs.lineage_id`, `gate_due_at`, `gate_expires_at` | an owner job's lineage; a gated row's due time and absolute expiry (enqueue + lifetime) |
| `notify_digest_members.lineage_id` | an owner member's lineage |
| `pulsus_gate_owner_job()`, trigger `delivery_jobs_gate_owner` | `BEFORE INSERT OR UPDATE` of `delivery_jobs`, as the invoker: a row with `lineage_id` or `gate_due_at` (on INSERT also a digest job whose digest has an owner member) keeps `due_at` `infinity` and `send_at` and `digest_due_at` NULL; a finite due written moves into `gate_due_at` (the earliest); on INSERT `gate_expires_at` is `expires_at`, or `now()` + `digest_lifetime` |
| `pulsus_contact_in_use()` (migration 17) | also refuses (PD409) a contact point that an owner group names (`receiver_ref = '@owner:' || uid`) |
| `pulsus_integration_outcome()` (migration 19) | no outcome for a job expired `superseded: receiver changed` |

Follow-up indexes, built concurrently by `migrate` after the migrations: `delivery_jobs_gate_due
(org_id, gate_due_at) WHERE gate_due_at IS NOT NULL AND done_at IS NULL` (the gated claim branch),
`delivery_jobs_lineage (org_id, lineage_id) WHERE lineage_id IS NOT NULL AND done_at IS NULL` and
`notify_digest_members_lineage (org_id, lineage_id) WHERE lineage_id IS NOT NULL` (the retention).

New statements: `SupersedeLineage`, `LineageGate` (`FOR SHARE`) in `dispatch.sql`; `SupersedeJob`
in `delivery.sql`; `LockDigestByJob`, `DigestMemberLineages` in `digest.sql`; `IncidentOriginEntity`
in `incidents.sql`; `WakeHeldGatedJobs` in `alertrules.sql`. Changed: the claim's gated branch and
`gate_expires_at` cap, the retry and hold of a gated row, the enqueue's and the members' lineage,
`SetDeliveryJobBody`'s optional payload, the groups' new columns, `PruneDeadLineages` (a superseded
lineage stays while an unfinished job or a member names it), `PolicyRefsInUse` (`@owner:` groups),
the health reads (`DeliveryOutcomes`, `ContactPointLatest`) leaving superseded decision rows out,
and `DeliveryJobsStats` (`coalesce(gate_due_at, …)`). Each names `org_id` (T11-002).

A schema-36 binary serves schema 37 (`TestOwnerMixedVersion`, `TestGateHeldDigestOldResume`,
`make itest-old-binary`): it never claims owner work, whatever it writes to a gated row, its leader
refuses an owner tree, and a digest it flushes holding an owner member is gated. A schema-35 binary
refuses schema 37 in `serve` and `migrate` (deploy 36 everywhere first). There is no Down section
(T11-012); the reverse drops the trigger, its function and the columns and restores the two
functions.

## Schema (migration 39)

`server/migrations/00039_routing_part_b.sql` (#635, T11 §4.6,
[ADR-0077](../../designs/adr/0077-policy-groups-by-receiver-and-label-set.md) §2 and §8,
[inhibition](alert-dispatcher.md#inhibition), [the chunked cut](alert-dispatcher.md#the-chunked-cut),
[used-by](contact-points.md#used-by-and-a-confirmed-delete)) is three new tables, nullable or
constant-default columns, three stamp triggers, the sources guard and the guard function replaced (T11-012): no
backfill and no rewrite, under a 5 s lock timeout and a 1 min statement timeout.

| Change | Detail |
|---|---|
| `rule_routes` | `(org_id, rule_id, route_id)` with `seen_at`: the routes of the routed version a rule's episodes were placed at, moved at most hourly; index `rule_routes_route (org_id, route_id)` |
| `inhibit_sources` | `(org_id, alert_key, starts_at, effective_from)` with `effective_to` (NULL open), `rule_id`, `state`, `labels`: every episode's instance labels and state over time; index `inhibit_sources_to (org_id, effective_to)`; the versions of one alert key never overlap (the writer's check) |
| `cut_plan` | `(org_id, target, alert_key, starts_at, group_hash)` with `op` (`keep`, `add`, `drop`, `end`), `route_ids`, `group_key`, `ref`, `group_labels`, `next_flush_at`, `incident_id`, `fallback`, `ends_at`: a chunked switch's plan, computed from one repeatable-read snapshot and applied by its chunks; deleted when the cut ends |
| `nflog.carried` | `jsonb NOT NULL DEFAULT '[]'`: the members a row keeps as sent while inhibited |
| `alert_rule_versions.effective_at` | when the version took effect; NULL on older rows reads as `created_at` |
| `notify_alerts.inhibited_by` | the inhibition rule id a copy was inhibited by at its group's last decision |
| `dispatch_state.cut_target`, `cut_b`, `cut_eb`, `cut_cursor`, `cut_planned`, `sources_ready` | the durable chunked cut (target, B, E_B, the last alert key placed, whether its plan is written whole); whether the organisation's sources were backfilled |
| `pulsus_rule_version_effective()`, trigger `alert_rule_versions_effective` | `BEFORE INSERT`: a NULL `effective_at` takes `clock_timestamp()` after the rule row's `FOR UPDATE` lock |
| `pulsus_rule_deleted_stamp()`, trigger `alert_rules_deleted_stamp` | `BEFORE UPDATE OF deleted_at` when it becomes set: a `deleted_at` written as the transaction's time (`now()`, every release's delete) becomes `clock_timestamp()`; an explicit other time is kept |
| `pulsus_rule_restored_stamp()`, trigger `alert_rule_deletions_restored_stamp` | `BEFORE INSERT`: a `restored_at` written as `now()` becomes `greatest(clock_timestamp(), deleted_at)` after the rule row's lock |
| `pulsus_dispatch_guard()` (migration 17) | replaced: `'3'` (this release's dispatcher) passes; `'2'` (the previous release's) passes unless the organisation is in a chunked cut (P0001); any other write keeps migration 17's check. New triggers on `inhibit_sources` and `cut_plan` |
| `pulsus_sources_guard()`, triggers `alert_events_sources_guard` (`BEFORE UPDATE OF consumed_at` when it becomes set) and `notify_alerts_sources_guard` (`BEFORE INSERT OR UPDATE OR DELETE`) | without `pulsus.dispatch_writer = 'sources_v1'` (set by this release's `MarkDispatcher`), refuses (P0001) the write for an organisation with `sources_ready`: a previous-release leader cannot fold or end episodes without their sources |

RLS and `org_isolation` on the three tables; `pulsus_app` holds `SELECT, INSERT, UPDATE, DELETE`
on them.

New statements (`queries/routingb.sql`): the source writes (`OpenSourceVersions`,
`DeleteZeroSources`, `CloseSources`, `UpdateSourcesInPlace`, `UpsertSources`), the reads at a
deadline (`SourcesAt`, `LockRulesShare`, `RulesIneligibleAt`, `RuleHeadsAt`), the retention
(`SourcesFloor`, `PruneInhibitSources`, `PruneRuleRoutes`), the upgrade (`BackfillInhibitSources`,
`SetSourcesReady`), `SetInhibitedBy`, `UpsertRuleRoutes`, `RuleRoutesAt`, the cut (`DispatchCut`,
`StartCut`, `AdvanceCut`, `EndCut`, `DeleteCutPlan`, `SetCutPlanned`, `CutFrozen`, `InsertCutPlan`,
`CutPlanChunk`, `OrgOpenKeyCount`, `OrgOpenEpisodesBetween`, `OrgOpenEpisodesRead`), the frozen
heartbeat (`PendingHeartbeats`) and used-by (`UsedByRules`, `UsedByGroups`). Changed:
`MarkDispatcher` sets `'3'` and `pulsus.dispatch_writer = 'sources_v1'`; `GroupEpisodes` reads `inhibited_by`; `LastNflog` and `InsertNflog`
carry `carried`; `InsertDelivery` writes `rule_id` and `labels_hash`. Each names `org_id`
(T11-002).

A schema-38 binary serves schema 39 (`TestInhibitSourcesUpgradeOldBinary`,
`TestChunkedSwitchOldLeaderOldBinary`, `TestSourcesGuardOldLeaderOldBinary`, `make itest-old-binary`): it never reads the new tables or
columns, its dispatcher marks `'2'` and is refused only mid-cut, and its strict parser refuses a
policy with `inhibitRules`, so its leader never routes such an organisation. The episodes it folds
have no source versions: this release backfills them at its first ingest per organisation, and from
then on the sources guard refuses its folds and episode writes there. There
is no Down section (T11-012); the reverse drops the tables, the columns, the three triggers and
their functions and restores migration 17's `pulsus_dispatch_guard`.

## Schema (migration 41)

`server/migrations/00041_delivery_order.sql` (#754, T11 §4.6,
[PagerDuty order](pagerduty.md#order-the-latest-notification-wins)) adds two nullable columns
without a default, one sequence and one index over the new all-NULL columns (no backfill, no
rewrite; T11-012 to T11-014), and replaces the outcome function. 5 s lock timeout, 1 min statement
timeout.

| Object | Columns and checks |
|---|---|
| `delivery_jobs.order_key` | `bytea`, nullable: SHA-256 of the contact point, the integration uid and the lineage's thread for an ordered kind (pagerduty, incidentio, jira); of the contact point, the integration uid and the group key for every other kind's notification job (#772); NULL for a digest, a test, a heartbeat, a pipeline notification and an older writer's job |
| `delivery_jobs.order_seq` | `bigint`, nullable: `nextval('delivery_order_seq')` at the insert, under the dispatcher's group lock. Not unique in a lane: a refused message's own part has the refused job's (#790) |
| `delivery_order_seq` | a `bigint` sequence; no tenant data, never reset; `USAGE` for `pulsus_app` |
| `delivery_jobs_order` | `(org_id, order_key, order_seq) WHERE order_key IS NOT NULL` |
| `pulsus_integration_outcome()` | migration 37's, and no outcome for `superseded: newer notification` either unless the job had a known failed attempt (`attempt − lost_resends − not_sent_attempts > 0`) and no newer job of its lane is `delivered`, which counts as failed |

The statements are in `server/queries/delivery.sql`: `EnqueueDeliveryJobs` (with `order_keys`),
`ClaimDeliveryJobs` (returns the two columns, and leaves out a job while an earlier unfinished one of its
lane is due within 20 s, #772; `DisableJIT` runs before it), `LockOrderLane` (`pg_advisory_xact_lock` on the
organisation and the lane), `OrderLaneState` (whether a newer job of the lane exists and whether one was
delivered, the latest claim expiry of an earlier and of a newer in-flight one), `PreviousInLane` (the job before
a place, whose alerts a newer one's freeze may take over, #772; never a refused job that has an own part, #790), `SupersedeByNewer`,
`EnqueueInLane` (a job at a given place and `created_at`, #790), `ShareContactPoint` (the contact point `FOR SHARE`
before a job's row, in a transaction that then inserts a job: the order of a contact point's save, #790; the watchdog's `ShareFallback` does the same for the fallback, #817) and `WakeEarlierInLane` (the jobs before a place that wait for a
retry are due now, #790). #772 and #790 needed no migration: [order](alert-delivery.md#order). A schema-40 binary serves schema 41: it never writes
the columns. There is no Down section (T11-012); the reverse drops the index, the columns and the
sequence and restores migration 37's function.

## Schema (migration 40)

`server/migrations/00040_webhook_auth.sql` (#602, T11 §4.6,
[ADR-0085](../../designs/adr/0085-credential-requests-in-webhook-delivery.md),
[credential requests](alert-delivery.md#credential-requests)) is constant-default and nullable
columns, a policy replaced, two triggers, two functions and one new table with one row (T11-012):
no backfill and no rewrite, under a 5 s lock timeout and a 1 min statement timeout.

| Change | Detail |
|---|---|
| `delivery_jobs.needs_webhook_auth` | `boolean NOT NULL DEFAULT false`: the job's integration has OAuth2 or a client certificate |
| `delivery_jobs.token_attempts`, `token_status`, `token_class`, `token_reason` | the failed credential requests' count and the last one's status (`int`, NULL when not reached), class and reason |
| `delivery_jobs.not_sent_attempts` | `bigint NOT NULL DEFAULT 0`: attempts closed `not_sent` |
| `delivery_jobs.receiver_unknown` | `boolean NOT NULL DEFAULT false`: a lost receiver mark not yet resolved by a sent attempt's outcome |
| `pulsus_has_cap(c)` | whether `pulsus.caps` (transaction-local) names `c` |
| policy `org_isolation` on `delivery_jobs` | `USING (org_id = pulsus_org() AND (NOT needs_webhook_auth OR pulsus_has_cap('webhook_auth_v1')))`, `WITH CHECK (org_id = pulsus_org())`: applied by `SELECT … FOR UPDATE`, `UPDATE` and `DELETE` as a filter |
| policy `org_read` on `delivery_jobs` | `FOR SELECT USING (org_id = pulsus_org())`: every session of the organisation reads every job, so an older producer's `INSERT … RETURNING` (the heartbeat schedule) succeeds |
| `pulsus_flag_auth_job()`, trigger `delivery_jobs_flag_auth` | `BEFORE INSERT`, as the invoker: reads the contact point `FOR SHARE` and sets `needs_webhook_auth` when the job's integration has `auth.kind = 'oauth2'` or `tls.clientCert` |
| `capability_activation` | `(cap PRIMARY KEY, state, since, last_noncapable_at)`; seeded `webhook_auth_v1` `pending`; no RLS, `pulsus_app` holds `SELECT, UPDATE` |
| `pulsus_cap_noncapable_seen()`, trigger `members_noncapable_cap` | `AFTER INSERT OR UPDATE` on `members`: stamps `last_noncapable_at` (and turns `active` into `deactivated`) for every capability the row lacks |

Every organisation transaction of this release sets `pulsus.caps` to `webhook_auth_v1` with its
binding (`store.Db.Tx`). New statements: `TokenRetry`, `TokenFail`, `CountNotSent`,
`ClearReceiverUnknown` (`queries/delivery.sql`), `HideAuthJobs` (`queries/contactpoints.sql`),
`CapActive`, `ActivateCap`, `CapState` (`queries/digest.sql`). Changed: `ClaimDeliveryJobs`
returns the three counters, `CountLostResend` sets `receiver_unknown`, `DeliveryTestJob` returns
the token class and reason. Each tenant statement names `org_id` (T11-002).

A schema-39 binary serves schema 40: it never sets `pulsus.caps`, so it never claims, locks,
updates or fails a flagged job (it may read one; its inserts, with `RETURNING` too, succeed and are
flagged; `TestRollbackHeartbeatEnqueue`), and its heartbeat keeps `webhook_auth_v1`
from activating. There is no Down section (T11-012); the reverse drops the triggers, the
functions, the table and the columns and drops `org_read` and restores migration 11's policy.

## Schema (migration 42)

`server/migrations/00042_secret_kek_rotation.sql` (#603, T11 §4.7) is one column grant and two
functions: metadata only (T11-012). They let the maintenance role, and no other, enumerate the data
keys of every organisation.

| Object | Detail |
|---|---|
| `GRANT SELECT (org_id, id, kek_ref) ON data_keys TO pulsus_maint` | without `wrapped_dek`; `pulsus_maint` cannot read `secrets` |
| `secrets_data_keys(after_org uuid, after_id uuid, lim int)` | `(org_id, id, kek_ref)` after the cursor in `(org_id, id)` order; NULL cursors start at the beginning; `lim` outside 1 to 1000 is SQLSTATE `22023` |
| `secrets_kek_census()` | `(kek_ref, n)`: the data keys, retired ones included, per KEK id |

Both are `STABLE SECURITY INVOKER` with a pinned `search_path`, revoked from `PUBLIC` and granted to
`pulsus_maint`. A caller that row-level security applies to (`pulsus_app`, `pulsus_owner`, or a
`pulsus_maint` created without `BYPASSRLS`) gets `42501` instead of an empty answer, which would read
as "no data key uses this KEK" (`TestKeyScanMaintOnly`). The re-wrap itself is `RewrapDataKey`
(`queries/secrets.sql`), run as `pulsus_app` in organisation-bound transactions. `InRecovery`,
`AdvisoryXactLockHeld`, `OpenTransactions`, `HeldVirtualXIDs` and `PreparedTransactions` read only
server state that every role may see, no tenant row. There is no Down
section; the reverse drops the functions and revokes the grant.

## Schema (migration 43)

`server/migrations/00043_delivery_counts.sql` (#765, T11 §4.6, T16-016) keeps the
[delivery record](contact-points.md#health) of each contact point.

| Object | Detail |
|---|---|
| `notification_hour_counts` | key `(org_id, contact_point_id, hour, integration_uid)`; `sent`, `failed` `bigint`; the RLS template; written by the outcome trigger, pruned after 8 days (`PruneHourCounts`) |
| `pipeline_integration_health` | adds `last_failed boolean NOT NULL DEFAULT false`, `last_failed_at`, `last_failed_kind`, `last_failed_class`, `last_failed_status`, `last_failed_reason` |
| `contact_points.counts_since` | `timestamptz NOT NULL DEFAULT now()`: when its counts begin, the migration's time for the contact points that exist |
| `pulsus_integration_outcome()` | migration 41's body and the [delivery record](alert-watchdog.md#integration-health) |

`now()` is stable, so both `ALTER`s change metadata only; each waits at most 5 s for its lock, and
the migration can be run again when it gives up. Failures from before it are neither counted nor
marked. A schema-42 binary serves schema 43: it names its columns, and its workers fire the new
trigger. The week of one contact point reads the primary key: at most 168 hours for each of its
integrations (`TestContactPointWeekPlan`). There is no Down section; the reverse restores migration
41's function, then drops the table and the columns.

## Schema (migration 44)

`server/migrations/00044_old_policy_versions.sql` (#771, T11 §4.6) lets go of a contact point that only
policy versions name [that can no longer send](contact-points.md#writes-concurrency-and-errors).

| Object | Detail |
|---|---|
| `pulsus_dispatching(org)` | whether the live alerting leader's dispatcher has worked for the organisation in this term: `dispatch_state.flush_progress_token` is the lease's token |
| `pulsus_dispatch_idle(org)` | not so, now and until COMMIT: it locks the lease's row `FOR NO KEY UPDATE`, which every fenced write holds `FOR SHARE`. `false` too when one wait lasts 500 ms: a fenced write may wait for the contact point that the delete holds. Writes that overlap can make it wait several times, so the caller sets a `statement_timeout`. It sets `statement_timeout` and `idle_in_transaction_session_timeout` to 2 s for the rest of the transaction, as a fenced write has (`TestLeaseHoldBounded`) |
| `pulsus_policy_waits(org)` | an unread alert's event (`transition` or `flag` without an actor) or a notification group exists; served by `alert_events_pending`, whose range of events with a rule leaves out the heartbeats (`TestPolicyWaitsPlan`) |
| `pulsus_contact_in_use()` | migration 37's check, by the versions that can still send |

All run as the caller with a pinned `search_path`. The lease is locked only when an older version can
send to the contact point or names it, so other deletes never wait for the leader. The store's `TakeOverPolicy` sets
`policy_version` to the newest and `switched_at`, under the dispatcher's mark. Metadata only, no table is
locked. A schema-43 binary serves schema 44 (`TestOldVersionsOldBinary`). There is no Down section; the
reverse restores migration 37's function, then drops the three functions.

## Schema (migration 45)

`server/migrations/00045_notify_tickets.sql` (#757, T11 §4.6, ADR-0088) keeps [each alert group's ticket](tickets.md) at a
receiver that makes the id itself.

| Object | Detail |
|---|---|
| `notify_tickets` | key `(org_id, ticket_key)`, 32 bytes; `contact_point_id`, `integration_uid`, `external_id`, `external_key`, `create_at` (the stamp), `closed_at`, `updated_at`; the RLS template; written by the delivery workers, in the mark and in the finalise; pruned 30 days after `closed_at`, or 400 days after `updated_at` (`PruneTickets`) |

A new table: metadata only. A schema-44 binary serves schema 45: it never reads the table, and fails a job of the kind that
uses it. There is no Down section; the reverse drops the table.

## Schema (migration 46)

`server/migrations/00046_board_folders.sql` (#877, T11 §4.3) gives [boards folders of several levels](boards-api.md#folders).

| Object | Detail |
|---|---|
| `folders.parent_id` | the folder it is in; null for the root alone. `folders_parent` references `(org_id, id)`, `folders_not_own_parent` refuses a folder in itself; deeper cycles are refused by the service under the tree lock |
| `folders.path` | the uids from the top, `/<uid>/<uid>/`, rewritten for the whole subtree by a move; a rename leaves it |
| `folders.deleted_at` | a soft delete |
| `folders_title_len` | 1 to 100 characters |
| `folders_sibling_title` | unique `(org_id, parent_id, lower(title))` of the live rows; `lower` follows the database's locale |

The constraints are `NOT VALID`: they hold for every row written from here on, and a later release validates
them. Metadata only, no backfill, no rewrite (`TestMigration46`); it gives up after 5 s when a table is locked. A
schema-45 binary serves schema 46: it creates boards in the root, and its save of a board leaves the folder
(`TestFoldersOldBinary`, in `make itest-old-binary`). There is no Down section; the reverse drops the index, the
constraints and the two columns.

## Schema (migration 47)

`server/migrations/00047_board_areas.sql` (#879, IA-029, T11 §4.3) gives boards the areas [Shared and Personal](boards-api.md#shared-and-personal).

| Object | Detail |
|---|---|
| `folders.owner_id` | the user whose Personal area the folder is in; null in Shared. Every folder of before is shared |
| `folders_personal_root` | unique `(org_id, owner_id)` of the folders with an owner and no parent: the one root of an area, `managed_by` `system`, with a random uid |
| `folders_owner`, `pulsus_folder_owner()` | a trigger before every insert and update: a folder with a parent gets the owner of the root its `path` starts at, whatever the statement says |
| `boards.shared_version` | the head when the board was last moved to Shared; null for one that always was |

Metadata only, no backfill, no rewrite (`TestMigration47`); it gives up after 5 s when a table is locked. The statements of the
schema-45 and schema-46 releases run on it. A schema-46 binary shows the Personal area as a folder named
Personal, which it can't change, and can put boards and folders into it; the trigger gives those their owner
(`TestPersonalOldBinary`, in `make itest-old-binary`). A board it moves to Shared gets no `shared_version`, and the links it recomputes are
repaired by the [link sweeper](alert-rules-api.md) of this one. There is no Down section; the reverse
drops the trigger, its function, the index and the two columns.

## Schema (migration 48)

Local users and sessions (#60 part A, [authentication](authentication.md)). Additive: one nullable column, five empty
tables, functions and a trigger. No row is read or rewritten, and a release at schema 47 serves this schema while sign-in
is off.

| Object | What it is |
|---|---|
| `install_state.sign_in_since` | whether sign-in is required; null is off. `pulsus_app` may only read it |
| `users` | id (never the local principal's, `users_not_local`), e-mail in one normal form (unique per organisation), name, role, `active`, `etag`, last sign-in. No `DELETE` for `pulsus_app` |
| `user_passwords` | the argon2id hash, a `version` that each write names, `temporary_until`. **No grant** |
| `sessions` | the SHA-256 of the id, user, idle and absolute expiry, address. **No grant** |
| `known_devices` | the browsers a user has signed in on, by the hash of a cookie |
| `sign_in_failures` | the counters of failed sign-ins, by hashed keys |

- **Policies.** Beside `org_isolation` the five tables have `owner_all`, which lets the owner through: the functions run as
  the owner, and a session is looked up before an organisation is known. So the queries on these tables name the
  organisation themselves.
- **Functions.** `auth_password`, `auth_set_password`, `auth_own_passwords`, `auth_open_session` and
  `auth_close_user_sessions` work in the bound organisation only. `auth_lookup_session`, `auth_touch_session`,
  `auth_close_session` and `auth_prune` need none.
- **Lock order:** the advisory lock of changes to users (one administrator's change at a time), counters by key, users by id, the password, sessions, devices, the audit chain.
- **Binding.** This release binds with `pulsus_bind_org(org, audit_floor, caps, viewer)`; the viewer is null until migration 50.
  The form with two arguments, which earlier releases call, works as before while sign-in is off and raises **`PD401`**
  while it is on.
- **The alerting lease.** The lease statements bind no organisation, so the trigger `job_leases_sign_in_bar` guards them:
  while sign-in is on, an update that moves `expires_at` forward for a holder without the capability `sessions_v1` in
  `members` is skipped. A release or a yield passes. If the leader yields to such a process, the lease goes to
  another one when it runs out (15 s).

## Schema (migration 49)

Where imported boards came from (#888, [imported boards](boards-api.md#imported-boards)). Additive: one empty table. A
release at schema 48 serves this schema; it never touches the table, and refuses imports.

| Object | What it is |
|---|---|
| `board_imports` | one row for each board version that an import wrote: `source_key`, `source_hash` (SHA-256), `source_name`, `converter` and the `report` as `json`, which keeps its text (`jsonb` writes a number like 1e-16383 out in full). `SELECT` and `INSERT` only, as `board_versions` |
| `board_imports_key` | index `(org_id, source_key)`, for recognising a second import |

- A create with a record holds a transaction-scoped advisory lock on (organisation, key), taken before any row.
- The statements of `queries/board_imports.sql` count a record for a viewer only if its version is above
  `boards.shared_version`, or if they or the local principal wrote that version: while sign-in is off nothing is private.
- There is no Down section; the reverse drops the table.

## Schema (migration 50)

Row security by viewer, and the day sign-in is turned on (#60 part E). Policies and functions only: no row is read or rewritten. A release at
schema 49 serves this schema (`TestSignInOldBinary`).

| Object | What it does |
|---|---|
| Policy `viewer`, `RESTRICTIVE`, for `pulsus_app` | On `folders`: no owner, or the viewer's own, or the system. On `boards`: its folder is visible; on `board_versions` and `board_imports`: the board is |
| `pulsus_viewer()` | `pulsus.viewer`, which the binding sets: a user's id or `system`. When it is empty: `system` while sign-in is off, nobody while it is on |
| `pulsus_bind_org(org, audit_floor, caps, viewer)` | Also raises `PD401` for the local principal while sign-in is on |
| `pulsus_share_area(owner, title)` | Turns a Personal area into a folder at the top of Shared. The owner alone may call it |
| `personal_board_counts()` | How many live boards each user has in Personal |
| `leaver_share_area(user, title)`, `leaver_delete_area(user)` | For a disabled user of the organisation; for anybody else they do nothing |

- **The order in `pulsus_share_area` matters.** The trigger of [migration 47](#schema-migration-47) gives a folder the owner of its root. So the root
  first loses its owner, then gets its parent, and then every folder below is touched. The function fails if one still has an owner.
- A schema-49 release names no viewer. While sign-in is on it sees shared boards only, and its writes to Personal are refused.
- The policies look at `folders` by its primary key for each board, or once for all, as the planner likes
  ([cost](#cost-of-the-viewer-policies)).
- There is no Down section; the reverse drops the policies and functions and restores migration 48's `pulsus_bind_org`.

#### Cost of the viewer policies

Measured on PostgreSQL 16 with 6,000 boards, of which 2,020 are visible to the viewer, medians, statement time alone:

| Statement | Without | With |
|---|---|---|
| The tree's folders | 0.20 ms | 0.21 ms |
| The tree's boards | 5.1 ms | 5.8 ms |
| One board with its spec | 0.10 ms | 0.38 ms |
| The list of boards | 5.9 ms | 9.6 ms |


## Schema (migration 51)

Service accounts and access tokens (#60, [authentication](authentication.md#access-tokens)). Additive: a nullable column, two empty tables, functions and triggers; no row is read or
rewritten. The release at schema 50 serves this schema (`TestTokensOldBinary`).

| Object | What it holds or does |
|---|---|
| `audit_events.token_id` | The token that an event was caused with. It is in the event's hash only when it is set, so the chains from before verify (`TestAuditHashToken`) |
| `service_accounts` | `name`, `name_key` (the name as the server compares it, unique), `role`, `active`, `etag`. Disabled, never deleted. `pulsus_app` may read, add and change them |
| `api_tokens` | The SHA-256 of a token (`secret_hash`), its owner (exactly one of `user_id` and `service_account_id`), `role`, `last4`, who made it, `expires_at`, last use, `revoked_at`. **No grant** |
| `auth_lookup_token(hash)` | Before an organisation is bound: the token, its owner, both roles and its state. Only for `kind` `access`: a later release that narrows tokens gives them another kind, and this one refuses them |
| `auth_touch_token(hash, ip)` | Last use, at most every 5 minutes. It skips a row that is locked, so no request waits for a revocation |
| `auth_add_token(…)` | Makes a token in the bound organisation under the locks of its owner and its maker, or says why not: `owner`, `role`, `many`, `password` |
| `auth_tokens()` | The organisation's tokens without the hash; ended ones for 90 days |
| `auth_revoke_token(id)`, `auth_revoke_user_tokens(user)` | Set `revoked_at` |
| Triggers `api_tokens_end` | On `users` and `service_accounts`: `active` turning false revokes the owner's tokens. On `user_passwords`: a temporary password revokes the person's. `SECURITY DEFINER`, since `pulsus_app` updates users and may not touch tokens |

- **The order of locks** in `auth_add_token` is users by id, `user_passwords`, `service_accounts`, `api_tokens`. A disabling at the same moment comes wholly before it or wholly after it, and no live token is left either way
  (`TestTokenRace`).
- **The migration's own locks** come first and all at once, in the order in which a change of a user takes them, with 1.2 s for each wait. When it can't have them it lets go of all, waits a second and tries again, 15 times. So a
  transaction that stays open holds others up for a moment only (`TestMigration51BesideWriter`).
- There is no Down section; the reverse drops the triggers, the functions, the tables and the column.

## Schema (migration 52)

Ids of the caller's choice ([boards and folders](boards-api.md#ids-of-the-callers-choice), [rules](alert-rules-api.md#ids-of-the-callers-choice)). Additive: three columns with constant defaults; no row is read or rewritten.

| Object | What it is |
|---|---|
| `alert_rules.starts_fresh` | The rule was deleted and is back, and no tick has run since: the next one [starts every instance anew](alert-rules-api.md#import-and-restore) and clears it with its mark |
| `boards.links_gone` | The board's delete marked the links to it. False for a live board, and for one deleted before this migration |
| `alert_rule_links.board_gone` | The link was made for a board that is deleted; it doesn't bind to the next board of the uid ([a uid used again](rule-link-lifecycle.md#a-uid-used-again)) |

- `UNIQUE (org_id, uid)` stays on `boards`, `folders`, `alert_rules` and `contact_points`. A deleted board, folder or contact point gives its uid up by an update of its own `uid`, under its row lock.
- **The migration's locks** on the three tables come first. It waits for `alert_rules` alone, 1.2 s at most, and takes the others only if they are free; else it lets go and tries again, 35 times. So it never
  waits while it holds one, and can't deadlock with a reader (`TestMigration52BesideWriter`).
- There is no Down section; the reverse drops the columns.

## Schema (migration 53)

[Silences](silences.md) (ADR-0098). Additive: three empty tables, columns that are null or have a constant default, and one more value in two CHECKs. No row is read or
rewritten. The [dispatcher](alert-dispatcher.md#silences) reads the silences and writes the marks and looks; it also writes `silenced_alerts`.

| Object | What it is |
|---|---|
| `silences` | One row per silence: `uid` (unique in the organisation), `etag`, `scope` and `schedule` as sent, `alert_keys` (rule id and labels hash of the alerts it names), `reason` (3 to 500 characters), `last_end`, who and when; pruned with the [alert history](silences.md#what-people-see); `ended_at`: the whole of it was ended by hand; `wake_pending`: the leader has yet to look at the groups it mutes |
| `silence_windows` | Its windows, from `starts_at` until before `ends_at`. `planned_end` is set only on one that was ended by hand. Gone with the silence |
| `silenced_alerts` | Which alert which silence muted from when to when, for people to see; no decision reads it. The trigger `pulsus_silenced_alert_notify` sends the [feed's](alert-feed.md) notice when a row begins or ends |
| `notify_alerts.muted_by`, `.unmuted_at` | What mutes the copy (`silence:<id>`, or `moved` or `asked`: its alert was held back before it came to this group), and when a message told it after a mute |
| `notify_groups.look_at`, `.muted_by`, `.regular_at` | When to ask whether a mute has gone, the silences that mute here, and the regular deadline meanwhile |
| `delivery_jobs.after_mute` | The message tells only alerts that come out of a mute |
| `nflog.reason`, `notify_digests.cause` | Also `unmuted`, and `after_mute` |

- The three tables have the row-level security template and `SELECT, INSERT, UPDATE, DELETE` for `pulsus_app`.
- **The migration's locks** come first and all at once: `delivery_jobs` with a wait of 1.2 s, the four tables of the dispatcher and `orgs` only if they are
  free. Else it lets go of all, waits 0.2 s and tries again, 35 times. So it can't deadlock with a dispatcher or a worker, and holds nobody up for more than a
  moment (`TestMigration53BesideWriter`).
- **Afterwards** `migrate` builds `notify_alerts_open (org_id, alert_key) WHERE ends_at IS NULL`, `notify_groups_look (org_id, look_at) WHERE look_at IS NOT NULL` and
  `delivery_jobs_claim (org_id, after_mute, coalesce(send_at, due_at)) WHERE done_at IS NULL` concurrently, and validates the two CHECKs. No writer waits for that
  (T11-013). Beside 100 000 rows each, the migration takes about 0.1 s and this 0.2 s.
- A schema-52 server beside it works as before: it names its columns and writes only the old values. Its claim may read `delivery_jobs_claim` in place of
  `delivery_jobs_ready`, at the same cost (`TestClaimPlanAfter53`).
- There is no Down section; the reverse drops the tables, the function and the columns and restores the two CHECKs.

## Schema (migration 54)

[Saved queries](saved-queries.md) (T11 §4.3, T11-028). Additive: one empty table.

| Object | What it is |
|---|---|
| `saved_queries` | One row per saved query: `uid` (unique in the organisation), `owner_id` (whose Personal area it is in; null: Shared), `title`, `lang`, `spec`, `etag`, who made it (`created_by_kind`, `created_by`, never changed) and who changed it last, when |
| `saved_queries_area` | Index `(org_id, owner_id)`, for the list and the count of an area |
| Policy `viewer`, `RESTRICTIVE`, for `pulsus_app` | No owner, or the viewer's own, or the system, as on `folders` ([migration 50](#schema-migration-50)) |

- It has the row-level security template and `SELECT, INSERT, UPDATE, DELETE` for `pulsus_app`. A delete removes the row.
- `sign-in on` needs this schema: it shares the local principal's rows.
- There is no Down section; the reverse drops the table.

## Schema (migration 55)

The [history of boards](boards-api.md#history) (T11-029 to T11-031, [ADR-0104](../../designs/adr/0104-what-changed-in-a-board-is-worked-out-at-the-save.md)). Additive: columns that may be null, one empty table and two
indexes. Nothing is filled in, so for a board that was deleted before nobody is named, and older versions have no facts.

| Object | What it is |
|---|---|
| `board_versions.changes` | What the version changed: `{"v": 1, "items": […], "more": 0}`, with `v` the number of the rules. Null for the first version, and for one written before or by an older server |
| `board_versions.private` | Written in the Personal area of a person. Null: nobody said, before this migration or by an older server |
| `board_versions.restored_from` | The version that a restore took. Null for any other version |
| `board_events` | One row for each `move`, `delete` and `undelete` of a board: the version and the uid it had, when, who, `private`, `live` (false for the move of a deleted board), the areas, and for a folder in Shared its id and the titles on the way to it from the top (`{}` for the top itself). `shared_version` is the board's when it left Shared. |
| `boards.delete_event` | The event of this deletion. Null for a live board, and for one that an older server or the deletion of a leaver's area deleted |
| `alert_rule_links.board_gone_id` | The deleted board that a marked link was made for. Null when nobody knows |
| `boards_deleted` | Index `(org_id, deleted_at DESC, id)` of the deleted boards |

- `board_events` has the row-level security template, the policy `viewer` of `board_versions` ([migration 50](#schema-migration-50)) and `SELECT, INSERT` for `pulsus_app`: it is append-only. `at` is the
  clock and not the start of the transaction, so that of two that waited for one board the later one is later.
- `private` is worked out in the two `INSERT` statements from the board's folder, so no writer can forget it.
- **The migration's locks** come first, as in [migration 52](#schema-migration-52): `boards` alone with a wait of 1.2 s, then `board_versions` and `alert_rule_links` only if they are free; else it lets go and tries again, 35 times.
- A schema-54 server beside it works as before. What it saves has no facts and no mark, and what it deletes names no event; then [less may show](boards-api.md#history), never more.
- There is no Down section; the reverse drops the table and the columns.

## Schema (migration 56)

Ends of alerts that nobody saw ([dispatcher](alert-dispatcher.md#ingest-events-into-episodes), T16-003). Additive: `notify_alerts.unseen`, a text that may be null, without a default.

- NULL on every copy but those of an alert that fired and whose data stopped: `open` while what it opened outside waits for somebody to see it fine, `back` once it fires again, `fine` once it was seen so, until that is told.
- A schema-55 server beside it names its columns and writes such an end as any other.
- There is no Down section; the reverse drops the column.

## Schema (migration 57)

What an entry of the [audit log](audit-log.md) is about, and the indexes that its page will read by (ENT-018). Additive: two columns that may be null, and four indexes. No row is read or
rewritten, and nothing is filled in.

| Object | What it is |
|---|---|
| `audit_events.subject_id` | The id of the board, folder, contact point or saved query. Null for other kinds, and for an entry from before or by an older server |
| `audit_events.subject_version` | The version of a board that the change made |
| `audit_events_subject` | Index `(org_id, subject_id, at)` where there is a subject |
| `audit_events_actor_action` | Index `(org_id, actor_id, action, at)` |
| `audit_events_token`, `audit_events_token_action` | Indexes `(org_id, token_id, at)` and `(org_id, token_id, action, at)` where there is a token |

- **Size first.** The builds are plain ones, for which every audited change waits. If the months without all of the last three indexes are over 1 GB together, the migration stops with
  `audit_index_size` (SQLSTATE `PD001`) and has changed nothing; [the operator builds them month by month](../operations/audit-log.md).
- **Its lock** is `ACCESS EXCLUSIVE` on `audit_events` and every month of it, with a wait of 1.2 s; else it lets go and tries again, 35 times, as in [migration 52](#schema-migration-52).
- A schema-56 server beside it writes entries without the two columns, in the same chain (`TestAuditHashNewFields`).
- There is no Down section; the reverse drops the indexes and the columns.

## Schema (migration 58)

[Saved queries](saved-queries.md) for traces: the check `saved_queries_lang_check` takes `traceql` beside `promql` and `logql`.

- It is added `NOT VALID`, and `migrate` validates it afterwards, which holds nobody up (T11-013). No row changes.
- A server of the release before writes the other two languages as it did, and reads, lists and deletes one of traces. It doesn't know `traces`: its answers leave that out, and a change of the
  name or area made through it takes `traces.by` away. The query's text stays; the page then chooses what the rows are by.
- There is no Down section; the reverse deletes the saved queries for traces and restores the check.

## Schema (migration 59)

How long an organisation keeps its [audit log](retention.md#the-audit-log) (ENT-017). Additive: the release before it goes on beside it, by the same functions.

| Object | What it is |
|---|---|
| `retention_policies` | The domain `audit` with 13, 25, 37, 61 and 84 months; `back_until` and `back_floor`. The trigger `retention_policies_audit` sets them and `floor_min` for that domain, and refuses to move a row to another domain or organisation |
| `install_state` | `audit_run_at`, `audit_run_since` and `audit_held`, of the daily drop |
| `pulsus_audit_back` | Until when a longer class would show entries again |
| `audit_chain_heads` | `new_since`: when the log got its first entry with a hash of [the new form](audit-log.md#the-chain) |
| `audit_chain_cuts` | One row for each log whose first months are gone: `at` and `hash` of the last entry that went. The migration writes the first from the `prev_hash` of each log's oldest entry, or from `audit_chain_heads` if no entry is left. If the release before drops a month at the very moment of the migration, its cut is missing until the next month goes. `pulsus_app` may only read it |
| `audit_maintain` | Policies by which `pulsus_audit_partitions_maintain` reads the log and writes the cuts |
| `pulsus_bind_settings`, `pulsus_retention_default`, `pulsus_audit_partitions_maintain` | Replaced, with the same parameters: the floor and the drop go by the policies, in UTC |

It takes a lock on `audit_events`, `audit_chain_heads`, `retention_policies` and `install_state` together, which every transaction reads. It tries for 1.2 s at a time and lets the others pass in between, for about 50 s; if it gets none, `migrate` fails and has changed nothing.

## Schema (migration 60)

How far the [copy of the audit log](../operations/audit-copy.md) at a PulsusDB is (ENT-019). Additive: one empty table, which stays empty while `audit_copy` is off, and the kind `audit_copy_behind` in `pipeline_alerts_kind_check` (`NOT VALID`, so no row is read), for the [watchdog's warning](alert-watchdog.md).

| Column of `audit_export_cursors` | What it is |
|---|---|
| `org_id`, `sink` | The key; `sink` is `pulsusdb` |
| `last_at`, `last_id` | The last entry that is sent or skipped; `-infinity` and null if the log was empty when the copy began |
| `from_at` | `last_at` when the copy began: the entry of that time was never sent |
| `claim`, `claim_until` | The server that sends, and until when it has the copy to itself |
| `retry_at`, `failing_since`, `failures`, `last_error` | Nobody tries before then; since when it fails, how often in a row, and why |
| `skipped` | Entries that were never sent: too old, or not taken by the source |

- `pulsus_app` may read, insert and update, not delete.
- A server of the release before doesn't know the table. What it writes into the log is copied by those beside it (`TestAuditCopyOldBinary`). It sends and shows a warning of the new kind like any other; its watchdog finds nothing of that kind and ends it, and this release's raises it
  again, so while both run and the copy stands still a fallback contact point may get a message every 5 minutes, at most 12 an hour (`TestAuditCopyBehindOldBinary`).
- There is no Down section; the reverse drops the table. The copy then begins anew at the head of the log.

## Row-level security

Every tenant table has the same template (T11-003):

```sql
ALTER TABLE t ENABLE ROW LEVEL SECURITY;
ALTER TABLE t FORCE ROW LEVEL SECURITY;     -- also binds the table owner
CREATE POLICY org_isolation ON t USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org());
```

(`orgs` uses `id` instead of `org_id`.) Access fails closed. A transaction that has not set
`pulsus.org_id` sees no rows and can write none. A transaction bound to organisation A cannot read
B's rows, and an insert for B is refused with SQLSTATE `42501`.

In Go, `internal/store` is the only package that talks to Postgres (T06-016, T11-023, enforced by
lint). `Db.Tx(ctx, org, fn)` is the only way to get a transaction:

1. The zero organisation is refused with `ErrNoOrg` before a connection is taken.
2. It begins a `READ COMMITTED` transaction.
3. It runs `SELECT public.pulsus_bind_org($1, $2, $3, $4)`: the organisation, the audit floor (see [retention floor](#retention-floor)), the
   binary's capabilities and the [viewer](authorization.md#boards-and-folders-who-a-statement-is-for) of the context. The
   settings are transaction-local, so a pooled connection carries no organisation, class or floor
   after commit or rollback. Any error of `pulsus_bind_org` fails the transaction before `fn`
   runs; there is no fallback. (Integration tests that migrate to a schema before migration 25 opt
   in, in itest builds only, to binding the default classes' settings instead.)
4. It runs `fn`. An error or panic rolls back, and a panic is re-raised. Otherwise it commits.

Cancelling `ctx` cancels the statement in flight. Outside `Tx`, the store runs only these
statements, none of which reads a tenant row except through a definer that returns no tenant
content: `Ping`, `SchemaVersion`, `RoleBypassesRLS`, `InstallState`, `MaintainAuditPartitions`,
`AuditPartitionHorizon`, `MaintainAlertingPartitions`, `RulesForEval` (`rules_for_eval`, ids and
metadata only), `AlertingOrgIDs` (`alerting_org_ids`, ids only), `RetentionPending` (`pulsus_retention_pending`,
ids, domains and times only), `LISTEN dash_alerting_rules`,
`LISTEN dash_delivery_jobs`, and the lease statements on
`job_leases` and `members` (the lease connections' session check, acquire, renew, release,
`NOTIFY`, `LISTEN`, backend termination, `clock_timestamp()` samples and the heartbeat).
`Db.FencedTx(ctx, org, fence, fn)` is `Tx` behind the lease guard: the guard runs first, then the
organisation is bound as in `Tx` ([fenced writes](alerting-leader.md#fenced-writes)). Queries are written in `server/queries/*.sql` and compiled by sqlc into
`internal/store/dbgen`.

## Connections per replica

Each `serve` replica opens two pools as `pulsus_app` and no other connection:

| Pool | URL | Peak connections | `application_name` |
|---|---|---|---|
| main | `postgres.app_url_ref` | `postgres.pool_max` (default 32, 1 to 512) | the URL's `application_name`, default `pulsus-dash` |
| lease | `alerting.lease.dsn_ref` (default: the app URL) | 6: the lease loop's connection, the reserved release connection and four `LISTEN`s (the lease, the rule cache, the delivery jobs, the alert feed); 5 with `alerting.delivery.enabled: false` | its URL's `application_name` (default `pulsus-dash`) with `-lease`: the app URL's name unless `alerting.lease.dsn_ref` is set, then that URL's |

So **a replica's peak is `postgres.pool_max` + 6 connections: 38 at the defaults.** The
evaluator, the dispatcher, the delivery worker, the watchdog and every other component share the
main pool; none opens its own. Each lease connection is held by one user at a time and closed
before that user reopens it ([lease connections](alerting-leader.md#lease-connections)).

The main pool opens connections on demand and keeps an idle one for up to 30 minutes. A replica's
start-up runs its background loops at once, so an idle replica that has just started holds about
11 main connections and its 6 lease connections (17 in all, measured on PostgreSQL 15 and 16 with
one organisation); under load it grows up to the peak.

**Sizing.** The replicas' peaks, plus `migrate` (a few connections while it runs) and any other
client, must fit in `max_connections` minus `superuser_reserved_connections`: 97 on a default
PostgreSQL (100 and 3). Two replicas at the defaults (76) fit; three (114) do not, so set
`postgres.pool_max` to `(97 − other clients) ÷ replicas − 6` or lower, for example 20 for three
replicas (78). A replica that finds no free slot gets `too many clients already` or `remaining
connection slots are reserved` (SQLSTATE `53300`) on the statement that needed the connection.

**Attribution.** Give each replica its own `application_name` in its app URL (for example
`?application_name=pulsus-dash-0`) to tell the replicas and their pools apart. When
`alerting.lease.dsn_ref` is set, the lease pool takes its name from that URL instead, so set the
same `application_name` there too (`pulsus-dash-0` gives `pulsus-dash-0-lease`); without it every
replica's lease pool is `pulsus-dash-lease`:

```sql
SELECT application_name, state, count(*) FROM pg_stat_activity
WHERE datname = 'pulsus_dash' GROUP BY 1, 2 ORDER BY 1, 2;
```

`migrate` always connects as `pulsus-dash`.

**In the integration tests** the heartbeat itests in `server/cmd/pulsus-dash` run up to four
in-process replicas each, in parallel with each other and the rest of the package, against
clusters at the default `max_connections` (#739). Their replicas run with `postgres.pool_max` 4
(a budget of 10 connections each) and carry `application_name` `hb<n>`, the serve child
processes of the leader takeover test too. A test reserves its peak
number of replicas before starting any; at most 7 run on one cluster at once (70 connections), and
the others wait in order. Each test samples `pg_stat_activity` every 250 ms and fails when a
replica exceeds its budget (`TestHeartbeatReplicaConnections` checks one leading replica that
delivers).

**Just-in-time compilation.** PostgreSQL's `jit` stays at the server's setting; only the claim of delivery
jobs turns it off, for its own transaction (#772). The other statements that run on every tick stay far
below the cost at which PostgreSQL compiles (`jit_above_cost`, 100 000): with 2 000 rules, 50 000
instances, 300 000 transitions and 200 000 jobs the highest estimate in the evaluator, the grouper, the
dispatcher and the watchdog was 16 900 with table statistics and 4 200 without (#780). The nearest is a
page of the alert feed's snapshot, read when a client connects: 83 000 at 100 000 live instances.

## Migrations

- **Files.** `server/migrations/NNNNN_name.sql` holds goose SQL migrations, embedded in the binary,
  with contiguous versions. Each file has a `-- +goose Up` section and no Down section (T11-012).
  Each file runs in one transaction and sets `lock_timeout` and `statement_timeout` locally.
- **Append-only, expand-only.** A merged migration is never edited, deleted or renamed. CI fails a
  pull request that does (`ci:migrations`, append-only step). Contract changes wait one release.
- **Lint.** squawk (`make migrations-lint`, configured by `server/.squawk.toml`) rejects locking
  DDL (T11-013). The fixture `server/testdata/squawk/create_index_not_concurrently.sql` must fail
  with `require-concurrent-index-creation`, which proves the rule is active.

### Migrate

`pulsus-dash migrate` connects as `pulsus_owner` and:

1. takes the session advisory lock `8103502347670585345` (`pg_try_advisory_lock` every second, for
   at most 5 minutes; `waiting for migration lock` is printed once);
2. reads the applied version without creating anything (0 when `goose_db_version` is absent);
3. refuses a database more than one version ahead of the binary (exit 1). A database exactly one
   ahead (N+1, a newer release already migrated) is left alone (T11-015, T19-007);
4. checks whether `install_state` has a row. If it does not, it validates the seed settings, and an
   invalid or missing `datasource.url` fails with exit 2 before anything is written, in dry runs
   too;
5. with `--dry-run`, prints the pending files and whether it would seed, then stops;
6. applies the pending migrations;
7. fails if a role other than `pulsus_owner` holds `CREATE` on `public` (`schema_create_grant`),
   then runs `pulsus_audit_partitions_maintain(3)` ([audit partitions](#audit-partitions)); both
   also run when nothing was pending;
8. if the database was unseeded, it writes the seed in one `Db.Tx` bound to a new organisation:
   the `orgs` row, the `tenant_bindings` row, the root folder and `install_state`;
9. releases the lock. A session lock is also released if the process dies.

The lock is taken before the version is read and held until the seed commits. Concurrent runs
therefore apply each migration once and seed once, and a run that waited never acts on a version
it read before another run advanced the schema.

A failure between step 6 and the seed's commit leaves the schema migrated and `install_state`
empty. Running `migrate` again seeds it, and `serve` refuses to start until then
(`database is not initialised; run pulsus-dash migrate`).

`serve` accepts a schema at the binary's latest version or one newer, and refuses older or newer
ones at start-up. `/readyz` reports the same window while running.

## Integration tests

The `itest` tests (build tag `itest`) run against real PostgreSQL 15 and 16. Set
`DASH_ITEST_PG_URLS` to one superuser URL per cluster and run `make itest`:

```bash
DASH_ITEST_PG_URLS='pg16=postgres://postgres@localhost:55432/postgres?sslmode=disable,pg15=postgres://postgres@localhost:55433/postgres?sslmode=disable' make itest
```

**Rootless containers: about 200 ms per message of some sizes (#780).** The published port of a rootless
Podman container goes through a user-mode proxy (`pasta`), which may hold back every message of some
sizes, for example 8 to 32 KB and some near 40 KB, for about 208 ms in each direction. Smaller and larger messages take under
1 ms, and so do those of any size inside the container. An incident grouper visit with 60 events sends
such a message: it took about 220 ms, although no statement took more than 4 ms in the server and none was
compiled just in time. The Explore read of alert marks for 2,000 matching rules sends four of them: 0.9 s
instead of 0.07 s, on whichever server has such a port (#827). The server's code is not the cause, but a deployment that reaches PostgreSQL
through such a port has the same delay ([deploying](../operations/deploy.md#postgresql-in-a-rootless-container)).
If itests are slow in steps of about 200 ms, compare a statement such as `SELECT repeat('x', 16000)`
through the port and inside the container. PostgreSQL on the host's network avoids the proxy; keep it on
the loopback address:

```bash
podman run -d --name itest-pg16 --network host -e POSTGRES_HOST_AUTH_METHOD=trust \
  docker.io/library/postgres:16.16-alpine3.24 -c listen_addresses=127.0.0.1 -c port=27953 \
  -c max_locks_per_transaction=512 -c max_connections=400 -c max_prepared_transactions=10
```

For each test, the harness (`internal/store/storetest`) runs `postgres-roles.sql` and creates a
database `itest_<random>` owned by `pulsus_owner`. It drops the database afterwards. The tests
cover:

- isolation for every tenant table (`annotations` and the three alert rule tables included), as `pulsus_app` and as
  `pulsus_owner`; a table without a test fixture fails the test; every audit partition carries RLS and refuses `SELECT` and `INSERT` by
  `pulsus_app` (`itest:rls-isolation`);
- append-only audit events, versions and boards for `pulsus_app`, the retention floor, and the
  hash chain across it (`itest:audit-append-only`);
- audit partition maintenance: leaves ahead, the 13-month drop, the horizon, collisions of every
  kind, a relation planted before `migrate`, direct `CREATE` grants, and the definer function's
  `search_path`;
- the absence of extensions (`itest:no-extensions`);
- board tags and search: the title and exact-tag search, the 1 000 cap, the cache kept fresh by
  every save, the organisation-bound repair, the constraint and the defaults, the list snapshot
  under a locked row, a head move between the repair and the list, a failing, timed-out or
  cancelled repair (`itest:board-find`, `itest:board-tags`, `itest:board-list-snapshot` in
  `server/internal/boards/list_itest_test.go`), the one-statement list
  (`server/internal/store/boards_itest_test.go`), and the previous binary beside this one
  (`itest:board-tags-old-binary`, `itest:board-spec-old-binary`,
  [above](#old-binaries-and-make-itest-old-binary));
- board spec v5: a widget board created, saved without its data panel and read back at schema 5
  (`itest:board-crud`, `TestBoardCRUDWidgets`), and a clock zone the head holds kept on saves while
  a newly introduced unknown one is refused (`itest:board-zones-grandfathered`,
  `TestBoardZonesGrandfathered`, in `server/internal/boards/boards_itest_test.go`);
- board spec v6: a board with board lists created and read back canonical at the current schema,
  then saved with one list's `limit` changed (`itest:board-crud`, `TestBoardCRUDBoardList`);
- annotations: the window overlap and newest-first order, the 500 cap and `truncated`, isolation
  between organisations, the `annotation.create` and `annotation.delete` audit events and their
  chain, and the CHECKs for a 32-day range and an unknown kind; the entity, kind, tag and
  organisation-wide filters, the data scopes (`P_eu`, `P_shop`, S1–S6, T1–T3) on list, create and
  delete, the SQL predicate against `ScopeCovers`, and keyset paging under inserts and deletes
  (`itest:annotations-entity`, `itest:annotations-scope`, `itest:annotations-scope-compile`,
  `itest:annotations-delete-scope`, `itest:annotations-keyset` in
  `server/internal/annotations/annotations_itest_test.go`); the one-statement list and the
  `annotations_entity_pair` check (`server/internal/store/annotations_itest_test.go`); the routes
  over HTTP (`TestAnnotationsHTTP`) and the previous binary beside this one
  (`itest:annotations-old-binary`) in `server/cmd/pulsus-dash/`;
- alert rules: create, save, unchanged save, stale and current `If-Match`, versions, delete; link
  rows written `unverified` with a board at version 42 left unchanged; a link to a missing board; the
  data scope refused with nothing written or notified; the `tenant` binding check; U+0000 and lone
  surrogates refused; isolation between organisations; the row facts (`shard`, owner, root folder,
  audit events); one `dash_alerting_rules` notification per write and none for a 409 or an
  unchanged save; the list filters, facets and the keyset under equal timestamps
  (`itest:rule-store`, `server/internal/alerting/rules/rules_itest_test.go`);
- the migrate cases, including concurrent runs and the N+1 window (`itest:migrations`);
- the coordination tables: the seeded leases and the grants (`TestJobLeasesSeeded`,
  `TestCoordinationGrants` in `server/internal/store/leases_itest_test.go`), and the lease itests
  of the [alerting leader page](alerting-leader.md#tests) (`itest:lease-fencing`,
  `itest:lease-renew-keeps-token`, `itest:lease-graceful-handover`);
- the start-up refusals of `serve`;
- `/readyz` with PulsusDB absent and with Postgres stopped (through a TCP proxy).

CI runs them in the `itest` job of `.github/workflows/server.yml` with both versions as service
containers. `make itest-local` starts both versions from `dev/compose.yaml` and runs `make itest`
against them, or `make itest-local ITEST_GOAL=itest-old-binary` for the old-binary test.

## Designs

T11-001, T11-002, T11-003, T11-006, T11-008, T11-010, T11-012, T11-013, T11-015, T11-016,
T11-017, T11-021, T11-023, T11-026, T11-011 and §4.6 (the coordination tables) in [T11](../../designs/technical/T11-postgres-schema.md);
§4.6 (the alert rule store, migration 8) and T11-024 in the same document; §4.6, §4.13.1, T11-008,
T11-009 and T11-010 for the evaluator's tables and partitions (migration 9); §4.7, T11-004 and
T11-017 for the secret store's tables (migration 10) and its maintenance functions (migration 42), with T18-019 in
[T18](../../designs/technical/T18-security.md);
T24-029, T24-030 to T24-032, T24-038 and §6 (the board tags cache and the annotation entity) in
[T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md); T19-006
(the `audit_partitions` check) in [T19](../../designs/technical/T19-deployment.md); T06-016 in
[T06](../../designs/technical/T06-bff-architecture.md);
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md),
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md),
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0006](../../designs/adr/0006-pulsusdb-and-postgres.md).
