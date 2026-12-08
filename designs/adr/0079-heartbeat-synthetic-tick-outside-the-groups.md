# ADR-0079: Heartbeat: a synthetic leader tick scheduled outside the groups

| | |
|---|---|
| **Status** | **Accepted** (on merge of #645) |
| **Amends** | [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (parked jobs and strict expiry for heartbeat sends; the claim's local anchor); [ADR-0076](0076-notification-episodes-and-lineages.md) (heartbeat events are consumed without episodes or groups); [T16](../technical/T16-alert-evaluator.md) T16-018; [T11](../technical/T11-postgres-schema.md) §4.6; [T19](../technical/T19-deployment.md) §4.4, §4.6 |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) (the fenced leader, ticks on the Postgres-time grid), [ADR-0077](0077-policy-groups-by-receiver-and-label-set.md) (routing, unchanged), [ADR-0078](0078-pipeline-watchdog-on-every-replica.md) (integration health, unchanged) |
| **Source** | #645 (part B of #577); its plan reviews r1 to r6 |
| **See** | [07](../product/07-alerting.md) ALR-070; [T05](../technical/T05-testing-and-performance.md) §7.1 `chaos:heartbeat-stops` |

## Context

T16-018 asks for a dead-man's switch: an always-firing **Watchdog** that the leader evaluates
every 30 s and that reaches an external receiver through the whole pipeline, with no side channel,
so stopping the evaluator, the router or Postgres stops it. The receiver alarms after its period and
a grace. As first written, the Watchdog was a rule routed on a dedicated route with `group_wait 0`
and `repeat_interval 1m`. Building it shows that every ordinary mechanism breaks the guarantee:

- **A rule row can be paused, edited, deleted or left out** by a failed load; a heartbeat must tick
  whenever the leader ticks anything, and must not depend on the rules' cache.
- **A group is decided by the dispatcher's flush**, under the policy, the pause holds and nflog. A
  previous release's flush would route a `@heartbeat` group to the default contact point; a
  repeat interval of 1 minute plus group timings gives gaps above 60 s; and a stuck flush keeps the
  heartbeat beating from old state.
- **A send per tick** doubles the rate, and a send whose tick is old proves nothing: it must not be
  sent at all.
- **An ordinary job** may start its send long after its target (a slow claim, a paused worker, a
  delayed reply), and a previous release's worker sends it whenever it claims it.
- **A direct ping** from the evaluator would beat with the dispatcher or the workers stopped.
- **The deployment's Watchdog** needs a receiver configured by the operator. If every replica
  provisioned it from its own configuration, replicas with differing configurations would fight.

## Decision

1. **A synthetic rule per heartbeat organisation.** The organisations with a live contact point
   flagged `is_heartbeat` (one per organisation) are read by a definer, `heartbeat_org_ids()`, at
   each rule-cache refresh. Each gets a rule with no row: its id derived from the organisation, a
   30 s interval and an offset from the organisation. It has no state to reload, so a new term ticks
   it at once. Its tick runs no query; it commits the organisation's `heartbeat` outbox event (keyed
   by organisation and tick) in **its own fenced transaction**, stamped visible last. A fenced
   commit ends the term; another failure retries the same tick after 1 s.
2. **A send schedule, not a group.** In the ingest transaction that consumes the batch, the newest
   heartbeat tick is turned into a **schedule**: targets `P = 60 s − W` apart (`W = E + 5 s`, `E =
   1.2 · poll + 1 s`), continuing from the last target, up to the tick + 65 s, restarting at the
   clock when the last target is older than P. The organisation's `heartbeat_state` row is locked,
   the heartbeat point read `FOR SHARE`, then the clock read; one statement inserts every job or
   none, deciding the tick's freshness (40 s) **by its own clock**, after every wait. Each job is
   keyed by organisation, contact point, integration and target, so no replay, late or second
   leader sends a target twice. Two ticks cover every target, so one lost or late tick costs
   nothing. No group, episode, nflog row, policy, silence or pause is involved, and `notify_groups`
   refuses the `@heartbeat` route under any release.
3. **Parked jobs with strict expiry.** A heartbeat job is an ordinary `notification` job with
   `send_at` (its target), `expires_at = target + E` and `due_at = expires_at + 1 s`; a CHECK keeps
   `due_at > expires_at` while `send_at` is set. This release claims at `coalesce(send_at, due_at)`;
   a previous release claims at `due_at` only, so it reaches a heartbeat job only once it expired,
   and expires it unsent. A heartbeat send never starts at or after `expires_at`: the claim, the
   mark (`BumpAttempt` and the mark's deadline), the check after the mark and a retry all use one
   local deadline, `Local + (expires_at − db_now)`, with `Local` taken just before the claim
   statement and `db_now` that statement's `clock_timestamp()`. Every delay after `Local` only makes
   the deadline earlier, and it needs no Postgres. A lost claim (3T + 10 s ≥ 13 s ≥ E) is re-claimed
   past its expiry. Test jobs use the same anchor.
4. **Health stays the integration's.** A failed heartbeat send, or one expired after a send, is a
   failure of the heartbeat point's integration ([ADR-0078](0078-pipeline-watchdog-on-every-replica.md)'s
   trigger); an unsent expiry counts nothing. An unsent heartbeat shows only as the receiver's alarm.
5. **One authority for the deployment heartbeat.** The deployment Watchdog is the bootstrap
   organisation's heartbeat on the point `dash-deployment-heartbeat` (`managed_by
   provisioning:heartbeat`). Only the **fenced leader** provisions it, as the last step of its pass,
   from its own `alerting.heartbeat` references: on a term's first pass, then every 5 minutes. It
   creates, updates or restores (a deleted managed point, same id) the point, never deletes it,
   never touches a row with the uid it does not manage, and writes its outcome to
   `deployment_heartbeat`, which every replica's status route reads. Removal is the operator's
   `DELETE`; a configured leader restores the point. A leader with other references applies its own
   once per term, then is stable; an unconfigured leader leaves the point beating.

## Consequences

- With poll 2 s, two arrivals are 43.2 to 60 s apart; a fault of the leader, evaluation or routing at
  F leaves the last arrival by F + 73.4 s, a fault of the workers or Postgres by F + 8.4 s; the
  receiver alarms after its grace; recovery takes the repair + 30 s + 2 s + W.
- During a roll the heartbeat pauses while a previous release leads (it writes no heartbeat event),
  and nothing is sent with only previous-release workers: the roll must finish within the
  receiver's grace, or the check be paused.
- A saturated worker pool (pickup later than E) drops a target rather than sending it late: a gap
  of up to 2P + W, shown as the backlog ([ADR-0078](0078-pipeline-watchdog-on-every-replica.md)).
- The heartbeat costs, per organisation and minute, two events, two small transactions and about
  1.2 jobs per integration; the deployment heartbeat one transaction per 5 minutes.

## Alternatives rejected

| Option | Why not |
|---|---|
| An `alert_rules` row for the Watchdog | pausable, editable and deletable; a failed load leaves it out |
| A `notify_groups` row on a `@heartbeat` route | a previous release's flush routes it to the default contact point; group timings break the 60 s bound; a stuck flush keeps it beating |
| A direct ping from the evaluator | beats with the dispatcher, Postgres or the workers stopped |
| A new job kind | a previous release's worker cannot read it |
| A send per tick | twice the rate; an old tick's send proves nothing |
| Provisioning on every replica | replicas with differing configurations fight over the point |
