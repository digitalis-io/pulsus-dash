# ADR-0078: The pipeline watchdog runs on every replica and enqueues its own notifications

| | |
|---|---|
| **Status** | **Accepted** (on merge of #577 part A) |
| **Amends** | [ADR-0073](0073-leader-elected-alert-evaluation.md) §3 (the evaluation watchdog's lease) and §4 (the meta-alert's `alert_events` key); [T16](../technical/T16-alert-evaluator.md) T16-011 (the lease clause), T16-006 (scope: meta notifications are not leader writes), T16-017, T16-039; [T11](../technical/T11-postgres-schema.md) §4.6 |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md) (state in Postgres), [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (delivery, unchanged), [ADR-0076](0076-notification-episodes-and-lineages.md) (lineages and keys, by analogy) |
| **Source** | #577 part A (the evaluation watchdog, the contact-point meta-alert, leader vacancy, the status `pipeline` member); its plan reviews r1 to r5 |
| **See** | [07](../product/07-alerting.md) ALR-047, ALR-069; [11](../product/11-enterprise.md) ENT-029; [T19](../technical/T19-deployment.md) §4.10 |

## Context

ADR-0073 §3 gives the evaluation watchdog its own lease, `job_leases('alerting/watchdog')`, never
held by the leader while another candidate lives, and §4 sends meta-alerts through the
`alert_events` outbox with the key `meta ‖ org ‖ kind ‖ subject ‖ window_start_ms`. Building it
shows that both choices defeat the watchdog's purpose:

- **Outbox notifications need the leader.** `alert_events` is consumed only by the dispatcher, on
  the leader. The conditions that most need a page (no leader, a stuck dispatcher, a stalled
  outbox) are exactly those in which nothing consumes the outbox.
- **A second lease adds a failure mode, not safety.** The watchdog writes nothing a duplicate run
  could corrupt if each organisation is worked on by one replica at a time, which a row lock gives
  without a term, a renewal or a takeover delay. A lease off the leader also needs a second
  candidate; a single replica would have no watchdog.
- **Window keys lose state.** A key per window and subject cannot tell a receiver's state across a
  failed send, a backoff or a pruned job; resolutions were lost or sent twice in every review round.
- **Leader vacancy is not visible.** `job_leases` records expiry, not when the lease became vacant:
  a graceful release sets `-infinity`, and a lease never held has no time at all. "No leader for 30
  s" cannot be measured.
- **The dispatcher's progress is not visible.** An outbox that drains while every flush fails looks
  healthy; and an older leader, which writes no stamp, must not be judged stalled.

## Decision

1. **Lease-free, on every replica.** Every serving replica runs the watchdog every 30 s on the
   Postgres clock. Per organisation it locks `pipeline_notify_state` `FOR UPDATE SKIP LOCKED` and
   skips a row another replica holds or checked less than 25 s ago. The `alerting/watchdog` lease
   row stays seeded and unused.
2. **Direct enqueue on serialised lanes.** The watchdog enqueues its notifications itself, as
   ordinary `notification` delivery jobs (fencing 0, a 10-minute lifetime) to the organisation's
   fallback contact point: one **lane** per fallback integration, with at most one outstanding job,
   which carries the lane's full state. A lane's receiver state (`pipeline_member_sent`) advances
   only on `delivered`; a failed or expired job leaves its members pending for the next job.
   Delivery order holds by construction. A lane has a random lineage; its keys are
   `SHA-256("pm1" ‖ org ‖ lineage ‖ integration uid ‖ u64be(seq))` and its thread the seq-1 key.
   An overdue unclaimed job is recovered by the watchdog exactly as a worker recovers it (a new
   claim token, a dead worker's send mark made `unknown` with a lost resend counted, the worker's
   decision row and reason), so a lane never waits on a stopped worker beyond the job's lifetime
   and the delivery history does not depend on who recovered the job. The enqueue re-reads the
   fallback `FOR SHARE`, so nothing new reaches a contact point once its fallback flag is cleared.
   A job carries at most what its integration sends (a webhook's `maxAlerts`), and the webhook
   never truncates a meta notification, so the lane records exactly what the receiver got. A
   previous release's worker may still truncate to a `maxAlerts` lowered after the enqueue; the
   outcome trigger then marks the delivered job unknown, and no member counts as delivered.
   A refire after a resolution is a new **episode**; an episode's owed resolution is delivered
   before the next episode's firing. A firing whose job's outcome is unknown (a send mark, then a
   lost claim or an expiry, or a short body) is held `maybe_firing`: its resolution stays owed.
   Lanes are keyed by the fallback's **generation** (`contact_points.fallback_generation`, moved on
   by a trigger each time the flag is set), so reselecting a fallback between two visits starts a
   new lane; a destination still has at most one outstanding job across generations.
   The watchdog visits the organisations attempted longest ago first (`pipeline_org_ids()`,
   ordered by `attempted_at`, committed before each visit), so a pass that runs out of time
   resumes where it stopped, and an organisation whose visit fails or times out every time goes
   behind the others instead of starving them. A visit gets at most 10 s and starts only while
   10 s of the 25 s pass remain, so it is never cut short by the visits before it.
3. **Outcomes from a trigger.** A trigger on `delivery_jobs` records every finished notification
   job: a pruning-proof run of consecutive failures, a 16-minute outcome log for the exact
   15-minute ratio of T16-017, and the lane's copy of its own job's outcome. It fires for workers of
   every release.
4. **Vacancy.** `job_leases.vacant_since` is stamped by a graceful release (its `now()`) and, once
   per vacancy, by the first watchdog pass that sees an expired lease (`expires_at`, or `now()` for a
   lease never held or released by an older binary). The leader gap is always finite.
5. **Dispatcher capability and progress.** The dispatcher writes `flush_stamp_capable` with its
   term's token at its first fenced write per organisation, and stamps `flush_progress_at` at the end
   of each completed flush pass (at most every 10 s). Only a capable stamp of the current leader's
   term is judged.

## Consequences

- **Meta-alerts need no leader and no dispatcher.** Every kind that reports a broken leader or
  dispatcher reaches the fallback through any replica's worker.
- **One outstanding job per lane bounds the storm.** A lane sends at most one notification per
  5-minute window (at once for its first), each of at most 50 members, and repeats every 4 hours.
- **The fallback is a single point.** A dead fallback cannot page itself; that is the heartbeat's
  task (#645, T19-013).
- **A job already enqueued may still reach a replaced fallback.** Changing the fallback retires its
  lanes; the new fallback's first notification carries every active finding.
- **Schema.** One migration with nullable column adds, six tables and a trigger; one follow-up
  concurrent unique index (`contact_points_fallback`). The previous release serves the schema: it
  never reads the new columns, its workers deliver meta jobs (no pause check) and fire the trigger,
  and it reads the watchdog's expiries as its own.
- **Cost.** One lock, one read and a few writes per organisation per 30 s; per finished job an
  insert, an upsert and a lane update by `job_id` (indexed).
