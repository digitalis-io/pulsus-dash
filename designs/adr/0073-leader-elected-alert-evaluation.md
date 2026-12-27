# ADR-0073: One fenced alerting leader evaluates every rule; sharding is a later scale-out on the same lease

| | |
|---|---|
| **Status** | Accepted (owner, 2026-12-02). Amended by [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (delivery guarantee, claim length) and by [ADR-0076](0076-notification-episodes-and-lineages.md) (the notification decision's durable record, keys and takeover); §11 amended by [T16](../technical/T16-alert-evaluator.md) 1.15-rc (#580: the `refused` change reason; the status route's statistics are the requesting organisation's, T16-039); §8 clarified by [T16](../technical/T16-alert-evaluator.md) 1.51-rc (#593: the yield's parameters and its targeted handoff; §8's text unchanged); §2 liveness amended by [ADR-0084](0084-leader-liveness-is-scheduler-progress.md) (#737); Context and §12 figures updated by [T16](../technical/T16-alert-evaluator.md) 1.56-rc (#744: T16 §7's capacity is 2,000 rules and 50,000 instances, owner 2026-12-17); §2's renewal and guard corrected (#832: they judge the expiry by the current time once they hold the row; before, by the start of their transaction; and the guard sets the 2 s limits); #848: the guard sets them also when it refuses, and an acquire, a renewal, a release and a yield have the 2 s idle limit |
| **Amends** | [T16](../technical/T16-alert-evaluator.md) §4.2 (sharded leases from the first release become one leader lease; T16-006 revised), §4.8 (the dispatcher runs on the leader; `dispatch_leases` removed); [T06](../technical/T06-bff-architecture.md) §4.6 (the fencing token increments on acquisition only, not on renewal); [T11](../technical/T11-postgres-schema.md) §4.6 (coordination tables, T11-011 row lock, outbox idempotency keys) |
| **Applies** | [ADR-0008](0008-dash-alert-evaluator.md) (Dash evaluates first), [ADR-0012](0012-derived-state-in-postgres.md) (state in Postgres) |
| **Source** | Owner direction (2026-12-02): alerting moves to build; in a clustered deployment one leader is selected to do the evaluations and the alerts |
| **See** | [11](../product/11-enterprise.md) ENT-029; [07](../product/07-alerting.md) ALR-047, ALR-070; [T19](../technical/T19-deployment.md) §4.5, §4.6, T19-008 |

## Context

ENT-029 asks for a leader-elected alert evaluator: with three replicas and one killed during
evaluation, no evaluation is missed for more than one interval and no notification is duplicated.
T16 v1.4 designed for the largest tenants first: 256 virtual shards, rendezvous ownership over an
`evaluator_members` table, one lease per shard and a second set of dispatch leases. That is three
coordination tables, membership churn and rebalancing before the first rule fires.

T16 §7 budgets 2,000 rules and 50,000 instances at a 1-minute interval (owner, #744; 20k and 500k
before), at ≤ 2 vCPU per 5k rules with query time excluded: one 8 vCPU process carries it. Above it,
as in [T19](../technical/T19-deployment.md) §4.7's L profile (≤ 500k instances), §12's switch
criteria apply. Postgres is already required and already holds every alert state and history row
([ADR-0012](0012-derived-state-in-postgres.md)), so it can arbitrate leadership without a new
dependency. The server today runs only `--role all`
and has no lease code.

## Decision

### 1. One lease row, not an advisory lock

The alerting leader holds the row `job_leases('alerting/leader')`, the generic lease of
[T06](../technical/T06-bff-architecture.md) §4.6. Expiry is judged by the **Postgres clock only**.

| Criterion | Lease row with fencing token (chosen) | Session advisory lock + epoch |
|---|---|---|
| Fencing | The token is a column; every write checks it in the same transaction | Needs a separate epoch row anyway |
| Takeover after a crash or a partition | Bounded by the TTL (15 s) | Bounded by TCP keepalive on the Postgres side (often minutes); a frozen process keeps the lock while its socket lives |
| Poolers (transaction mode) and Postgres failover | Works for every fenced write (the guard is per transaction). The lease connections themselves (lease statements, `LISTEN`, the release connection) must be direct or session-mode: `LISTEN` and shutdown's termination by backend pid (§9) are session state. `alerting.lease.dsn_ref` may point them past a transaction pooler; each open checks that two transactions report the same `pg_backend_pid()`, and a replica that fails it is not a candidate (logged `alerting_lease_needs_session_connection`) but keeps serving | Breaks: the lock belongs to a server session that a pooler reuses and a failover drops silently |
| Visibility | One row: holder, token, `acquired_at`, `expires_at` | `pg_locks` only, no history |
| Cost | One `UPDATE` per 5 s | None while held |

### 2. Lease protocol

`job_leases(job_key text PRIMARY KEY, holder uuid NOT NULL, fencing bigint NOT NULL, acquired_at
timestamptz NOT NULL, renewed_at timestamptz NOT NULL, expires_at timestamptz NOT NULL)`. A
migration seeds `('alerting/leader', nil uuid, 0, '-infinity', '-infinity', '-infinity')`.

```sql
-- acquire (candidate; also a former holder whose lease expired): the token increments only here
UPDATE job_leases SET holder = $me, fencing = fencing + 1,
       acquired_at = now(), renewed_at = now(), expires_at = now() + $ttl
 WHERE job_key = $key AND expires_at <= now()
RETURNING fencing, expires_at, now();
-- the same statement also reports a live lease that is already $me's as acquired, unchanged
-- (same token, same expiry). It is adopted only as the unrecorded outcome of this process's own
-- acquire (an attempt failed since the last recorded outcome, the token is newer than any term
-- it ran, more than the deadline margin is left); otherwise it is released by holder

-- renew (holder): the token is unchanged, so writes in flight across a renewal stay valid. A lease that
-- ran out after BEGIN is not brought back: the clock is read after the lock, as in the guard
WITH l AS MATERIALIZED (
  SELECT job_key, expires_at FROM job_leases
   WHERE job_key = $key AND holder = $me AND fencing = $f
     FOR NO KEY UPDATE)
UPDATE job_leases j SET renewed_at = now(), expires_at = now() + $ttl
  FROM l WHERE j.job_key = l.job_key AND l.expires_at > clock_timestamp()
RETURNING j.expires_at, now();

-- release (SIGTERM): immediately acquirable; wakes the candidates. By holder, not token: holder ids
-- are unique per process, so it also releases a lease whose acquire committed but whose reply was lost
UPDATE job_leases SET expires_at = '-infinity' WHERE job_key = $key AND holder = $me AND expires_at > now();
NOTIFY dash_alerting_lease, 'alerting/leader';

-- guard: the first statement of every leader write transaction. The clock is read after the lock: a
-- process can be paused after BEGIN, and the lock can wait past the expiry or for a renewal. It sets
-- the transaction's 2 s limits whether it passes or not, so no stall falls between the lock and them: a
-- guard that refuses may hold the row too (the lease ran out after BEGIN, or a takeover came first)
WITH l AS MATERIALIZED (
  SELECT expires_at FROM job_leases
   WHERE job_key = $key AND holder = $me AND fencing = $f AND expires_at > now()
     FOR SHARE)
SELECT coalesce((SELECT l.expires_at > clock_timestamp() FROM l), false) AS held,
       set_config('statement_timeout', '2s', true), set_config('idle_in_transaction_session_timeout', '2s', true);
```

| Parameter | Value | Bound checked by `config check` |
|---|---|---|
| `alerting.lease.ttl` | 15 s | ≥ 3 × renew and ≥ renew + 5 s (so the local deadline leaves room for a retry); ttl + poll + 3 s ≤ 30 s (the minimum rule interval) |
| `alerting.lease.renew` | 5 s | 1 s to 10 s |
| `alerting.lease.dsn_ref` | the app connection | direct or session-mode only (§1) |
| `alerting.lease.poll` | 2 s, ±25 % jitter, plus an immediate try on `NOTIFY dash_alerting_lease` | 0.5 s to 10 s |
| Candidate attempt | Acquire runs in its own transaction with `statement_timeout = '500ms'`; a `NOTIFY` arriving during an attempt cancels it (before its `COMMIT`; once the statement has run, the `COMMIT` completes) and starts a new one at once; `LISTEN` becoming active, at start and after a reconnect, triggers one more attempt | so a notified standby acquires within 0.5 s |
| Expiry-timed try | A candidate whose attempt found the lease held with `expires_at − now()` shorter than its next poll also tries at `expires_at` + 0–100 ms, armed on the monotonic clock from a reading taken before `BEGIN` (`begin + (expires_at − now())`; `now()` is the transaction start, so this is never later than the true expiry). If a failed early try finds its new instant already past, it retries every 50 ms until the last reported expiry, taken from that reply's arrival (`reply + (expires_at − now())`), plus 200 ms has passed, at most 40 times, then returns to the poll schedule | crash takeover ≤ ttl + 0.1 s + one acquire round trip + scheduling delay |
| Leader write transaction | ≤ 2 s: `statement_timeout` and `idle_in_transaction_session_timeout` of 2 s, set by the guard, and a 2 s context deadline on the transaction | so a share lock never holds a renewal back for more than 2 s |
| Acquire, renew, release and yield transactions | `idle_in_transaction_session_timeout` of 2 s: set before the statement for acquire and renew, by the statement itself for release and yield | a process that stands still before its `COMMIT` or `ROLLBACK`, granted or refused, gives up the row within 2 s |
| Local deadline | monotonic time at which the last successful renewal was *sent* + ttl − 3 s | |

- **Fencing is by row lock, not by comparison alone.** The guard's `FOR SHARE` lock makes a
  takeover's `UPDATE` wait until every in-flight leader transaction has committed or rolled back,
  and then re-check `expires_at`. A deposed leader's write therefore either commits before the new
  token exists, and the new leader reads it when it loads state, or is rejected. A guard that
  is not `held` rolls the transaction back with `ErrFenced`, and the process steps down.
- **Renewal is liveness-gated.** The renewer renews only while the scheduler loop has reported
  progress in the last 10 s (it dispatched or idled through its tick queue, not "every query
  finished"). A wedged leader stops renewing and a standby takes over.
- **Local deadline.** At the local deadline without a successful renewal the leader stops starting
  ticks and dispatches, releases its lease by holder (a renewal whose reply was lost may have
  extended it), and becomes a candidate again only after one TTL. The monotonic clock makes a wall-clock jump on the
  leader irrelevant; the guard makes the deadline a liveness measure, not a safety one.

### 3. What the leader runs, and what it does not

| Work | Where | Fenced by |
|---|---|---|
| Rule ticks, instance upserts, transitions, `alert_events` outbox rows, `rule_eval_stats`, `last_eval_at` | Leader | Leader token (guard) |
| Dispatcher: consume `alert_events`, route, aggregation groups and their timers, `nflog`, `delivery_jobs` inserts | Leader | Leader token |
| Incident grouper, escalation timers, silence expiry nudges | Leader | Leader token |
| Evaluation watchdog (T16-011) | `job_leases('alerting/watchdog')`, never taken by the leader while another candidate is alive | Watchdog token |
| Delivery workers (HTTP, SMTP sends) | Every replica with the `notifier` role (`all` includes it) | Per-job claim token |
| Human actions: ack, unack, assign | Any API replica | Not fenced: they write only the ack columns of `alert_instances` and their own `alert_events` row; leader upserts never write those columns, so row locking serialises the two without lost updates |

Candidates are processes whose roles include `evaluator` (`all` includes it).

### 4. Outbox and idempotency: no duplicate and no lost notification across failover

| Step | Durable record | Idempotency key (`bytea`, SHA-256) | On a retry or a new leader |
|---|---|---|---|
| Transition | `alert_instances` + `alert_transitions` + `alert_events`, one fenced transaction (T16-007) | `t1 ‖ org ‖ rule ‖ labels_hash ‖ from ‖ to ‖ tick_ms` | `ON CONFLICT (org_id, idem_key) DO NOTHING`: an ambiguous commit retried, or the same tick re-run, adds nothing |
| Heartbeat, meta-alert | `alert_events` | `hb ‖ org ‖ tick_ms`; `meta ‖ org ‖ kind ‖ subject ‖ window_start_ms` | as above |
| Notification decision | `nflog` row (T16-013) + `delivery_jobs` rows + `alert_events.consumed_at`, one fenced transaction | `nflog` primary key | A new leader rebuilds aggregation groups from firing instances, `nflog` and the unconsumed outbox; a group whose sets match its last `nflog` row is not resent |
| Delivery | `delivery_jobs` claim, then `notification_deliveries` attempt row | `d1 ‖ nflog key ‖ integration index` | A claim that expires is re-claimed with `claim_token + 1` and sent with the **same** key |

- **Guarantee.** Each notification is enqueued exactly once and sent at least once. A duplicate at
  the receiver is possible only when an attempt's outcome is unknown (the worker died, or its claim
  expired, after the request left and before the attempt was recorded) **and** the endpoint ignores
  the key. The key is sent as the `Idempotency-Key` header (webhook), the dedup key (paging
  endpoints) and `Message-ID: <key>@<public host>` (email); chat webhooks without one take the
  residual risk, which T16 §4.9 documents per endpoint.
- **Nothing is lost:** a transition is notified only from its committed outbox row, and an outbox
  row is consumed only in the transaction that writes its `nflog` and jobs.
- **Delivery claims:** `claimed_by`, `claim_token`, `claim_expires_at = now() + timeout + 10 s`,
  taken with `FOR UPDATE SKIP LOCKED`. A worker checks its own local claim deadline before sending
  and finalises the job only `WHERE claim_token = $t`; the attempt row is always written.
- **Amended by [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md)** for two points: the
  guarantee is "sent at least once within its delivery lifetime (default 24 h); a notification
  that cannot be sent within it ends `expired`", and a claim lasts `3 · timeout + 10 s` (with a
  fenced send mark before each send). ADR-0074 governs both where it differs from this section.
