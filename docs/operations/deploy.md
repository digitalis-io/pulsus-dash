# Deploying Pulsus Dash

Pulsus Dash ships as one static Linux binary, `pulsus-dash`, with the web client and the chart
engine embedded. It needs a Postgres database for its configuration and derived state, and the URL
of a PulsusDB to query. This page covers the release artifacts, the database roles, configuration,
the first start, the proxy in front of it, health checks, upgrades and backups.

For the server's commands, configuration keys and routes in full, see [the server page](../server/README.md).
For the schema, row-level security and migrations, see [the database page](../server/database.md).

## Requirements

| | |
|---|---|
| Host | Linux on amd64 or arm64. The binary is static (built with `CGO_ENABLED=0`) and needs no libc |
| Postgres | PostgreSQL 15 or 16, no extension ([T11-001](../../designs/technical/T11-postgres-schema.md)). One database, `pulsus_dash` below, owned by the migration role. NTP on the Postgres hosts: the alerting lease expires on the Postgres clock ([alerting leader](#alerting-leader-and-poolers)) |
| PulsusDB | the base URL of a PulsusDB reachable from the server (`http` or `https`); optional credentials as `user:password` behind a secret reference |
| Browser | for the GPU chart engine, a secure context (HTTPS, or `localhost`); elsewhere the client falls back to Canvas 2D |

## Release artifacts

`make release` builds them into `build/release/` (a clean checkout, the engine built first with
`make engine-wasm`):

| File | Contents |
|---|---|
| `pulsus-dash-linux-amd64`, `pulsus-dash-linux-arm64` | the binary: static, the client built with `VITE_API_MODE=http`, the engine and the asset manifest signed with a key made for this build ([ADR-0016](../../designs/adr/0016-asset-integrity-verified-by-bff.md)); the version is `git describe --tags --always --dirty` without a leading `v` |
| `schema.sql`, `roles.sql` | the DDL ([below](#the-ddl-schemasql-and-rolessql)) |
| `pulsus-dash-<version>-linux-<arch>.tar.gz` | one directory `pulsus-dash-<version>-linux-<arch>/` holding `pulsus-dash`, `schema.sql`, `roles.sql`, `config.example.yaml`, `README.md`, `DEPLOY.md` (this page), `LICENSE` (AGPL-3.0) and `THIRD_PARTY_NOTICES.txt` (the Go modules' licences and the bundled data's notices, from `make go-licenses`) |
| `SHA256SUMS` | SHA-256 of every file above; check with `sha256sum -c SHA256SUMS` |

`pulsus-dash version` prints the version, the commit and the latest schema version the binary
carries, for example `pulsus-dash 1.0.0 (commit 3f2c…, go1.27.4, schema 6)`.

`make release RELEASE_ARCHES=amd64` builds one architecture. The tarballs are reproducible for a
given binary: members sorted, owned by root and dated at the commit.

### Container image

`make image` (after `make release`) builds `pulsus-dash:<version>` from
[`deploy/Containerfile`](../../deploy/Containerfile) with Podman (`PODMAN=docker` uses Docker):
`gcr.io/distroless/static-debian12:nonroot`, pinned by digest, which holds CA certificates and
tzdata and has no shell. The binary is `/usr/local/bin/pulsus-dash`, the DDL is in
`/usr/share/pulsus-dash/`, the user is `65532:65532`, the entry point is `pulsus-dash` and the
default command `serve`. `IMAGE_ARCH=arm64` packs the arm64 binary.

```bash
podman run --rm --env-file pulsus.env -p 8080:8080 pulsus-dash:1.0.0              # serve
podman run --rm --env-file pulsus.env pulsus-dash:1.0.0 migrate                   # migrate
podman run --rm -v ./pulsus.yaml:/etc/pulsus.yaml:ro pulsus-dash:1.0.0 serve --config /etc/pulsus.yaml
```

### PostgreSQL in a rootless container

If `serve` reaches PostgreSQL through the published port (`-p`) of a rootless Podman container, that port's
user-mode proxy may add about 200 ms to every message of some sizes, for example 8 to 32 KB and some near 40 KB (#780, #827).
Alerting then does less in each pass, and notifications can go out later. To check, time
`SELECT repeat('x', 16000)` through the port and inside the container: both should take about a
millisecond or less. To avoid the proxy, run PostgreSQL on the host's network (`--network host`) and have it listen on
the loopback address only (`listen_addresses=127.0.0.1`), with `serve` on the same host. Only the
connection to PostgreSQL was measured, not the app's own published port.

## Database roles

`roles.sql` (the same statements as `server/deploy/postgres-roles.sql`) creates three roles and the
database. A superuser runs it once per cluster. It sets no passwords: set them with
`ALTER ROLE … PASSWORD`, or use another authentication method in `pg_hba.conf`.

| Role | Attributes | Used by | Privileges |
|---|---|---|---|
| `pulsus_owner` | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` | `pulsus-dash migrate`, the [`users` and `sign-in` commands](sign-in.md#the-commands), [`service-accounts` and `tokens`](access-tokens.md#the-commands) | owns the database (so it may create objects in `public`) and every object; the audit partition function runs with its rights |
| `pulsus_app` | the same | `pulsus-dash serve` | `USAGE` on `public`; DML on the tenant tables, as narrow as each needs (for example `SELECT, INSERT` only on `board_versions` and `audit_events`); `SELECT` on `install_state` and `goose_db_version`; `USAGE` on `tenant_binding_scope_seq`; `EXECUTE` on the three audit partition functions. Nothing else |
| `pulsus_maint` | the same, but `BYPASSRLS` | the `pulsus-dash secrets` commands ([rotating the KEK](secrets-kek.md#rotating-the-kek)); future maintenance jobs | `USAGE` on `public`; `SELECT` on `install_state` and `goose_db_version`; `SELECT` on `data_keys` without the wrapped keys; `EXECUTE` on `secrets_data_keys` and `secrets_kek_census` |

The migrations make these grants; the full list is the Grants section at the end of `schema.sql`.
Nothing needs granting by hand. Two rules hold:

- `serve` refuses to start as a superuser or a role with `BYPASSRLS`, because either would defeat
  row-level security (`postgres role "…" bypasses row-level security; serve must connect as
  pulsus_app`).
- No role but `pulsus_owner` may hold `CREATE` on schema `public`. `migrate` fails while one does
  (`schema_create_grant: roles other than pulsus_owner hold CREATE on schema public: <roles>`); fix
  it with `REVOKE CREATE ON SCHEMA public FROM <role>`.

```sql
-- as a superuser
\i roles.sql
ALTER ROLE pulsus_owner PASSWORD '…';
ALTER ROLE pulsus_app PASSWORD '…';
```

## Configuration

Values apply in this order: the defaults, one YAML file (`--config FILE`), then environment
variables. `config.example.yaml` lists every key with its default; [the server
page](../server/README.md#configuration) gives each rule. Unknown keys and unknown `PULSUS_DASH_*`
variables are errors, so typos fail at start.

Each key has an environment variable: `PULSUS_DASH_` and the key path in upper case, `.` replaced
by `_`. The ones a deployment sets:

| Key | Variable | Needed by | Value |
|---|---|---|---|
| `postgres.owner_url_ref` | `PULSUS_DASH_POSTGRES_OWNER_URL_REF` | `migrate` | a secret reference to the owner's connection URL |
| `postgres.app_url_ref` | `PULSUS_DASH_POSTGRES_APP_URL_REF` | `serve` | a secret reference to the app role's connection URL |
| `postgres.maint_url_ref` | `PULSUS_DASH_POSTGRES_MAINT_URL_REF` | the `secrets` commands only, not `serve` | a secret reference to the maintenance role's connection URL ([KEK runbook](secrets-kek.md#rotating-the-kek)) |
| `datasource.url` | `PULSUS_DASH_DATASOURCE_URL` | the first `migrate` | the PulsusDB base URL, no credentials, query or fragment |
| `datasource.credentials_ref` | `PULSUS_DASH_DATASOURCE_CREDENTIALS_REF` | optional | a secret reference to `user:password` for PulsusDB |
| `server.listen` | `PULSUS_DASH_SERVER_LISTEN` | `serve` | `host:port`, default `0.0.0.0:8080` |
| `server.admin_listen` | `PULSUS_DASH_SERVER_ADMIN_LISTEN` | optional | the admin listener, `GET` and `HEAD /metrics` only: `host:port`, default `127.0.0.1:9090`; `""` disables it. Never expose it through the proxy or ingress ([scraping](alerting.md#scraping)) |
| `server.public_url` | `PULSUS_DASH_SERVER_PUBLIC_URL` | optional | the URL users open, for the [proxy self-check](#tls-and-the-reverse-proxy) and as the base of notification and push links; without a [path](#tls-and-the-reverse-proxy), a query or a fragment; at most 40 characters ([push links](alerting.md#serverpublic_url-and-push-links)) |
| `server.trusted_proxies` | `PULSUS_DASH_SERVER_TRUSTED_PROXIES` | signing in | the CIDRs of the proxies in front, or an empty list for none ([sign-in](sign-in.md#servertrusted_proxies)) |
| `bootstrap.sign_in` | `PULSUS_DASH_BOOTSTRAP_SIGN_IN` | the first `migrate`, optional | `true` by default: a new installation starts with [sign-in](sign-in.md) on. An installation that exists isn't changed by it, and an older release refuses it |
| `log.level`, `log.format` | `PULSUS_DASH_LOG_LEVEL`, `PULSUS_DASH_LOG_FORMAT` | optional | `info` and `json` by default |
| `selftelemetry.*` | `PULSUS_DASH_SELFTELEMETRY_…` | optional | the server's own profiles, off by default ([guide](self-profiles.md)) |
| `audit_copy.*` | `PULSUS_DASH_AUDIT_COPY_…` | optional | a copy of the audit log at a PulsusDB, off by default ([guide](audit-copy.md)) |
| `client.http2_in_flight` | `PULSUS_DASH_CLIENT_HTTP2_IN_FLIGHT` | optional | board queries a browser runs at once when it reaches the server over HTTP/2 or HTTP/3: 6 to 64, default `16`. Over HTTP/1.1 the browser keeps 6 |
| `pulsusdb.alerting_concurrency` | `PULSUS_DASH_PULSUSDB_ALERTING_CONCURRENCY` | optional | alert rule queries in flight per tenant binding, in a lane of their own beside the board queries' `pulsusdb.tenant_concurrency`: 1 to 1024, default `32` ([sizing](../server/alert-query-source.md#the-alerting-lane)) |
| `alerting.lease.dsn_ref` | `PULSUS_DASH_ALERTING_LEASE_DSN_REF` | behind a transaction-mode pooler | a secret reference to a direct or session-mode URL for the lease connections, as `pulsus_app` ([alerting leader](#alerting-leader-and-poolers)) |
| `kek.provider`, `kek.key_ref`, `kek.extra_key_refs` | `PULSUS_DASH_KEK_PROVIDER`, `PULSUS_DASH_KEK_KEY_REF`, `PULSUS_DASH_KEK_EXTRA_KEY_REFS` | contact point secrets | `file` and a reference to the key-encryption key; unset, the secret store is disabled ([KEK runbook](secrets-kek.md)) |
| `alerting.lease.ttl`, `.renew`, `.poll` | `PULSUS_DASH_ALERTING_LEASE_TTL`, … | optional | `15s`, `5s`, `2s` ([bounds](../server/alerting-leader.md#configuration)) |
| `client.http2_low_in_flight` | `PULSUS_DASH_CLIENT_HTTP2_LOW_IN_FLIGHT` | optional | of them, the non-interactive queries (refine, prefetch and background): at least 1 and less than `client.http2_in_flight`, default `10` |
| `alerting.heartbeat.receiver_url_ref`, `.receiver_token_ref` | `PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_URL_REF`, `PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_TOKEN_REF` | recommended | secret references to the [deployment heartbeat](#the-deployment-heartbeat)'s receiver URL and optional bearer token |

**Secrets are references, not values.** A `*_ref` key holds `env:NAME` (the value of variable
`NAME`) or `file:/absolute/path` (the file's contents, one trailing newline removed). A literal is
refused unless `allow_inline_secrets: true`, which is for development only. Name the variables
outside the `PULSUS_DASH_` prefix:

```bash
# pulsus.env
PG_OWNER_URL=postgres://pulsus_owner:…@<db-host>:5432/pulsus_dash?sslmode=verify-full
PG_APP_URL=postgres://pulsus_app:…@<db-host>:5432/pulsus_dash?sslmode=verify-full
PULSUS_DASH_POSTGRES_OWNER_URL_REF=env:PG_OWNER_URL
PULSUS_DASH_POSTGRES_APP_URL_REF=env:PG_APP_URL
PULSUS_DASH_DATASOURCE_URL=https://<pulsusdb-host>
```

(`<db-host>` and `<pulsusdb-host>` stand for your own hosts.) The Postgres URLs accept the
usual libpq parameters, such as `sslmode` and `sslrootcert`.

The `datasource.*` and `bootstrap.*` keys only seed the first organisation, when `migrate` meets an
empty database. After that the binding stored in Postgres is the one used, and the keys are
ignored.

Check a configuration without connecting to anything:

```bash
pulsus-dash config check --config pulsus.yaml --for migrate
pulsus-dash config check --config pulsus.yaml              # for serve
```

### The deployment heartbeat

Recommended for every installation: an external dead-man's-switch check that alarms when alerting
stops ([operating it](alerting.md#the-deployment-heartbeat)). Create a check with a 60 s period and
a 2 minute grace, put its URL (key `url`) and optional bearer token (key `token`) in a secret, and
mount it on **every evaluator replica** (with Helm: `heartbeat.receiverSecret` names that secret).
This release runs every replica with the role `all`, so every replica gets it:

```bash
PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_URL_REF=file:/var/run/secrets/heartbeat/url
PULSUS_DASH_ALERTING_HEARTBEAT_RECEIVER_TOKEN_REF=file:/var/run/secrets/heartbeat/token
```

It needs `alerting.delivery.enabled` (and so a KEK). `serve` resolves the references at start and
refuses to start when a file or variable is missing. Only the alerting leader provisions the
contact point from them; give every replica the same values.

## First start

1. As a superuser: `roles.sql`, then the passwords.
2. `pulsus-dash migrate` with the owner's URL. It applies every migration under an advisory lock,
   creates the audit partitions for this month and the next three, and seeds the first
   organisation with its PulsusDB binding:

   ```text
   applied 00001_tenancy.sql
   …
   applied 00006_scope_seq.sql
   schema at version 6
   seeded organisation "default" with tenant binding "default"
   ```

   `--dry-run` lists what it would do and changes nothing.
3. `pulsus-dash serve` with the app role's URL. It verifies the embedded client, checks Postgres,
   the role, the schema version and the seed, then logs `msg=listening addr=…`. Each failure has
   its own message and exit code ([commands](../server/README.md#commands)).

A process manager runs `serve`; it stops cleanly on SIGTERM within `server.shutdown_grace`
(default 15 s). A systemd unit, for example:

```ini
[Service]
ExecStart=/usr/local/bin/pulsus-dash serve --config /etc/pulsus-dash/pulsus.yaml
EnvironmentFile=/etc/pulsus-dash/pulsus.env
User=pulsus-dash
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
Restart=on-failure
```

## Alerting leader and poolers

Every replica is a candidate for the alerting leader lease, a row in Postgres
([alerting leader](../server/alerting-leader.md)); one leads, the others are hot standbys. Nothing
needs configuring for one replica or many. The leader evaluates every alert rule against PulsusDB
([alert evaluator](../server/alert-evaluator.md), [query source](../server/alert-query-source.md)):
it only reads, through the instant query routes, so PulsusDB needs no write access for alerting.
Every replica also runs delivery workers. Sizing, metrics and runbooks are in
[Operating alerting](alerting.md).

- **Postgres clock.** Lease expiry uses the Postgres clock only. Run NTP on the Postgres hosts: a
  clock jumping forward expires the lease early (one extra failover), one jumping back delays a
  crash takeover by the jump.
- **No transaction-mode pooler on the lease connections.** The lease loop, the `LISTEN`s (lease,
  rule saves, delivery jobs) and the shutdown's termination of its own backend are session state.
  If `postgres.app_url_ref` points at a transaction-mode pooler, set `alerting.lease.dsn_ref` to a
  URL that reaches Postgres directly or through a session-mode pooler, as `pulsus_app`. A replica whose lease connections fail the
  session check logs `alerting_lease_needs_session_connection` once and keeps serving HTTP, but is
  never the leader.
- **Rolling updates.** On SIGTERM the leader cancels its work, releases the lease and notifies the
  standbys; one of them leads within 2 s. After a crash, a standby takes over when the lease
  expires (about `alerting.lease.ttl`, 15 s by default); a single replica restarted after a crash
  leads again within `ttl` + 1 s.

## TLS and the reverse proxy

`serve` speaks plain HTTP. Terminate TLS in a reverse proxy or load balancer in front of it, and
keep the listener on a private interface (`server.listen: 127.0.0.1:8080` when the proxy is on the
same host).

- **Keep the document headers.** The client relies on `Content-Security-Policy`,
  `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`: the
  chart engine's workers need cross-origin isolation. A proxy must pass them through unchanged and
  must not add a second CSP. The server also sends `Strict-Transport-Security`.
- **Self-check.** Set `server.public_url` to the URL users open. Right after it starts listening,
  `serve` fetches that URL once and logs `msg=public_url_self_check result=ok`, or
  `result=headers_stripped header=<name>` when the proxy dropped or changed one of those headers
  ([self-check](../server/README.md#public-url-self-check)). It never blocks start-up.
- **Request IDs.** The server keeps an incoming `X-Request-Id` that matches `^[A-Za-z0-9-]{1,64}$`
  and logs it, so a proxy that sets one ties its logs to the server's.
- **Limits.** Request bodies over 2 MiB get 413. Query responses are streamed as they are
  produced, and a query may run for up to 120 s (`timeout_ms`, default 30 s): allow a read timeout
  of at least 120 s and do not buffer `/api/dash/v1/query/*` and `/api/dash/v1/traces/trace/*`: their answers
  come line by line (a trace says so with `X-Accel-Buffering: no`, which not every proxy heeds).
- **HTTP/1.1 to the server.** Some proxies speak HTTP/1.0 to what is behind them unless told otherwise (`proxy_http_version 1.1` is such a setting). In HTTP/1.0 an answer that was broken off looks like one that
  ended, so a download may look complete when it isn't. The [export of the audit log](../api/audit-log.md#all-of-it-as-a-file) says in its last line whether it is whole. Allow it an hour: no limit on the whole
  answer below that, and don't buffer `/api/dash/v1/audit/export`.
- **Compression.** The client's files are served pre-compressed (`br` and `gzip`) with strong
  ETags; the proxy need not compress them again.
- **Path.** Serve the app at the root of its host name. A path prefix is not supported, so `serve`,
  `migrate`, `config check` and the `secrets` commands refuse a `server.public_url` with a path, a query or a fragment
  (`https://example.test/dash`); a trailing `/` alone is fine.
- **`Host`.** The proxy must pass on the `Host` that the browser sent. Otherwise, where people open the app over plain
  `http`, the log warns with `origin_host_mismatch`, and once sign-in is on every board query and every write is refused
  ([what the proxy must do](sign-in.md#what-the-proxy-must-do)).
- **Addresses.** Tell the proxy to add the client's address to `X-Forwarded-For`, and set `server.trusted_proxies` to
  the proxy's exact addresses: nobody can sign in without it ([sign-in](sign-in.md#servertrusted_proxies)).
- While [sign-in](sign-in.md) is off, restrict who can reach the URL at the proxy or the network.

## Health endpoints

| Path | Answers | Use |
|---|---|---|
| `GET /healthz` | 200 `{"status":"ok"}` while the process serves | liveness |
| `GET /startupz` | 200 as soon as the listener is open | startup probe |
| `GET /readyz` | 200 `{"status":"ready","checks":{"postgres":"ok","schema":"ok","audit_partitions":"ok"}}`; 503 `not_ready` when Postgres does not answer within 1 s, the schema is outside the binary's window, or the audit partitions are in state `error` | readiness, load balancer health check |
| `GET /api/dash/v1/version` | 200 `{"version":…,"commit":…}` | which build is running |

`/readyz` never contacts PulsusDB, so it stays ready while PulsusDB is down; queries then fail with
their own errors. Alert when `checks.audit_partitions` is not `ok`
([audit partitions](../server/database.md#audit-partitions)).

## Upgrading

**Before you start,** run `pulsus-dash config check` with the new binary. A `server.public_url` with a path is
refused since #797, and `migrate` and `serve` then stop before they connect to anything: remove the path
([why](#tls-and-the-reverse-proxy)).

Each binary accepts a schema at its own latest version or one newer (the N+1 window, T11-015,
T19-007), and migrations only ever add (expand-only). So:

1. Run `pulsus-dash migrate` with the **new** binary and the owner's URL. Replicas still on the old
   binary keep serving: the schema is now one ahead of them, which they accept.
2. Roll the replicas to the new binary, one at a time, waiting for `/readyz` each time.

**Notification rate limits (#633).** Contact point rate limits, `alerting.delivery.host_limits`
and email digest mode take effect only after **every** replica runs a release that obeys them and
115 s have passed; until then the alerting status shows `rateLimits.state: pending_upgrade`. Every
replica must set the same `host_limits`. Starting an older binary while limits are configured is
unsupported: it deactivates them at once (notifications are then unlimited, and its digests wait
for a new leader and are delivered by new workers), and the fallback contact point is paged
`rate_limits_inactive`. The **rollback procedure**: remove every `rateLimit`, email `digest` and
`host_limits`; wait until the status shows `"openDigests": 0` and `"pendingDigestJobs": 0`; then
roll back ([details](alerting.md#upgrading-to-schema-22)).

**The live alert feed (#640).** Every replica serves the alert feed WebSocket at
`/api/dash/v1/alerting/feed`: the proxy must pass the HTTP/1.1 `Upgrade` on that path, keep the
browser's `Origin` and the original `Host`, and allow 60 s idle sockets; each replica opens one more
lease connection ([details](alerting.md#the-live-alert-feed), [schema 23](alerting.md#upgrading-to-schema-23)).

Migration 46 (#877) brings the folders of boards. It is metadata only and gives up after 5 s when a table is
locked: run `pulsus-dash migrate` again. While replicas of both releases run, the older one answers the folder
routes 404, creates boards at the top level and leaves a moved board in its folder
([details](../server/database.md#schema-migration-46)).

Migration 47 (#879) brings the areas Shared and Personal. It too is metadata only. On a busy database `migrate`
may end with a lock timeout (55P03, after 5 s) or a deadlock (40P01) on this one: nothing is changed then, so run
`migrate` again, at a quieter moment if it repeats. Every board stays shared. While replicas of both releases run, the older one shows the Personal area to everyone
as a folder. That is no loss yet: until people sign in everyone is the same user, and the new release shows it to
everyone too. Sign-in may start only when every replica runs this release or a later one ([details](../server/database.md#schema-migration-47)).

Migration 48 (#60) brings the tables of users and sessions. It is metadata only, and no setting is required: sign-in stays
off, and replicas of both releases serve side by side ([details](../server/database.md#schema-migration-48)). New in
this release, also while sign-in is off:

- Requests other than `GET`s from another site's page are refused with 403 `cross_origin`, those of a sibling host
  included.
- Look for `origin_host_mismatch` in the log after the first replica, or run `pulsus-dash sign-in status`. If it is
  there, the proxy doesn't pass on `Host`. Everything still works, but it wouldn't with sign-in: over plain `http` it
  concerns every browser, and without board queries no board shows data
  ([what the proxy must do](sign-in.md#what-the-proxy-must-do)).

Migration 49 (#888) adds one empty table for imported boards. Replicas of both releases serve side by side; import
dashboards once all of them run this release, since the older one refuses it.

Migration 50 (#60) prepares for sign-in: [row security by viewer](../server/database.md#schema-migration-50). It is metadata only and no row changes. On a busy
database it may end with a lock timeout, as migration 47: run it again. **Sign-in stays off, and people notice nothing.** Replicas of both releases serve side by side. Once all of them run
this release you can [turn sign-in on](sign-in.md#turning-it-on), whenever you like.

Migration 51 (#60) brings [access tokens](access-tokens.md): two empty tables, a column of the audit log and [what else](../server/database.md#schema-migration-51). No row changes. It needs a lock on
the users and the audit log for a moment. If another transaction keeps it waiting it lets everybody else pass every 1.2 seconds, and gives up after 15 tries: run it again then. **Nothing
changes until you make a token**, but for one thing:

- **A sign-in proxy that adds an opaque `Authorization: Bearer` of its own** goes on working where people open the site over `https` or on `localhost`. Over plain `http` on another
  address every page gets 401 `token.invalid`, and the log says `token_refused` with `bearer.unknown`: have that proxy drop the header on its way to the server. `Basic` and JWTs go on
  everywhere ([more](access-tokens.md#what-a-proxy-and-an-older-release-can-do)).

Replicas of both releases serve side by side. **No token can be made while one of the older release runs.** An older replica that comes back, or going back a release, ignores
tokens: programs that send `X-Pulsus-User` get 401 there, and with sign-in off those that don't are the local administrator.

Migration 60 brings one empty table for the [copy of the audit log](audit-copy.md), and lets the alerting watchdog warn of it. Nothing changes until you turn that on, which the older release refuses as a setting: do it once every replica runs this one.

Upgrade one release at a time. A binary refuses a schema more than one version ahead
(`database schema version N is newer than this binary supports`), and `migrate` refuses to touch
one (`refusing to migrate outside the N+1 window`). Concurrent `migrate` runs are safe: they wait
for the lock (at most 5 minutes) and apply each migration once.

### Migrations and releases

**Never skip a release that adds a migration.** Migration N may be applied in an environment only
after the release at schema N−1 is deployed there: that release is the one the old-binary gate
(`make itest-old-binary`) proves beside the new one on schema N, and only it is known to serve
schema N while the replicas roll. A release older than N−1 has never been run against schema N,
even when the N+1 window would let it start. Deploy each release that adds a migration in turn,
waiting for every replica to run it before the next `migrate`. The development environment is
redeployed after every merge, so its N−1 is always the previous main build.

For example, schema 37 (#703) gates owner-of-origin jobs with a trigger that a schema-36 worker
respects, but a schema-35 binary refuses a schema-37 database outright: the path is 35 → (36
everywhere) → 37. Owner jobs wait for a schema-37 worker at most until their `gate_expires_at`
(enqueue + the delivery lifetime, the roll included), then expire unsent
([operating alerting](alerting.md#upgrading-to-schema-37)).

Likewise, schema 27 (#579) adds the link rows' checked head: a schema-26 replica writes link rows
without it and recomputes nothing on a board save, and the link sweeper of the schema-27 replicas
fixes those rows ([rule link lifecycle](../server/rule-link-lifecycle.md#rolling-upgrade)). A
replica older than schema 26 is not covered by that test.

## Backups

Back up the `pulsus_dash` database with `pg_dump` (or your cluster's physical backups). The tables
force row-level security for their owner too, so `pg_dump` as `pulsus_owner` fails with
`query would be affected by row-level security policy`. Dump as a superuser, or as a backup role
with `BYPASSRLS` and the `pg_read_all_data` role:

```bash
pg_dump -U postgres -d pulsus_dash -Fc -f pulsus_dash.dump
```

To restore, recreate the roles (`roles.sql`) and an empty database owned by `pulsus_owner`, then
`pg_restore --no-owner --role=pulsus_owner -d pulsus_dash pulsus_dash.dump` as a superuser, and run
`pulsus-dash migrate`. The dump keeps the audit partitions and the migration record, so `migrate`
applies nothing and only tops up the partitions.

A dump holds contact point secrets only as ciphertext and wrapped keys: restoring it needs the
same key-encryption key. Back the KEK up separately from the database ([KEK runbook](secrets-kek.md#backing-up-the-kek)).

## The DDL: schema.sql and roles.sql

`pulsus-dash migrate` is the supported way to create and upgrade the schema. `deploy/schema.sql`
and `deploy/roles.sql` are committed for review, and for setups where a database administrator
applies DDL by hand.

`make schema-sql` generates them from the migrations: a throwaway PostgreSQL 16 container (tmpfs,
no volume, removed on exit) gets `roles.sql`, `migrate` applies every migration, and
`pg_dump --schema-only --no-owner --no-privileges` writes the objects, with row-level security
(`ENABLE`, `FORCE` and the `org_isolation` policies). `schema.sql` then lists the migrations'
grants and the migration record (the `goose_db_version` rows). It leaves out every partition
of a month or a day, whichever table it belongs to, so the files are the same on any date. The
maintenance functions create them: `pulsus_audit_partitions_maintain` the audit leaves
(`audit_events_r13_YYYY_MM`), `pulsus_alerting_partitions_maintain` the alerting leaves (such as
`alert_transitions_r13_YYYY_MM` and `rule_eval_stats_r30_YYYY_MM_DD`). It also leaves out every
row. `ci:schema-sql`
(`make schema-sql-check`) fails when the committed files differ from the generated ones; run
`make schema-sql` after adding a migration and commit the result.

To apply them by hand:

1. `roles.sql` as a superuser.
2. `schema.sql` as `pulsus_owner`, in `pulsus_dash`: `psql -v ON_ERROR_STOP=1 -U pulsus_owner -d
   pulsus_dash -f schema.sql`. `pulsus_owner` must own the objects, because the partition
   functions and `rules_for_eval` are `SECURITY DEFINER`.
3. `pulsus-dash migrate`. It finds the schema at the latest version and applies nothing, creates
   the audit and alerting leaves and seeds the first organisation.

## Designs

- [ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md): derived state in Postgres.
- [ADR-0015](../../designs/adr/0015-go-bff.md): the Go server.
- [ADR-0016](../../designs/adr/0016-asset-integrity-verified-by-bff.md): the signed, embedded client.
- [T11](../../designs/technical/T11-postgres-schema.md): roles, row-level security, migrations and
  the N+1 window (T11-001, T11-003, T11-012, T11-015, T11-021).
- [T19](../../designs/technical/T19-deployment.md): health endpoints, the public-URL self-check,
  secret references and the shutdown drain (T19-002, T19-006, T19-007, T19-008, T19-010).
- [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md): the alerting leader lease
  (§1 poolers, §7 clocks, §9 graceful handover).
