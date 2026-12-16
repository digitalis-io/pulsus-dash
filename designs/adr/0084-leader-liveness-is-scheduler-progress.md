# ADR-0084: The alerting leader's liveness is the evaluator's progress, marked by its commits and confirmed idles

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0073](0073-leader-elected-alert-evaluation.md) §2 (what counts as the scheduler's progress for the liveness-gated renewal); [T16](../technical/T16-alert-evaluator.md) §4.2 |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) §2 (the lease, the guard, the local deadline), §8 (the wedge rule), [ADR-0012](0012-derived-state-in-postgres.md) (state in Postgres) |
| **Source** | #737 (`bench:leader-capacity` missed at warm-up, #591); its plan reviews r1 to r5 |
| **See** | [11](../product/11-enterprise.md) ENT-029; [T16](../technical/T16-alert-evaluator.md) T16-006, T16-011, T16-037, §7; [T05](../technical/T05-testing-and-performance.md) §7.1 `bench:leader-capacity` |

## Context

ADR-0073 §2 renews the lease only while "the scheduler loop has reported progress in the last
10 s (it dispatched or idled through its tick queue, not every query finished)". As built (#569),
the term loop reported progress when a whole leader pass returned: the evaluator, the grouper, the
dispatcher, the heartbeat provisioning and stage 1's sweep. At 20,000 rules (#591) a grouper visit
overran its 2 s deadline every pass and retried forever, so passes took 10 s and longer; the
lease withheld its renewal, released with `why=liveness` and re-acquired in a loop, although the
evaluator was healthy whenever it ran. The other way round, any step's return as progress would
let a leader whose evaluator never commits keep the lease as long as its grouper returns.

## Decision

1. **Progress marks.** With an evaluator wired (`leader.Deps.SchedulerProgress`), only the
   evaluator marks progress (`Writer.MarkProgress`, which calls the lease's `Progress`):
   - once per fenced commit of a chunk that moved at least one ordinary rule's mark;
   - once at the end of a Work or Step pass that confirms **idle**: the term is loaded; no commit
     failed and no queued tick was superseded in that pass; every ordinary due tick is queued or
     held by this term's running guard, and no undone tick is one interval old or older; no
     ordinary rule's last commit failed (cleared by its next commit). A dirty, reloading or
     before-`retryAt` rule, and a due tick left undispatched over the queue bound, fail it.
     Heartbeat rules are ignored.

   Not progress: a heartbeat-tick commit; the grouper, the dispatcher, the heartbeat provisioning
   or the sweep returning; a superseded or cancelled job; a failed commit; a failed pause read.
   Without an evaluator (`SchedulerProgress` false: tests and harnesses) the term loop keeps
   marking after every pass that does not report `ErrNoProgress`.
2. **No progress wins.** `leader.Sequence` returns `ErrNoProgress` when any step made none, joined
   with the other steps' errors in step order: the term loop reports no progress and still logs
   those errors (`alerting_pass_failed`).
3. **Stall.** No mark for `Liveness` (10 s) withholds the renewal; the term ends at its local
   deadline, at most 10 s + TTL − 3 s = 22 s after the last mark at the default TTL (ADR-0073 §2,
   unchanged).
4. **The interleaved Step.** The leader's pass is `ev.Work, grp, ev.Step, disp, ev.Step, hb,
   ev.Step, sweep` (absent steps skipped). `Step` is a pass without the publish of the frontier
   (#694): drain, commit, reloads, dispatch, idle. Between two marks there is at most one other step
   plus the evaluator's own work before its first ordinary commit: the grouper's 300 ms budget plus
   one visit waited for at most 2.1 s, the dispatcher's 1.5 s plus a 2 s transaction, the heartbeat's
   2 s transaction, or the sweep's 2.5 s. The worst gap, about 8 s, stays under 10 s.
   Heartbeat ticks, which never mark, leave the commit path: Work and Step hand them without
   blocking to a per-term heartbeat writer and never wait for its writes. The writer keeps one
   waiting tick per organisation (its newest), one write per organisation in flight, drops a tick
   more than 40 s old when its write would start, and runs up to max(workers, 4) writes at once,
   each in its own fenced transaction under the term's context; the term's drop cancels it first
   and waits for nothing (a fenced transaction's rollback is bounded to 2 s). Its throughput does
   not depend on the leader's cycle, so fresh heartbeats (T16-018) hold while organisations ×
   heartbeat transaction latency ÷ max(workers, 4) stays under 30 s.
5. **Due ticks in flight count as idle**, as ADR-0073 §2 says ("not every query finished"): slow
   healthy queries keep the lease. A call that never returns makes its rule fall an interval
   behind, which fails idle within one interval; the wedge rule (ADR-0073 §8) and the pipeline
   watchdog (T16-011) own that call.
6. **Term change.** A job is bound to its term's token; its running guard is keyed by (token,
   rule), so an old call that never returns never keeps a rule from the successor (the process-wide
   abandoned count and the wedge rule stay). After a term is dropped:
   - an old-term call that enters the source later receives a cancelled context (every query
     context derives from the term's, which the drop cancels first), and a query goroutine that
     reaches the term's call gate after it never calls the source;
   - old-term work in flight is cancelled cooperatively (sources honour cancellation, T16 §4.2);
   - old-term results are discarded by the token check, and the old guard is invisible to the
     successor;
   - the guard's `FOR SHARE` lock serialises writes against the takeover, so no stale write
     commits after the successor's token exists (ADR-0073 §2).

## Consequences

- The grouper, the dispatcher and the sweep can no longer cost the lease by taking long; they are
  bounded by their own deadlines and observed by their own metrics. A leader whose evaluator
  stalls loses the lease within 22 s of its last mark even while the other steps run.
- A leader whose ordinary commits all fail, or whose due ticks pile up past the queue bound, loses
  the lease, heartbeat commits notwithstanding (ENT-029).
- The evaluator must keep marking: a change that adds a long step between two evaluator calls
  must keep the gap under 10 s or add a Step after it.

## Alternatives considered

- **A whole pass's return as progress** (as built before): one slow step costs the lease of a
  healthy evaluator, which #591 measured. Rejected.
- **Any step's return as progress:** a leader whose evaluator never commits keeps the lease while
  its other steps return (plan #737 review r1 #1). Rejected.
- **A timer** (mark on a clock while the process runs, or a longer `Liveness` or TTL): proves the
  process is alive, not that it evaluates, and weakens ENT-029's takeover bound. Rejected.