- **Amended by [ADR-0076](0076-notification-episodes-and-lineages.md)** for the notification
  decision: the outbox is folded into durable episodes and consumed at ingest; each deadline is
  decided in one fenced transaction writing its `nflog` row (keyed `n1 ‖ org ‖ lineage ‖ seq` under
  a random-id lineage) and its jobs; a new leader resumes the durable groups instead of rebuilding
  them. ADR-0076 governs where it differs from this section.

### 5. Hot standby and takeover

| Phase | Standby holds | Bound |
|---|---|---|
| Waiting | The compiled rule set: parsed specs and planned query texts per rule version, refreshed on `NOTIFY dash_alerting_rules` and fully every 60 s; the Postgres clock offset | — |
| Acquired | Loads instance state per org in one streaming read per org; restores Pending timers from `active_at`; resumes the durable groups ([ADR-0076](0076-notification-episodes-and-lineages.md)) | ≤ 3 s for 50k instances (M) |
| First tick | Applies §6 to every rule, then schedules normally | Immediate |

Crash takeover ≤ ttl + poll + load ≈ 20 s; graceful handover ≤ 2 s. Both are inside the 30 s
minimum interval, so a failover makes a tick **late**, not **missed** (ENT-029).

### 6. Missed-interval catch-up

Ticks are scheduled at `⌊t/interval⌋·interval + offset(rule)` in Postgres time (§7). On every
scheduler pass, and first on acquisition, the due ticks of a rule are those in
`(last evaluated tick, now]`:

