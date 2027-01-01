# Retention classes

An organisation chooses how long its alert history is kept: 3, 6, 13 (the default), 25 or 37
months. The choice is a **retention class** of its domain
([T11-009](../../designs/technical/T11-postgres-schema.md)). Rows are stamped with the class when they
are written, each class has its own partitions, and a class's expired partitions are dropped whole
([T11-008](../../designs/technical/T11-postgres-schema.md)). A change is visible at once: from its
commit no replica, the previous release included, reads a row older than the new retention
([T11-010](../../designs/technical/T11-postgres-schema.md)). The rows of the earlier class are then
moved or purged by the daily converge job.

Source: `server/migrations/00025_retention_classes.sql`, `server/queries/retention.sql`,
`server/internal/store/retention.go`, `server/internal/retention/` and
`server/internal/gateway/retention.go`.

## Domains and classes

| Domain | Tables | Grain | Classes now | Default |
|---|---|---|---|---|
| `alert_history` | `alert_transitions`, `notification_deliveries`, `notification_job_log`, `alert_notifications` | month | 3, 6, 13, 25, 37 | 13 |
| `eval_health` | `rule_eval_stats` | day | 30, 90 | 30 |
| `audit` ([below](#the-audit-log)) | `audit_events` | month | 13, 25, 37, 61, 84 | 13 |

The marks of silenced alerts and the ended silences (`silenced_alerts`, `silences`) aren't partitioned. The dispatcher's daily prune deletes those that ended before the floor of `alert_history`
([silences](silences.md#what-people-see)).

`eval_health` 90 days is offered from #667. It was staged in #641 (schema, partitions and converge
support, `PUT` refused with `422`) because the release before #641 counts only class 30 in its
alerting status; #641's status query counts every class, so with #641 as the previous release
both releases of a roll answer the same evaluation counts (`TestEvalHealth90OldBinary`). The
other domains of T11 Table 4.11a (`anomaly`, `pyramids`, `change_events`) come with their
tables. `core.RetentionDomains` lists the domains; `TestRetentionDomainsMatchSQL` checks that the
SQL side agrees with it.

## The policy row

`retention_policies` has one row per organisation and domain that ever changed; without a row the
domain has its default class.

| Column | Meaning |
|---|---|
| `rclass` | the class (months, or days for `eval_health`); a CHECK allows only the classes above |
| `changed_at`, `changed_by` | the last change and its actor |
| `floor_min` | set by a change to a **longer** class: the floor the shorter class had then. Rows older than it had expired and may already be dropped, so they stay hidden |
| `converged_at` | set once every converge unit of the domain was found clean under this `changed_at`; `NULL` while the earlier class's rows remain |
| `purged_rows`, `moved_rows` | the converge job's counts since the change |
| `back_until`, `back_floor` | for `audit` only: until when a shorter class can be taken back, and the floor from before it. They stay until that time is over, also after a longer class |

## The audit log

The domain `audit` differs from the others ([migration 59](database.md#schema-migration-59)), since an entry can't be moved or changed:

- **One set of partitions.** Every entry is stamped 13, whatever the class: that is a name now, and not a time. So there is nothing to converge, and a change is converged at once.
- **The floor** is that of the policy, bound by `pulsus_bind_org` for this release and the one before. The floor that they pass isn't used.
- **A month is dropped** by `pulsus_audit_partitions_maintain` once it is over for every organisation. One that keeps less than another has hidden entries on the disk until then.
- **A shorter class can be taken back for 7 days** (`core.AuditRetentionBack`). It hides at once what is older, but for that time the drop keeps it, and every longer class shows it again,
  whatever was chosen in between. Two shorter classes in a row are taken back together. After the 7 days a longer class holds from then on only (`floor_min`).
- **The database sees to that**, and not the statement: the trigger `pulsus_audit_class` works out `floor_min`, `back_until` and `back_floor` from the row as it was, whoever changes the class and whatever they write in those columns. So the
  application's role can't shorten the 7 days. It can still change a class without an entry in the log, as it can everything of an organisation. A row that the owner of the database or a superuser inserts stays as it is, so that a restore keeps it. `backUntil` in an answer is `pulsus_audit_back`: absent once all is back.
- **A jump of the clock drops nothing at first.** If the last run of the drop was more than 2 days ago by the database's clock, or is as far ahead, months that are over wait until the runs have gone on steadily for a day. `install_state` has the
  last run (`audit_run_at`), since when they are steady (`audit_run_since`) and how many months wait (`audit_held`). A jump of less than 2 days isn't noticed, and the 7 days end that much sooner.
- **A change and a drop exclude each other** by an advisory lock, so that what is taken back at the last moment isn't dropped.
- **The chain goes on.** Before a month goes, the last entry of each log in it is kept in `audit_chain_cuts`: its time and hash, which the oldest entry left follows on from. The application can only read that table.
- **If the function lacks a right**, that is one of the policies `retention_classes` on `retention_policies` and `audit_maintain` on `audit_events` and `audit_chain_cuts`, it fails with `audit_maintain_rights` and drops nothing. It makes no
  new months then either, and `/readyz` [says so](database.md#audit-partitions).
- **Who:** a person with `retention.write`, never an access token.

## Floors

The **floor** of a class is `greatest(now − class, floor_min)`, in UTC (`pulsus_retention_floor`).
Two floors apply to every read of a history table, and a row is visible only above both:

- **The session floor.** `Db.Tx` binds each transaction with
  `SELECT public.pulsus_bind_org(org, audit_floor)`. The function sets `pulsus.org_id`,
  `pulsus.floor.audit`, and for each domain `pulsus.rclass.<domain>` (the class every insert
  stamps) and `pulsus.floor.<domain>`, from the policy row or the default. All are
  transaction-local.
- **The policy floor.** The `org_isolation` policy of the five history parents also requires

  ```sql
  <time> OPERATOR(public.>=|) (SELECT pulsus_policy_floor('<domain>'))
  ```

  independently of the session floor. `pulsus_policy_floor` reads the organisation's committed
  policy row (the default class without one) and no session setting, so a session cannot lower
  it, whatever floor or class it sets. It runs once per statement (an InitPlan), against the
  statement's snapshot, so under `READ COMMITTED` a bound transaction's next statement after a
  change sees the new floor. `>=|` is `timestamptz >=` (`timestamptz_ge`, leakproof) with the
  estimator `neqsel`: the planner cannot know the InitPlan's value, and `neqsel` estimates that
  nearly every row passes, where `>=` would assume a third. Row estimates, index conditions and
  run-time partition pruning therefore come from the session floor, as they did before.

  **Trade-off.** For a session whose floor is below the policy's (the previous release's fixed
  13 months, or a value set by hand) the policy floor is enforced by a filter, not by pruning: the
  leaves between the two floors are scanned and return nothing. Correct, only slower. A
  transaction this release binds has the policy's floor as its session floor, so it prunes.

The previous release binds its own fixed session floors (13 months and 30 days). The policy floor
still applies to it, so after a change it sees no row older than the new retention, also when it
starts after the change. It never sees more than this release does.

| Moment | Floor of a new transaction |
|---|---|
| no policy row | now − the default class |
| a shorter class (13 → 6) | now − 6 months: older rows are hidden at once, then purged |
| a longer class (6 → 25) at time T | greatest(now − 25 months, T − 6 months): nothing that had expired reappears |

## Stamping

Every insert takes its class from the session: `InsertTransitions`, `InsertDelivery`,
`FreezeJobLog` and `FreezeMembers` stamp `pulsus_rclass('alert_history')`, and `UpsertEvalStat`
stamps `pulsus_rclass('eval_health')`. An unbound class is `NULL`, which the `NOT NULL` column
refuses (fail closed). The previous release stamps 13 and 30; the converge job moves those rows.

Reads never filter on the class. The job log and its members are joined on
`(org_id, at, job_id)`, the alerting status sums the stats of every class, and the job log trigger
updates a log row in whichever class it is. `FreezeJobLog` writes nothing for a job that already
has a log row in any class.

## Partitions

`pulsus_alerting_partitions_maintain()` (definer, owned by `pulsus_owner`, one advisory lock)
runs for each history table and each **class in use**: the domain's default, and every class in
`retention_policies`.

- **Class parent.** `<table>_r<class>`, `PARTITION BY RANGE` on the time column, is created when it
  is absent. It has forced RLS and `org_isolation` with both floors, and is revoked from `PUBLIC`
  and `pulsus_app`. `pulsus_alerting_class_state(table, class)` accepts a parent only if it is a
  partitioned direct child of the table, owned by `pulsus_owner`, `FOR VALUES IN ('<class>')`.
  Anything else with that name fails the call with `alerting_partition_collision` (SQLSTATE
  `PD001`).
- **Leaves.** The class's window is created and validated, from the class's retention back to the
  horizon: months −class … +3 (`<parent>_YYYY_MM`), or days −class … +7
  (`<parent>_YYYY_MM_DD`). The past leaves are where the converge job moves older rows.
- **Drops.** For every existing class parent (in use or not), each leaf whose whole range is older
  than that class's retention is a candidate. The maintenance locks the class parent (`ONLY`) and
  the leaf in `ACCESS EXCLUSIVE` mode, with a 5 s lock timeout. An insert locks the class parent
  before its leaf, so the order is the same and there is no deadlock. The lock waits out in-flight
  inserts and blocks new ones until the maintenance commits, so the probe that follows sees every
  row. The leaf is **held** (kept) while an organisation of another class has rows in it at or
  above its own floor, not yet moved; otherwise it is detached and dropped. A leaf that cannot be
  locked within 5 s is **busy** and is retried on the next run.

The function returns `created`, `dropped`, `held` and `busy`. The previous release reads
`created` and `dropped` only, so the same function serves both. A retention change runs it inside
its own transaction, so the new class's leaves exist before the change commits.

## Converge

`pulsus_retention_converge(unit, lim)` (definer) runs one batch for the bound organisation. It
locks the policy row first, so a change waits for an in-flight batch. It then sets
`pulsus.retention_converge` for its own policies (the bound organisation's rows of every class and
age) and works on the rows of other classes, oldest first, `FOR UPDATE SKIP LOCKED`:

1. It purges up to `lim` rows below the floor.
2. It moves up to the rest of `lim` **settled** rows to the current class, one statement per batch
   (`DELETE … RETURNING` into `INSERT`), so no reader sees a row twice or misses it.
3. It records the counts on the policy row, and the unit's progress in `retention_progress`:
   `clean` when nothing was done and nothing of another class remains, under the policy's
   `changed_at`.

| Unit | Rows | Settled | On a key conflict |
|---|---|---|---|
| `alert_transitions` | transitions | always | kept |
| `notification_deliveries` | attempt and decision rows | no job, or the job is done | kept |
| `notification_jobs` | the job log and its members, per job | the job is done | kept |
| `rule_eval_stats` | hourly stats | the hour is older than the previous hour | merged: counters and duration sum add, maximum kept, missed ranges appended |

The `notification_jobs` unit picks up to `lim` job keys from the log and purges or moves each log
row **with every member row of its key** in one statement, so every commit leaves a job's log row
and members in one class. The previous release joins them on the class, and it still lists every
notification with its log fields part-way through. Members without a log row in another class move
or purge alone afterwards. The function refuses a call without an organisation, an unknown unit,
or a `lim` outside 1–10000 with SQLSTATE `22023`. The application role still has no `DELETE` on
the history tables.

`retention.Service.Converge` runs in serve's daily cleanup (`pruneAll`, on every replica, after
the delivery jobs' and the dispatcher's prunes). It runs in rounds until a round does nothing or
30 minutes pass:

- `pulsus_retention_pending()` lists every (policy of a live organisation, unit) pair, least
  recently worked first.
- Each pair gets at most 20 batches (10,000 rows, or 1,000 jobs for `notification_jobs`), then goes
  to the back of the queue. No organisation or table starves another.
- A failed batch is logged (`retention_converge_failed`), recorded as a visit, and the pair moves
  on.
- After each visit, `MarkRetentionConverged` sets `converged_at` when every unit of the domain is
  clean under the current `changed_at`. Progress recorded under an older version never counts.
  The transaction that sets it audits `retention_policy.converge` once per change.

Already-converged policies are still visited, so the previous release's late class-13 writes are
moved by the next run. Their leaves are held until then.

## API

The routes are hand-written (strict body) and organisation-scoped. Each checks
`retention.write` (Admin, see [Authorization](authorization.md)).

**`GET /api/dash/v1/retention`** answers `{"domains": [RetentionPolicy, …]}` in the order of the
domains table above. `503` means the store is unavailable.

**`PUT /api/dash/v1/retention/{domain}`** takes `{"class": 6}` (at most 1 KiB, exactly that one
property) and answers `{"policy": RetentionPolicy, "changed": bool}`. The same class writes nothing
and answers `changed: false`.

For `audit`, a class shorter than the one now needs a `"confirm"` beside it. Without it nothing is written, and the answer is a 409 with `hint.confirm`, the text to send back, and what would go: `hint.floor`, the time before which entries are hidden, and `hint.entries`, how many, counted up to 1,000,000
(`hint.more` is `true` beyond that), and `hint.back_days`. The text names the class that it has now and the floor: with another class by then, or after a day, it is refused again. So it is if the class in the request would by then be a longer one: nobody was asked about that, and it would undo what somebody else has chosen. A longer class without `confirm` goes through.

| Status | When |
|---|---|
| 400 `retention.schema.invalid` | not exactly `{"class": <integer>}`, maybe with `confirm` |
| 400 `/confirm retention.confirm.invalid` | `confirm` isn't a text |
| 403 `token.not_allowed` | an access token changes `audit` |
| 409 `retention.audit.confirm` | a shorter class of `audit` without the `confirm` for it |
| 409 `retention.audit.changed` | a longer class of `audit` with a `confirm` for another class than it has now, which is in `hint.class` |
| 400 `/class retention.class.invalid` | a non-integer class, or a class the domain does not offer |
| 404 `retention.domain.unknown` | an unknown domain |
| 413 | a body over 1 KiB |
| 503 | the store is unavailable, or the partitions could not be locked within 5 s; retry |

`RetentionPolicy` has `domain`, `unit` (`month` or `day`), `class`, `default`, `classes` (the
classes offered now), `floor`, `changedAt` (absent while the domain has its default) and
`converging` (rows of an earlier class remain). `backUntil` is there for `audit` while a longer class would bring entries back.

## Audit

| Action | Actor | Resource | Diff |
|---|---|---|---|
| `retention_policy.update` | the request's actor | `retention_policy` / the domain | `{"from": 13, "to": 6}` |
| `retention_policy.converge` (not for `audit`) | `system` | `retention_policy` / the domain | `{"class": 6, "moved": M, "purged": P}` |

## Metrics and logs

| Metric | Meaning |
|---|---|
| `dash_retention_held_leaves` | expired leaves this replica's last maintenance kept for another class's organisation |
| `dash_retention_busy_leaves` | expired leaves it could not lock within 5 s (retried on the next run) |
| `dash_retention_audit_held_months` | months of the audit log that are over, and wait since the database's clock may have jumped |
| `dash_retention_pending_age_seconds` | time since the oldest unconverged change (0 when none), set by each converge run |

The warning `audit_drop_waits` (`months`) is logged while months of the audit log wait ([what to do](../operations/audit-log.md#what-stays-on-the-disk)). The error record `retention_drop_held` is logged when a maintenance holds leaves while a change
has been converging for more than 7 days. Its usual cause is a stuck delivery job or a failing
converge job. See the [operations page](../operations/alerting.md#retention). The converge run logs
`retention converged` with `orgs`, `pairs`, `converged`, `purged` and `moved`; a change logs
`retention_policy_changed`.

## Design rules

| Rule | How |
|---|---|
| [T11-008](../../designs/technical/T11-postgres-schema.md) | retention by dropping whole class leaves; the hold probe under the leaf's lock |
| [T11-009](../../designs/technical/T11-postgres-schema.md) | `retention_policies`, classes per domain, insert stamping from `pulsus_bind_org` |
| [T11-010](../../designs/technical/T11-postgres-schema.md) | the session floor and the policy floor in RLS; `floor_min`; the converge job |
| [T11-021](../../designs/technical/T11-postgres-schema.md) | a leaf window per class in use; class parent and leaf validation (`PD001`) |
| [T11-003](../../designs/technical/T11-postgres-schema.md) | both tables under the RLS template; the definers' policies bound to the organisation |
| [ALR-084](../../designs/product/07-alerting.md), [ENT-020](../../designs/product/11-enterprise.md) | per-organisation alert history retention |
| [ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md), [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) | derived state in Postgres; the alerting tables |

Gates: `itest:retention-drop` (`TestRetentionDropPerClass`, `TestRetentionDropTenancy`,
`TestRetentionDrop`), `itest:retention-converge` (the converge, hold, fairness and RLS-plan tests
in `server/internal/store` and `server/internal/retention`), `itest:retention-old-binary`
(`TestRetentionOldBinary`, `make itest-old-binary`), `itest:eval-health-90` (`TestEvalHealth90`:
`PUT` 90 answers 200 and new stats are class 90) and `itest:eval-health-90-old-binary`
(`TestEvalHealth90OldBinary`, `make itest-old-binary`: the previous release and this one under a
90-day policy answer equal status counts).
