# ADR-0083: Owner-of-origin groups resolve their receiver at each deadline; superseded lineages are refused at the send gate

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0077](0077-policy-groups-by-receiver-and-label-set.md) §1 (a group's receiver reference); [T16](../technical/T16-alert-evaluator.md) §4.8.1, new §4.8.2, T16-038; [T11](../technical/T11-postgres-schema.md) §4.6 |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) (the fenced leader pass), [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (claims, marks, stored bodies), [ADR-0076](0076-notification-episodes-and-lineages.md) (lineages), [ADR-0080](0080-incident-groups-wait-for-the-grouper.md) (incident groups), [ADR-0081](0081-stage-1-origins-reach-the-grouper-as-timed-results.md) (origins and merges) |
| **Source** | #703 (part 1); its plan reviews r1 to r6 |
| **See** | [07](../product/07-alerting.md) ALR-073, ALR-072; [T05](../technical/T05-testing-and-performance.md) §7.1 `itest:route-owner-of-origin`, `itest:owner-send-gate` |

## Context

ALR-073 asks a route to page the team that owns the incident's origin entity, else the alert's
entity, else the route's receiver. Ownership lives outside the dispatcher (the entity catalogue's
owners, a team's contact point) and changes while an incident is open. The questions:

- **When the receiver is chosen.** Choosing it at placement keys the group by team, so an owner
  change needs a re-placement and the lineage cannot follow the incident. Choosing it from the live
  origin at every deadline makes a later origin or a merge re-page (T16-042 forbids it).
- **Where ownership is read.** A seam call inside the fenced flush transaction holds the fence and
  the group's lock for as long as the call takes.
- **What happens to work queued for the old owner.** A job enqueued before an owner change, or
  retried after it, or a member coalesced into a digest, would still page the old owner.
- **The roll.** A worker of the previous release claims every due job by `coalesce(send_at,
  due_at)` or `digest_due_at` and checks nothing of owners. Any binary can write a job row (wakes,
  retries, holds, upserts).

## Decision

1. **The placement reference.** A node with an effective `ownerOfOrigin` (inherited; it needs the
   effective `groupBy` `["@incident"]`) places its groups under `@owner:<ref>`, `<ref>` its
   configured receiver (the fallback): keys `r1|@owner:<ref>|@incident=<id>` and `@rule=` likewise.
   A contact point uid never starts with `@`, so the keys never collide (amends ADR-0077 §1).
2. **The entity is fixed at the first page.** Before it, a deadline follows the incident's current
   origin entity, else the alert entity (the earliest active episode's `entity_id`). The first row
   records the entity that resolved the owner (`routing_entity_key`); after it only that entity is
   used. A later origin or a merge moves nothing (T16-042); an owner change of that entity does.
3. **The receiver is resolved at each deadline.** The ownership is read through `Owners`, once per
   organisation and pass, before the fenced transaction, at most one call per organisation in
   flight and 250 ms per call (abandoned, its late result discarded); unavailable, the recorded
   contact point is kept. The first entity whose owner's contact point is live pages it, else the
   fallback. The group records the contact point uid (`effective_ref`) with the receiver pair.
4. **An owner change supersedes the lineage.** When the pair (contact point, receiver revision)
   differs from the recorded one, the deadline writes the reset row on the open lineage, closes it
   and marks it superseded, and the new owner gets `first`, all in the deadline's fenced
   transaction (T16-013).
5. **The send gate.** An owner job carries its lineage. The worker reads it `FOR SHARE` in the mark
   transaction, before the pause check: superseded, the job ends `expired` with no mark and no send.
   A digest's freeze locks the sending digest, then drops the members of a superseded lineage
   (each with a decision row), persists the kept payload and pause rules, and supersedes a job left
   empty. A superseded job or member has no health outcome (the T16-038 exception).
6. **Gated rows.** A trigger on every `INSERT` and `UPDATE` of `delivery_jobs`, whatever binary
   writes it, keeps an owner job (and a digest job inserted with an owner member) at `due_at`
   infinity with `send_at` and `digest_due_at` NULL, moving any finite due into `gate_due_at`. A
   claim branch on `gate_due_at` serves them; their expiry is absolute (`gate_expires_at`, enqueue
   plus lifetime). A held gated row polls every 30 s plus up to 5 s, so a resume by a previous
   release (whose wake misses a gated digest) is seen within about 35 s.
7. **Lock order.** `notify_groups` → `nflog_lineages` → rule rows → `notify_digests` →
   `delivery_jobs`; the freeze takes no lineage lock.

## Consequences

- An owner change pages the new owner with the current firing set and never pages the old owner
  again, except a send already past the gate: one that marked before the change commits, or a
  digest frozen before it (its retries resend the frozen body). A superseded unknown outcome is not
  resent; the old owner gets no resolve.
- A refined origin or a merge after the first page does not move the page (the trade-off of
  T16-042).
- Owner work waits for a schema-37 worker during a roll, at most until `gate_expires_at`, then
  expires unsent. A previous release's leader refuses an owner tree (its strict parser) and routes
  nothing for that organisation.
- Part 1 builds the seam with `Owners` unset in `serve`: every owner group pages its fallback until
  part 2 (#723) maps teams to contact points.