| Due ticks | Action | Recorded as |
|---|---|---|
| 1, started ≤ 10 s after its time | Evaluate at its scheduled time | on time |
| 1, started > 10 s after its time | Evaluate at its scheduled time (the instant query's `time`) | late |
| k > 1 | Evaluate only the newest, at its scheduled time; never backfill the older ones | newest late; k − 1 missed, with their timestamps, in `rule_eval_stats` (T16-011) |

No backfill, because a backfilled tick would write transitions in the past and page for states
that have already changed; the state machine re-derives the present from the newest tick and
`active_at`. A transition that would have begun and ended inside a gap is not notified; the missed
ticks and the watchdog (3 intervals) make the gap visible.

### 7. Clocks and skew

- **Lease expiry** uses the Postgres clock only. Replica clocks never decide who leads.
- **Tick times** use Postgres time on every replica: `pg_offset = pg_clock − (sent + received)/2`,
  where `pg_clock` is `clock_timestamp()` from a separate one-statement sample taken with every
  renewal and poll (three samples, the one with the lowest round trip kept; none kept above
  100 ms). The `now()` returned by acquire or renew is the transaction start and can precede a lock
  wait of up to 2 s, so it is never used for the offset; `t_pg = wall_now + pg_offset`. A new leader therefore
  computes the same tick grid and idempotency keys as the old one.
- `dash_alerting_clock_offset_seconds` is exported; |offset| > 1 s logs a warning, and the shipped
  alert pack alerts at > 2 s for 5 min. The offset is corrected, not refused.
- **Postgres clock jumps:** forward expires the lease early (one extra, safe failover); backward
  delays crash takeover by the jump. NTP on the Postgres hosts is a deployment requirement
  ([T19](../technical/T19-deployment.md) §4.3).

### 8. Failure modes

| Scenario | Behaviour |
|---|---|
| Leader paused (GC, VM freeze) beyond the TTL | A standby acquires token f + 1. When the old leader resumes, its next guard fails: rollback, step down. It wrote nothing and queued nothing |
| Leader paused beyond the TTL, no standby | Its next guard fails too, also when the pause began after `BEGIN` (#832): rollback, step down. It acquires token f + 1 at its next poll, or after one TTL when its local deadline ended the term, loads the committed state and does the work again |
| Leader cut off from Postgres | It cannot renew and stops at its local deadline. Its writes would fail anyway |
| Leader cut off from PulsusDB only, standby not | Rules go Error per policy. The leader **yields** (releases) when every query of its last 60 s failed on connection and a live candidate's `members.stats` reports PulsusDB reachable (every member probes each binding every 15 s); at most once per 5 min |
| Postgres failover (≈ 30 s, writes paused) | The leader misses renewals and steps down at its deadline. Uncommitted transitions are discarded and nothing is notified for them. After failover any candidate, possibly the same process, acquires f + 1, reloads and applies §6. Delivery claims expire and are retried with the same key |
| Asynchronous replica promoted (writes lost) | Transitions and `nflog` rows in the lost window may be re-derived and re-sent. The no-duplicate guarantee requires a synchronous standby, as T19 §4.6 deploys at M and L |
| PITR restore | The lease row is older; old processes fail the guard (holder and token both compared). A reused token number cannot validate another holder |
| Query source wedged (calls ignore cancellation) | Each call has a deadline (T16 §4.2) and a rule whose call has not returned is not dispatched. When more than 4 × workers calls past their deadline have not returned, the process abdicates: it releases the lease by holder, never becomes a candidate again (`members.stats.querySourceWedged`), keeps serving the API, and a standby leads (#569) |
| Split brain | Not possible for writes: Postgres serialises the lease row and the guard locks it. Two processes may both *believe* they lead until the old one's next guard or deadline; `sum(dash_alerting_leader) > 1` for > 20 s is alerted as a defect |

### 9. Graceful handover on SIGTERM

1. Stop starting ticks and dispatches. 2. Cancel the work in flight at once: its fenced
transactions roll back and the successor runs those ticks late. 3. Release the lease and `NOTIFY`.
Step 3 runs on a connection reserved for it, under one deadline of 1.2 s from SIGTERM. Lease
statements run on one connection whose `pg_backend_pid()` is recorded; if one is in flight, it is
terminated (`pg_terminate_backend`, allowed for the role's own backends) and confirmed gone in
`pg_stat_activity` (≤ 300 ms), so its transaction has committed or aborted and cannot commit later.
Then one release by holder, which also covers a lease that transaction committed, and a `NOTIFY`.
A standby woken by it leads within 2 s of SIGTERM. If termination is not confirmed in time, the
release still runs and is logged; a late commit then holds the lease only until it expires. A
stale pass can never write again: its writes are bound to its own term's token and cancellation.
4. Delivery workers finish sends in flight up to their timeout and record them; unfinished claims
expire and retry with the same key. All within the 30 s drain of T19-008.

### 10. Single replica

The same code with one candidate: the process acquires at start-up and is the leader. After a
graceful restart it re-acquires at once; after a crash the restarted process (a new holder id)
waits for the old lease to expire and then the expiry-timed try (§2): leader within ttl + 1 s
(16 s at the default TTL) of the restart. The status API reports `members: 1`.

### 11. Leader visibility

| Surface | Content |
|---|---|
| Metrics (admin port, T19-018) | `dash_alerting_leader` (0/1), `dash_alerting_lease_fencing`, `dash_alerting_leader_changes_total{reason=acquired\|lost\|released\|fenced\|yielded}`, `dash_alerting_lease_renew_seconds`, `dash_alerting_fenced_writes_rejected_total`, `dash_alerting_clock_offset_seconds`, `dash_alerting_ticks_total{outcome=on_time\|late\|missed}`, `dash_alerting_tick_lag_seconds`, `dash_alerting_rules_skipped{reason}` (every replica, #888), `dash_alerting_outbox_pending`, `dash_alerting_delivery_jobs_pending` |
| `GET /api/dash/v1/alerting/status` | Served by any replica from Postgres: mode, shard count, leader (instance, name, version, since, token, lease expiry), members, the leader's last stats, clock offset; T16 §5.1 |
| Logs | One line per leadership change with the token and the reason |
| Shipped alerts | No leader for > 30 s; more than one for > 20 s; clock offset > 2 s for 5 min; outbox oldest pending > 60 s |
| `/readyz` | Unchanged: a standby is ready (T19-006) |

**Amended (#580, [T16](../technical/T16-alert-evaluator.md) 1.15-rc).** `dash_alerting_leader_changes_total`
also counts `reason=refused` (a process that gave up candidacy, #569). The status route's
statistics are the requesting organisation's, read under row-level security, not the leader's
cross-organisation stats; tick lag p99 is the metric. T16-039 governs where it differs from the
table above.

### 12. Sharding later, on the same lease

`alerting.evaluator.shards = n`, default 1, n a power of two ≤ 256. With n > 1, rule evaluation
moves to leases `alerting/eval/<k>`, k < n, owned by rendezvous hashing over live candidates; a
rule's shard is `alert_rules.shard mod n` (the stored virtual shard, `xxh3(rule_id) mod 256`). The
acquire, renew, release and guard statements are the same, with one token per shard on its
instance, transition and outbox writes. The leader keeps the dispatcher, grouper and timers.
Changing n releases every shard and re-acquires it, a planned failover.

**Switch when any holds:** the leader's tick lag p99 exceeds 10 s (T16 §7) for 3 days at 8 vCPU;
a deployment exceeds T16 §7's capacity of 2,000 enabled rules or 50,000 instances (#744); a SaaS cell needs a
smaller blast radius than one process. `bench:leader-capacity` (T16 §10) holds the single leader
to T16 §7 before the evaluator ships; if it fails, sharding moves into M-UI4. Until then `evaluator_members`, `rule_shard_leases` and `dispatch_leases`
are not built.

## Consequences

- One coordination table (`job_leases`, plus `members`) instead of four; failover is one code path
  for crashes, upgrades, partitions and Postgres failover.
- One process carries all evaluation, so capacity is vertical until §12; the trigger is measured,
  and the switch keeps the protocol.
- Every leader write transaction pays one share-locked primary-key read.
- At-least-once delivery with idempotency keys is stated; exactly-once at a receiver depends on the
  receiver honouring the key.
- T06 §4.6's renewal statement changes: renewing no longer increments the token.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Session advisory lock + epoch row | §1: takeover bound by TCP keepalive, broken by poolers and failover, no fencing without the row anyway |
| Sharded leases from the first release (T16 v1.4) | Three more tables and rebalancing before need; kept as §12 on the same primitive |
| Kubernetes Lease API | Not available outside Kubernetes; needs RBAC; its fencing would still need Postgres |
| etcd, ZooKeeper or Raft in the binary | A new dependency or consensus layer beside an HA Postgres (T06 §12, T16 §12) |
| Re-evaluating every missed tick (backfill) | Pages for states that have already changed; §6 |
| Fencing by comparing the token without a row lock | A takeover could commit between the check and the write's commit, after the new leader loaded state |
