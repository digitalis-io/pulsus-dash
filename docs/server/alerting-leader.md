# Alerting leader lease

Every `serve` process is a candidate for one Postgres lease, `job_leases('alerting/leader')`. The
holder is the alerting leader: it runs rule evaluation and the [dispatcher](alert-dispatcher.md)
(and later the timers), while the other processes stay hot standbys. Deliveries do not need the lease: the
[delivery worker](alert-delivery.md) runs on every process and claims jobs per organisation. The
leader's work pass is `leader.Sequence` of the [alert evaluator](alert-evaluator.md), which asks
PulsusDB through the [alert query source](alert-query-source.md) (#570), the
[incident grouper](incidents.md), the dispatcher (#601; not run with
`alerting.delivery.enabled: false`), the deployment heartbeat's provisioning and stage 1's sweep,
with the evaluator's `Step` after the grouper, the dispatcher and the heartbeat
([liveness](#liveness-the-evaluators-progress-737)). `Sequence` stops at a fenced or ended term;
when any step made no progress it returns `ErrNoProgress` joined with the other steps' errors,
after running the rest. The lease itests replace it with a probe that writes fenced rows. The [alerting overview](alerting.md) lists every alerting page, and
[Operating alerting](../operations/alerting.md) has the runbooks.

Design: [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §1 to §3, §5, §7,
§9 and §10; [ADR-0084](../../designs/adr/0084-leader-liveness-is-scheduler-progress.md) (liveness,
amending ADR-0073 §2); T16-006 in [T16](../../designs/technical/T16-alert-evaluator.md); T06-015 and §4.6 in
[T06](../../designs/technical/T06-bff-architecture.md); T11-011 and §4.6 in
[T11](../../designs/technical/T11-postgres-schema.md); T19-008 in
[T19](../../designs/technical/T19-deployment.md); ENT-029 (the lease and failover part) in
[11](../../designs/product/11-enterprise.md).

## The lease

The lease row holds a `holder` (a new UUID per process start, also its `members.instance`), a
`fencing` token, and `acquired_at`, `renewed_at` and `expires_at`. Expiry is judged by the Postgres
clock only, so replica clocks never decide who leads.

| Statement | Effect |
|---|---|
| acquire | `UPDATE … WHERE expires_at <= now()`: new holder, `fencing + 1`, `expires_at = now() + ttl`. The token increases only here |
| adopt (same statement) | a live lease that is already this holder's is reported as acquired, unchanged (same token and expiry). The lease adopts it only as the unrecorded outcome of its own acquire: an attempt failed since the last recorded outcome (for example the reply to its `COMMIT` was lost), the token is newer than any term this process has run, and more than 3 s are left. Otherwise it releases that lease. Holder ids are unique per process, so no other holder adopts it |
| renew | locks the row (`WHERE holder = me AND fencing = f FOR NO KEY UPDATE`), then, if `expires_at > clock_timestamp()`: `expires_at = now() + ttl`, token unchanged, so writes in flight across a renewal stay valid. A lease that ran out since `BEGIN`, or while the renewal waited for the row, is not brought back |
| release | `expires_at = '-infinity'` for this holder, then `NOTIFY dash_alerting_lease`. It sets the 2 s limits of the guard, as a yield does, also when it released nothing (#848) |
| guard | `SELECT expires_at … WHERE holder = me AND fencing = f AND expires_at > now() FOR SHARE`, then `expires_at > clock_timestamp()` once it holds the row; the first statement of every leader write. A transaction that begins after the committed expiry is refused at once, also while a renewal is under way |

Each acquire and renew runs in its own transaction on one dedicated connection:
`BEGIN`; the limits (`statement_timeout` of 500 ms for acquire and 2 s for renew,
`idle_in_transaction_session_timeout` of 2 s); the statement; `COMMIT`. A process that stands still
before the `COMMIT` gives up the lease's row within 2 s, whether the lease was granted or refused (#848):
Postgres ends the connection, the call fails, and the next one opens a new connection. A renewal that
failed so is tried again until the local deadline.

### Fenced writes

Leader writes go through `store.Db.FencedTx`. The guard runs first and takes a share lock on the
lease row, so a takeover `UPDATE` waits until every leader transaction in flight has committed or
rolled back, then re-checks the expiry (T11-011). A guard that refuses rolls back with
`core.ErrFenced` and the term steps down with reason `fenced`. A fenced transaction is bounded to
2 s: a 2 s context deadline, plus `statement_timeout` and `idle_in_transaction_session_timeout` of
2 s, so a share lock never holds a renewal back for long, even when the Go side stalls. The guard sets
both limits itself, also when it refuses (#848): it may have locked the row then too, and a standby
couldn't take the lease while the process stood still before its rollback. Its
rollback, after a failure or a cancellation, runs under its own 2 s deadline (#737), so a stalled
cleanup never holds the caller longer.

The guard judges the expiry by the time at which it holds the row, not by `now()`, the start of the
transaction (#832). So a leader whose process stood still between `BEGIN` and the guard until its
lease had run out writes nothing, even when nobody has taken over; nor does one whose guard waited
past the expiry. A guard that waits for a renewal sees the new expiry. Both times are the database's,
so a replica's clock plays no part.

Nothing repeats a refused write by itself. The term ends (`fenced`) and the work of its pass stays
undone in Postgres. Whoever leads next loads the committed state and does it again: due ticks are
evaluated, unread events are routed. The dispatcher's aim at a policy version is only in memory, so
it is chosen anew. Without a standby the same process leads again at its next poll (2 s ± 25 %), or
after one TTL (15 s) when it found its local deadline past before the refusal: then it holds off, so
that a standby could take over.

The leader's work gets a `Writer` per term. It is bound to that term's fence and context, never to
the current one: a pass that outlives its term gets `ErrNotLeader` and makes no database call, and
it can never write with a newer term's token.

A pass may return `leader.ErrNoProgress` (the evaluator's state is still loading). That is not an
error and is not logged, but the term loop does not report progress for that pass, so the liveness
gate below ends a term whose work never makes progress. The other errors joined with it, and any
other error, are logged as `alerting_pass_failed`; `ErrFenced` and `ErrNotLeader` end the term.

### Liveness: the evaluator's progress (#737)

The lease renews only while the scheduler reported progress in the last 10 s. In `serve`, with the
evaluator wired (`leader.Deps.SchedulerProgress` true), only the evaluator reports it, through
`Writer.MarkProgress` ([ADR-0084](../../designs/adr/0084-leader-liveness-is-scheduler-progress.md)):

| Marks progress | Does not |
|---|---|
| A fenced commit of a chunk that moved at least one ordinary rule's mark (one mark per chunk) | A heartbeat tick's commit |
| A **confirmed idle** at the end of `Work` or `Step`: the term is loaded; no commit failed and no queued tick was superseded in it; every ordinary due tick is queued or held by this term's guard, none an interval old or older; no ordinary rule's last commit failed | The grouper, the dispatcher, the heartbeat provisioning or the sweep returning; a superseded or cancelled job; a failed commit; a failed pause read |

A dirty, reloading or before-`retryAt` rule, and a due tick left undispatched over the
[queue bound](alert-evaluator.md#the-queue-737), fail the idle. Due ticks in flight count as idle,
so slow healthy queries keep the lease; a call that never returns lets its rule fall an interval
behind, which then fails the idle (the wedge rule and the watchdog own that call). With no mark
for 10 s the renewal is withheld (`alerting_renew_withheld`) and the term ends at its local
deadline, at most 10 s + `ttl` − 3 s (22 s by default) after the last mark, released with
`why=liveness`.

The pass is `Work, grouper, Step, dispatcher, Step, heartbeat, Step, sweep` (absent steps
skipped): the evaluator commits, dispatches and marks while the other steps run, so marks stay
about 8 s apart at worst (the grouper's 300 ms budget plus one visit waited for at most 2.1 s, the
dispatcher's 1.5 s plus one 2 s transaction, the heartbeat's 2 s transaction, the sweep's 2.5 s).
A step added between two evaluator calls must keep that gap under 10 s.

Without an evaluator (`SchedulerProgress` false: `runEnv.LeaderWork` in tests, and the lease
harnesses) the term loop marks progress after every pass that does not report `ErrNoProgress`.

## States

| State | Event | Action |
|---|---|---|
| Start | the lease connection is open | Attempt at once; when `LISTEN` becomes active, attempt once more, so a `NOTIFY` sent before it was active is not missed |
| Candidate | poll timer (`poll` ±25 %), a `NOTIFY`, or the expiry timer | Try to acquire (500 ms). A `NOTIFY` that arrives during an attempt cancels it and starts a new one at once; once the acquire statement has run, its `COMMIT` is not cancelled (the attempt completes, then the next one starts). Acquired: a new term, deadline = attempt start + `ttl` − 3 s |
| Candidate | attempt found the lease held, with `expires_at − now()` shorter than the next poll | Arm the expiry timer at the attempt start + `(expires_at − now())` + 0 to 100 ms. If an early try finds that instant already past, retry every 50 ms until the reported expiry + 200 ms (at most 40 times per burst), then poll; a later expiry can start a new burst |
| Leader | renew timer (`renew`) | No progress from the scheduler ([the evaluator's marks](#liveness-the-evaluators-progress-737)) for more than 10 s: skip, log `alerting_renew_withheld` once per term. Else renew: success moves the deadline to renew start + `ttl` − 3 s; no row steps down `lost`; an error retries in 1 s |
| Leader | the local deadline passes | step down `lost`; release the lease by holder (best effort, 1 s; a renewal whose reply was lost may have extended it) and make no attempt for one TTL, not even on a `NOTIFY`, so a standby takes over |
| Leader | a write failed its guard | step down `fenced` |
| Leader | `Lease.Yield` accepted (the [PulsusDB-partition yield](#pulsusdb-partition-yield)) | step down `yielded`; hand the lease to the successor with its `NOTIFY` (`YieldLease`, best effort, 1 s; a fenced commit in flight finishes first, its guard holds the row `FOR SHARE`). A failed statement is not followed by a release by holder: the lease expires within one TTL. Make no attempt for 2·TTL, not even on a `NOTIFY` |
| Candidate | an attempt during a handoff, by anyone but the successor | not acquired (the `job_leases_handoff_bar` trigger skipped the update); the attempt reports `handoff_until` as the expiry, so the expiry-timed try runs when the handoff lapses |
| Any | SIGTERM (release) or process exit | no further lease statement |
| Any | `Lease.Refuse` (the evaluator's query source is wedged) | end the term with reason `refused`, release by holder through the release path (same budget, termination of a lease statement in flight first), then no attempt for the process lifetime, not even on a `NOTIFY`; a later release is a no-op |

Timers run on the monotonic clock. The deadline is anchored to the monotonic reading taken just
before `BEGIN`, and `now()` is the transaction start, so the local deadline and the expiry timer
are never later than the Postgres expiry, however long the statement or its reply took.

### Takeover bounds

| Case | Bound |
|---|---|
| Crash of the leader (standby running) | the expiry-timed try commits ≤ `ttl` + 0.1 s + one acquire round trip + scheduling delay after the last renewal's transaction start |
| SIGTERM to the leader | a standby leads within 2 s |
| Single replica, crash and restart | the restarted process (a new holder) leads within `ttl` + 1 s (16 s by default) |
| Leader paused (GC, VM freeze) beyond `ttl` | a standby takes `fencing + 1`; the resumed leader's next guard fails, it writes nothing more and steps down |
| Leader paused beyond `ttl`, no standby | the resumed leader's next guard or renewal fails, it steps down and acquires `fencing + 1` at its next poll, or after one `ttl` when its local deadline ended the term first |
| Leader alone lost PulsusDB, a standby reaches it | the leader yields within about 60 to 70 s of losing PulsusDB (the 60 s window, then the next probe and watcher check); the standby leads within its 500 ms attempt of the `NOTIFY` |

## Shutdown

`Candidate.Shutdown` runs beside the HTTP drain when serve receives SIGINT or SIGTERM (T19-008,
ADR-0073 §9):

1. Cancel the work pass in flight: its fenced transaction rolls back.
2. Wait up to 300 ms for the pass to return (a pass that ignores cancellation is logged as
   `alerting_pass_ignored_cancel` and left behind; its `Writer` cannot write again).
3. Release, under one deadline of 1.2 s from SIGTERM, on a connection reserved for it: stop the
   lease loop and the clock sampler; if a lease transaction is in flight, terminate its backend
   (`pg_terminate_backend`) and wait until it is gone from `pg_stat_activity` (≤ 300 ms), so it
   cannot commit later.
4. Release by holder (this also covers a lease the terminated transaction committed) and `NOTIFY`.
   The release sets `expires_at = '-infinity'` and stamps `vacant_since = now()` (#577): the
   [pipeline watchdog](alert-watchdog.md#detection) measures the leader gap from it. An expiry, a
   lease never held and an older release's release (no stamp) are stamped by the watchdog's first
   pass that sees them.
5. A standby woken by the `NOTIFY` acquires within its 500 ms attempt.
6. Stop the heartbeat and delete this process's `members` row (2 s).

If the termination is not confirmed in 300 ms, the release still runs and
`alerting_release_unconfirmed` is logged. Should the in-flight acquire then commit, the lease
expires within `ttl` and a standby takes over by expiry: safety holds, only the 2 s bound is lost.
`pulsus_app` may terminate its own backends because both connections use the same role.

## Clock offset

Rule ticks are scheduled in Postgres time ([ticks](alert-evaluator.md#ticks)). A sampler takes three `SELECT clock_timestamp()`
samples after every lease statement and every `poll`, each on its own pool connection, and keeps
the one with the lowest round trip if it is at most 100 ms: offset = Postgres time − the midpoint
of the local send and receive times. The `now()` of a lease statement is never used: it is the
transaction start and can precede a lock wait of up to 2 s. The lease loop never waits for the
sampler. `|offset| > 1 s` logs `alerting_clock_offset` at most once a minute, and every sample
round sets `dash_alerting_clock_offset_seconds`.

## Metrics

The lease registers the six lease metrics of ADR-0073 §11 on the process registry, served by the
[admin listener](alerting-status.md#the-admin-listener): `dash_alerting_leader` and
`dash_alerting_lease_fencing` follow the term; `dash_alerting_leader_changes_total{reason}` counts
each `alerting_leadership` line (an adoption counts as `acquired`); `dash_alerting_lease_renew_seconds`
times every renewal; `dash_alerting_fenced_writes_rejected_total` counts the writes a
`leader.Writer` saw fenced (`Lease.RejectedWrite`); `dash_alerting_clock_offset_seconds` is the
sampler's offset. [Meanings and alerts](alerting-status.md#lease-and-tick-metrics).

## Members

Each process upserts its `members` row every 5 s (`instance`, host name, roles, version,
`started_at`, `heartbeat = now()`, `stats`) and deletes rows silent for an hour. A row whose
heartbeat is younger than 15 s is a live member, as the
[status route](alerting-status.md#the-status-route) lists them; after each heartbeat the process
runs the [synchronous-standby check](alerting-status.md#the-synchronous-standby-warning) until it
has warned. The row is removed
on shutdown. `stats` is built on every beat (NULL when empty):

```json
{"querySourceWedged": true, "pulsusdb": {"okAtMs": 1767229200000, "failingSinceMs": 1767229140000}, "hostMismatchAtMs": 1767229190000,
 "forwardedMissingAtMs": 1767229190000, "forwardedUnlistedAtMs": 1767229190000, "kekPrimary": "file#0123456789abcdef", "kekExtra": [],
 "publicURL": "secure"}
```

- `querySourceWedged`: set once the process abdicates. `Candidate.Abdicate(ctx, reason)` (called by
  the evaluator when its query source is wedged) refuses the lease and beats at once. The process
  keeps serving the API; a restart clears it.
- `hostMismatchAtMs`, `forwardedMissingAtMs`, `forwardedUnlistedAtMs` (#60): when a request last came to this process whose `Origin` wasn't
  its `Host`, that came from a listed proxy without `X-Forwarded-For`, or had it from an address that isn't listed. `kekPrimary` and `kekExtra`: the
  ids of its key-encryption keys, which say nothing of the keys. `publicURL`: `http` when `server.public_url` is one over which browsers keep no session, `secure` for any other, absent without one. `sign-in status` and `sign-in on`
  read them ([sign-in](../operations/sign-in.md#turning-it-on)). Leadership doesn't depend on them.
- `pulsusdb`: the [prober's](alert-query-source.md#the-prober) object while candidacy lasts (never
  after an abdication or a session refusal: such a process cannot lead, so no leader may yield to
  it). `okAtMs` is the latest probe answer and `failingSinceMs` the start of the health window's
  no-response streak, both Unix ms in Postgres time; each is absent while unset.

The interval is `Deps.HeartbeatEvery` (5 s in serve).

## PulsusDB-partition yield

A leader that alone has lost PulsusDB hands the lease to a standby that still reaches it (#593,
ADR-0073 §8, [T16 §4.2](../../designs/technical/T16-alert-evaluator.md#42-scheduling-leader-and-ha)).
Its own rule ticks fail meanwhile (`error`), and so would every tick until PulsusDB comes back; a
standby with an answer evaluates them `ok`.

While it leads, each term runs a watcher every 5 s (`Deps.Yield`, `YieldParams`). In order:

| Step | Skipped (logged once per reason per streak) |
|---|---|
| The [health window](alert-query-source.md#health-window) is partitioned: no PulsusDB headers for 60 s with at least one call in it | not partitioned: nothing read; the skip streak resets |
| This process has not yielded in the last 5 min (process lifetime) | `min_gap` |
| `ReachablePeers` (2 s): other members with a heartbeat ≤ 15 s old, not `querySourceWedged`, and a numeric `pulsusdb.okAtMs` ≤ 30 s old by the Postgres clock, the freshest answer first (then the lowest instance) | an error: `peers_unreadable`; none: `no_peer` |
| `Lease.Yield(fence, successor, still)` with the first peer as the successor: under the lease's mutex the term is current, the lease neither released nor refused, the successor is neither the nil id nor this process, and `still` (the health generation unchanged, so no headers arrived since step 1) | `recovered` |

An accepted yield logs `alerting_yield` and the lease loop ends the term (`yielded`) and runs
`YieldLease`: in one transaction it vacates the row (stamping `vacant_since`), sets
`job_leases.successor` and `handoff_until` = now + TTL, and sends the `NOTIFY`. Until
`handoff_until` only the successor can acquire. The `BEFORE UPDATE` trigger
`job_leases_handoff_bar` (migration 38) skips any update that would change the holder or the token
to anyone else, so the bar holds for every binary, including a previous release's during a roll
(its acquire updates no row and reads as not acquired, without an error). Renewals, releases and
the watchdog's vacancy stamp are not affected. A barred candidate is told `handoff_until` as the
lease's expiry, so its expiry-timed try runs as the handoff lapses: a successor that dies or
stalls before acquiring costs one TTL, and then every candidate competes as usual. The
successor's acquisition clears both columns. The yielder holds off 2·TTL, so it never races that
reopening. The lock order is the
lease's mutex, then the health window's; the window takes no other lock. A single replica, or one
whose standbys' own answers are stale, ends at `no_peer` and keeps its term. Headers received at
any point before the acceptance (even of a call later cancelled, or whose body then fails) move the
generation, so the yield is refused.

`ReachablePeers` reads only `members`, which holds no organisation's data. A member of an older
release writes no `okAtMs` and never qualifies.

## Lease connections

The release connection is reserved in the background (retries back off from 1 s to 30 s), so a
slow or failing reserve never delays an acquisition or a `NOTIFY`; until it exists, the shutdown
release uses a pool connection. A session-check failure on any lease connection, including one
that comes after an acquisition, ends candidacy and any term at once.

The lease loop's connection, the `LISTEN` connection and the reserved release connection come
from a small separate pool on `alerting.lease.dsn_ref` (default: `postgres.app_url_ref`). They
must reach Postgres directly or through a session-mode pooler: `LISTEN` and the termination by
backend pid are session state. When the `LISTEN` connection becomes active, and again after each
reconnect, the candidate makes an attempt at once: a `NOTIFY` sent while it was not listening is
not lost. Every open runs two separate transactions
`SELECT pg_backend_pid(), current_user`: they must report the same backend and the main pool's
role. Otherwise the process is not a candidate for its lifetime and logs
`alerting_lease_needs_session_connection` once; HTTP serving is unaffected. Two equal pids are a
check, not a proof, so the requirement is also documented in the
[deployment guide](../operations/deploy.md). Fenced writes, the heartbeat and the clock samples use
the main pool and work through any pooler.

## Configuration

| Key | Default | Rule (checked in this order) |
|---|---|---|
| `alerting.lease.renew` | `5s` | `must be between 1s and 10s` |
| `alerting.lease.poll` | `2s` | `must be between 500ms and 10s` |
| `alerting.lease.dsn_ref` | `""` (= `postgres.app_url_ref`) | a secret reference (`env:NAME`, `file:/path`), checked like `postgres.app_url_ref`; direct or session-mode, as `pulsus_app` |
| `alerting.lease.ttl` | `15s` | `must be at least 3 × alerting.lease.renew and at least alerting.lease.renew + 5s`, then `ttl + poll + 3s must not exceed 30s (the minimum rule interval)` |

Errors read `config: <key>: <message>`. Environment variables follow the usual pattern, for
example `PULSUS_DASH_ALERTING_LEASE_TTL`.

## Logs

| `msg` | Level | Fields | When |
|---|---|---|---|
| `alerting_leadership` | info | `job`, `token`, `reason` (`acquired`, `lost`, `released`, `fenced`, `yielded`, `refused`), `holder` | every acquisition and step-down |
| `alerting_yield` | warn | `token`, `failing_since` (RFC 3339), `peer` | an accepted PulsusDB-partition yield |
| `alerting_yield_skipped` | info | `token`, `reason` (`min_gap`, `peers_unreadable`, `no_peer`, `recovered`) | a partitioned leader did not yield; once per reason per streak |
| `alerting_lease_refused` | error | `job`, `reason`, `holder` | the process gave up candidacy (`Lease.Refuse`) |
| `alerting_renew_withheld` | warn | `job`, `token`, `since_progress` | once per term when renewal stops for lack of progress |
| `alerting_lease_unavailable` | warn | `job`, `error` | once per change to failing (Postgres unreachable) |
| `alerting_lease_needs_session_connection` | error | `job`, `hint` | once: the lease connections are not session-affine |
| `alerting_lease_reserve_failed` | warn | `job`, `error` | the release connection could not be reserved; the release then uses a pool connection |
| `alerting_release_unconfirmed` | warn | `job`, `pid`, `error` | the in-flight lease transaction's backend was not confirmed gone in 300 ms |
| `alerting_clock_offset` | warn | `offset` | the absolute offset is above 1 s, at most once a minute |
| `alerting_sync_standby_missing` | warn | `live_candidates`, `hint` | once per process: more than one live candidate and no synchronous standby (T19-019) |
| `alerting_lease_released_without_term` | info | `job`, `token`, `why` (`deadline`, `liveness`, `unadoptable`, `yielded`), `released`, `successor` (a yield), `error` | the best-effort release by holder after a term passed its local deadline, the yield's handoff (`released` false: the statement failed or found no live lease; it is not retried by holder), or the release of a live lease of its own that it would not adopt |
| `alerting_abdicate_failed` | warn | `error` | the abdication of a wedged query source could not write its `members.stats` |
| `alerting_heartbeat_stats_failed` | warn | `error` | the beat's `members.stats` could not be encoded; the beat writes NULL |
| `alerting_pass_failed`, `alerting_pass_ignored_cancel`, `alerting_heartbeat_failed`, `alerting_release_failed`, `alerting_member_delete_failed` | warn | `error` | the named failure |

## Code

| Package | Role |
|---|---|
| `internal/core` (`lease.go`) | `Fence`, `LeaseRow`, `AcquireResult`, `Member`, `ErrFenced`, `ErrNeedsSession`, the job keys |
| `internal/store` (`leases.go`, `FencedTx` in `tx.go`) | the statements, the lease connections and their session check, `FencedTx`, the heartbeat, `ReachablePeers`, `YieldLease` |
| `migrations/00038_lease_handoff.sql` | `job_leases.successor`, `handoff_until` and the trigger `job_leases_handoff_bar` |
| `internal/lease` | the state machine (`Lease`), the release protocol and `Refuse`, `Yield` and `Refused`, the sampler and `PGClock`, `TickAt` |
| `internal/alerting/leader` | `Candidate` (term loop, heartbeat and its stats, shutdown order, `Abdicate`, the yield watcher in `yield.go`), `Writer` and `MarkProgress`, `Sequence`, `ErrNoProgress`, `Deps.SchedulerProgress` |
| `cmd/pulsus-dash` (`serve.go`) | `leaderWork`: the pass's order with the evaluator's `Step` between the other steps; `SchedulerProgress` when the evaluator is wired |

## Tests

Unit tests run the state machine in `testing/synctest` bubbles (virtual time): renewals, liveness,
deadline, jitter, the expiry-timed try and its retries, preemption by `NOTIFY` and by release,
termination of an in-flight transaction (`internal/lease`); the clock offset and tick grid
(`unit:lease-clock-offset`); the shutdown order and stale writers (`internal/alerting/leader`);
the session check (`internal/store`); the config bounds. Itests (`make itest`):
`itest:lease-fencing` (`TestLeaseTakeoverWaitsForGuard`, `TestLeaseDeposedWriteRejected`,
`TestLeaseFencingPaused`, `TestRefusedWriteIsWrittenAgain`, `TestHealthyLeaderIsNeverFenced`; in
`internal/store` `TestGuardAfterPause`, `TestGuardWaitsPastExpiry`, `TestGuardWaitsForRenewal`,
`TestRenewAfterPause`, `TestRenewWaitsForRow`, `TestStalledGuardLetsGo`, `TestStalledRenewalLetsGo`, `TestStalledReleaseLetsGo`), `itest:lease-renew-keeps-token` (`TestLeaseRenewKeepsToken`),
`itest:lease-graceful-handover` (`TestLeaseGracefulHandover`, `TestHandoverWithStalledLeaseLoop`,
`TestHandoverWithStandbyAcquireBlocked`), `TestSingleReplicaCrashRestart`,
`TestShutdownTerminatesHeldCommit`, `TestShutdownRightAfterAcquireSent`,
`TestOffsetUnaffectedByLockWait`, `TestStepDownNotResumed` (also checks that the standby holds a
local term, not only the row). `TestLeaseRefuse` and `TestNoProgressPass` cover the refusal and
`ErrNoProgress`. Liveness (#737): `TestSchedulerStalledOtherStepsReturn`, `TestNoProgressWinsOverError`
and `TestSequence` (`internal/alerting/leader`); `TestLeaderWorkOrder` and `TestLeaderWorkMarkGap`
(`cmd/pulsus-dash`, the worst-case step durations against a real lease); the evaluator's marks in
[alert evaluator](alert-evaluator.md#code-and-tests). The yield: `TestLeaseYield`, `TestLeaseYieldRefused`, `TestLeaseYieldStatementFails`,
`TestLeaseBarredWaitsForHandoff` (`internal/lease`); `TestYieldLeaseHandoff`, `TestHandoffBarTrigger`
(`internal/store`, itests);
`TestYieldWatcher`, `TestYieldRecheck`, `TestYieldRecheckHeaders`, `TestYieldWatcherSkips`,
`TestHeartbeatStats` (`internal/alerting/leader`); `TestReachablePeers` (`internal/store`, itest);
and `itest:alerting-pulsusdb-yield` (`TestYieldToReachableStandby`, `TestSingleReplicaNeverYields`,
`TestStaleProbeNeverYields`, `TestOkAtIsPostgresTime`, `TestYieldPastPartitionedStandby`,
`TestHandoffSuccessorDies`, `TestMixedVersionHandoff` in `internal/alerting/eval`). The process tests re-execute the test binary as `serve` children
and send them SIGSTOP, SIGCONT, SIGTERM and SIGKILL; takeover is measured by polling the committed
lease row every 20 ms.

## Not built yet

- Per-binding partition detection (a leader that reaches one PulsusDB cluster but not another);
  sharding the probe set beyond 1,500 bindings per process.
- Routing, grouping and the timers that ADR-0073 §3 also puts on the leader: #575. The
  evaluation watchdog of ADR-0073 §3 runs lease-free on every replica instead
  ([pipeline watchdog](alert-watchdog.md), ADR-0078); the `alerting/watchdog` lease row is unused.
