# ADR-0086: Messages of one group are claimed in order

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) §1 (a message that a newer delivered one overtook is not sent), §2 (the claim), §3 (a job with a lane, and a digest, is sent only inside its claim), §4 (a freeze takes over the ends of waiting messages; what is left of a message with old news is a new job) and §5 (a refusal can cut an older message's `Retry-After` short, #790); [T16](../technical/T16-alert-evaluator.md) §4.9, T16-014, T16-015, T16-038; [T11](../technical/T11-postgres-schema.md) §4.6 |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md) (delivery state in Postgres) |
| **Source** | #772; its plan reviews r1 to r3 (lost alert ends, one refused end that stops every later page, the cost of the claim); #790 (point 7); #789 (point 8) |
| **See** | [07](../product/07-alerting.md) ALR-055, ALR-060, ALR-068; [T05](../technical/T05-testing-and-performance.md) §7.1 `itest:delivery-order` |

## Context

Workers claim due jobs from one queue, several at a time and on every replica. Two messages of one alert
group are two jobs, so nothing kept their order. When a firing message and the resolved one after it were
both waiting, the resolved one arrived first about half the time; it always did while the firing one waited
for a retry. The receiver was then left with an alert that had ended shown as firing.

#754 solved this for PagerDuty with *latest wins*: every event carries the group's whole state, so an older
one is dropped as soon as a newer one exists. The other kinds cannot do that. Their messages list what fires
now **and what ended since the previous message**. An end is in one message only, so dropping a message can
leave an alert open at the receiver for good.

## Decision

**Each integration gets the messages of one alert group in the order they were decided, each after the one
before it has finished. A message that must wait more than 20 seconds lets newer ones pass. The newer one
then also reports what only the older one told: every alert end it carried, and an alert that still fires but is
inhibited. The older one is skipped once the newer is delivered.** Digests have no place in that line. One rule holds for all: a receiver never gets news of an alert in a group that is older than what was already sent to it (point 10).

1. **The lane.** Every job of the dispatcher has an order lane (`delivery_jobs.order_key`, migration 41): the
   contact point, the integration and the **group key**, so that a group that ends and fires again stays in
   one lane. PagerDuty's lane stays its lineage. `order_seq` is taken under the group's lock.
2. **The claim** leaves out a job while an earlier unfinished job of its lane is due within 20 s. A claimed
   job keeps its due time, so it blocks too. No lock is needed: whoever sees a later job sees the earlier
   one, and *finished* never reverts. 20 s is longer than any backoff of the default retries (16 s).
   PagerDuty's jobs never wait here. #756 adds incident.io to *latest wins*: its events carry the group's
   whole state too, and a resolve must not wait for the retries of a stale page.
3. **The freeze takes over what only the older messages tell.** A message is rendered once, when it is first claimed. In that transaction
   it walks back over the messages before it that wait or were skipped, and adds each alert that they list
   only as ended and that no later message lists. It also adds an alert that they list as firing, that still
   fires, and that the dispatcher left out because an inhibition rule mutes it: the dispatcher counts it as told,
   so nothing else would page it. Only the dispatcher knows that such an alert still fires (it could also have
   ended with resolved messages off, or moved to another group), so the payload names them (`carried`). One whose
   rule is paused by then is listed as held, and one that the history says was delivered is not listed. The walk stops at a delivered message, at a frozen one (which
   did the same) and at one that was **refused**, expired or stuck.
4. **The mark** is the backstop, under the lane's advisory lock: a message is skipped (`expired`,
   `superseded: newer notification`) when a newer one was delivered, and held briefly while another of its
   lane, older or newer, is in flight.
5. **A stuck job lets its lane go on.** A job more than a minute old whose claims keep ending before a send
   (its body or its mark cannot be stored) is parked for 30 s at a time, and newer messages pass it.
6. **Sends stay inside the claim** for every job with a lane, as #754 did for PagerDuty, so a request never
   overlaps the resend of a lost one.
7. **A refused message is sent again without what it took over** (#790). When the receiver refuses a message for its
   content (HTTP 400, 413, 422; SMTP 552, 554, or the client's own size stop) and the message had taken alerts
   over, the pass is undone in the transaction that ends it `failed`. Its *own part*, the alerts it was decided
   with, is queued as a new job, under a new key, at the **same place in the lane**. The earlier messages that
   wait for the receiver are due now; one whose rule is paused, that waits for a send token or that is stuck is
   not. Those that only tell alerts after a mute are ordinary ones from then on when the refused message was one, and due now also when they wait for a token: it was one of theirs
   ([ADR-0098](0098-silences-are-decided-at-the-deadline.md) §4). So the older message goes, then the own part, then any newer one, which the refused job held back until
   that commit. An own part takes nothing over, so it is never sent again: a message adds at most one request.
   Its `created_at` is just after the refused job's, so the history keeps the lane's order.
   The freeze stores what it took over (`took`) with the payload, so any worker knows it at the refusal.
8. **A digest leaves out what its groups were told since** (#789). A digest covers many groups, so it has no lane. When a
   due digest is built, each of its alerts is dropped that a later message of its group told: delivered to the same
   integration, queued after the alert was collected and after the contact point's last change, naming that alert, and
   with something at least as new about it. A notification with nothing left goes, and so does a digest. The alert
   history answers, in at most a second; if it does not, the digest goes out whole. Any doubt keeps the alert: a
   wrong guess repeats something, and never leaves out what nobody told. Nothing is queued that would not have been
   queued before, so neither a page nor another group waits for this.
9. **A refused digest is sent once more, in a short form** (#806). A receiver that refuses a digest for its content or size would
   otherwise cost the news of all its groups. The transaction that ends it `failed` queues one new job, under a key derived from its
   own: a line for each group with its counts, name, severity and label values, and for a webhook the alerts with two labels, the
   ended ones first, up to a cap. A refusal of that is the end. It takes one send token, at every limit. It has no place in any lane; point 10 keeps it from telling what is old.
10. **Nothing older than what was sent.** A receiver MUST NOT get news of an alert in a group that is older than what was already sent to it about that alert. This is kept in one place, in the transaction that marks a send, for every
    message whose kind sends all of them, in every form: single, digest, the rest of one, short form, own part, first attempt or retry. The points before are for speed and for what reads well.
    - *Newer* is a place, not a time: a job's `order_seq` and the `seq` of a digest's member come from one sequence, under the group's lock.
    - *The check and the send are one.* The mark holds the locks of all of the message's groups. While another message of one of them is being sent, it waits. So nothing can come between the check and the request.
    - *What goes:* that an alert fires, unless the latest delivered message has it in the same state from the same start, or as muted; that it ended, if a delivered one has it as firing or muted. A digest, which can wait for hours,
      also leaves out that an alert fires, or is over, when a single message that still waits says the opposite.
    - *Nobody stays ignorant.* An alert that still fires is told, by this message or by the delivered one that made it old. In doubt it is told twice. One that began and ended without the receiver hearing of it is left out, or told
      as ended by the message that has its end.
    - *What is left* goes on as a new job at the same place, with a key of its own, and gated as before when it is owner-of-origin work. A webhook hears of a single message's rest that its group is `firing`, not `resolved`,
      as long as the latest delivered message has any alert of the group as firing or muted. That a group is over is news of the group: a message that says so while the latest delivered one has an alert firing or muted is old too, though each
      end in it is true, and goes on as such a rest. With nothing left the message is skipped as in point 4. If what was sent can't be read, the message is put off, never sent unchecked.

No migration and no setting; one index, `delivery_jobs_digests`, that `migrate` builds after the migrations.

### Why at the send

The order was first kept on the way: by the lane, by who joins which digest, by marks that were lifted. Each path that was added (a digest, its retry, its short form, a token, messages after a silence) could let old news overtake newer
again, and each needed a rule of its own. A message can be overtaken until the moment it goes out, so only a check at that moment covers all paths, and those to come.

### Why a short form, and not the digest in parts

Halving a refused digest until the refused part is found costs up to 14 more messages for one bad group of 100, and 198 when the receiver
refuses everything. Within a bound that a low rate limit allows, it tells only half of the groups at 1 message a minute and none
below. For a body 17 times over the size limit it tells nothing after 15 requests. The short form tells every group with one.
It leaves out labels and annotations.

### Why the walk stops at a refused message

A receiver can refuse a body because of the ends in it: 413 for its size, 400 for a label. If the next
message took those ends over again, it would be refused too, and so would every page after it. A lost page is
worse than a lost end. The same holds for a firing alert that is taken over. A message that only used up its
attempts was not refused, nor was one whose credential request failed (nothing was sent), so the walk reads past
it, but an alert that fired in it has no older end any more:
in an outage the ends of a waiting message move on. The last attempt decides which it was: a message can use
up its attempts with a refusal, and does so at once on a contact point without retries.

There is one exception. The own part of a refused message (point 7) shares its place and stands for it: the walk
never reads the refused job. While the own part waits, and when it is read past because it used up its attempts or
its credential request failed, the walk goes on to the messages before that place. The own part took nothing
over, so what those messages tell is still untold. An own part that is itself refused, expired, stuck or
delivered stops the walk, as any message. It is bounded: the message that takes over from both has an own part
too, so a refusal costs one more request and not a page.

### Why a refusal may cut a `Retry-After` short

The receiver asked for time at an earlier request, and has since given a later one a final answer, so it is
there. Each refusal cuts the wait once. If the receiver asks for time again, the older message waits again,
unless that was its last attempt: it then ends `failed`.

## Consequences

- A resolved message waits while its firing message is retried: with the default retries at most 160 s (a
  receiver that times out each time and asks for 20 s). Both go to the same receiver, so the retry is also the
  best test of whether it is back.
- A receiver that is down no longer gets the newest message at once; it gets all of them, in order.
- The claim reads each waiting job's lane once. Measured on PostgreSQL 15 and 16 with 300 finished jobs a lane
  and nothing to claim: 2,000 waiting jobs in 2,000 lanes 0.02 s, 60,000 in 200 lanes 0.2 s. The claim turns
  just-in-time compilation off for its transaction, which cost 0.9 s a claim at that size.
- **Limits: ends that are lost.** The ends of a message that itself fails are lost, as before. Not as
  before: when a message that took over the ends of a waiting one expires, or when the waiting
  one is stuck or behind a stuck one, and a newer message is then delivered, the waiting one is skipped and
  its ends are lost. After a refusal (point 7) that is so only when the waiting one is still held, by a paused rule,
  for a send token or because the receiver put it off again, when the own part is delivered. Before, it was delivered late. An end that `maxAlerts` or a size limit cuts from the
  message that took it over is counted as truncated and not told again.
- **Limits: an alert that ended without being told.** When the contact point sends no resolved alerts and an alert
  ends while its page waits, the message that passes does not mention it, and its page is skipped.
- **Limits: a paused rule.** When the rule of a waiting page is paused and another message of the group passes, that
  one lists the alert as held: it never leads, is never marked new, and is the first firing one that `maxAlerts`
  cuts. The page of its own is then skipped, also after the resume. A pause after the freeze of the message that
  took the alert over does not hold that message: it is about other rules' alerts too.
- **Limits: digests.** One paused rule holds the
  whole digest, as long as the alert is still news. With a rate limit alone point 8 changes little, because later news joins the waiting digest.
- **Limits: a contact point that is changed while its digest is retried or held.** The digest's body is stored, but goes to the
  address of the moment. A new address gets it without the alerts that the old address was already told about, until the
  group's next message or repeat lists them. Asking again would need the digest's members, which are deleted when
  the body is stored.
- **Limits: what a digest repeats.** A message with more alerts than its text names (10), and one with the contact point's own text
  template and more than one alert, does not count as having told them.
- **Limits: the short form.** A digest with owner-of-origin work is not sent again, since its members' lineages are deleted when the body is
  stored. For the same reason what is left of such a digest (point 10) goes to the owner it was made for, as a retry of the stored body does, also when the owner changed meanwhile. An older worker sends the full digest instead of the short form, unchecked.
- **Limits: nothing older (point 10).** An attempt with an unknown outcome counts once it is known, and a request that timed out may still be processed later. A message with old news that had a failed attempt counts as a failed message, though the rest
  goes on. A page can wait up to a second longer than a digest with its group that is being sent. When the worker that sends the digest dies,
  its claim still counts until it ends, three times the contact point's timeout and 10 s (40 s by default), and holds the single messages of all of the digest's groups for as long. The order is one within a group: an alert that moves to another group is the dispatcher's care
  ([ADR-0098](0098-silences-are-decided-at-the-deadline.md) §3).
- **Limits: an end between two runs.** When a digest has the end of an alert, and a later message says that the alert fired
  again, that end is not told: after the newer news it would close a live alert.
- **Limits: `keep_done`.** The skip needs the newer message's row. With `alerting.delivery.keep_done` shorter than
  `job_lifetime`, a message that a `Retry-After` parks for longer than that can be sent after its resolved one.
- **Limits: a page that is lost.** The waiting message can also hold the only page of an alert that still fires but is
  inhibited now. When the message that took it over is refused, and the waiting one is still held when the own part is
  delivered, that page is lost until the repeat, by default 4 h later. The refused message's own alerts are not:
  they are in its own part.
- **Rolling upgrade.** A dispatcher of the release before gives these jobs no lane and names no inhibited alerts:
  they are unordered, as before. A worker of it treats every lane as latest-wins: it skips a message as soon as a newer one exists,
  and the ends only that message had are lost if such a worker also freezes the newer one; the whole message
  is lost if the newer one then fails. The same holds after a rollback until the queue is empty.
  An older worker queues no own part (point 7), and may take alerts over again when it prepares one: refused and
  failed, as before.
- What *in order* means ends at the receiver's door: a request that timed out may still be processed later,
  and a relay or a push service may reorder what it accepted.

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| Latest wins for every kind | Alert ends would be lost for good: only one message carries each |
| The resolved message does not wait for the firing one's retry | It goes to the same receiver, which just failed; waiting keeps both, in order |
| Hold at the mark instead of the claim | The body and its marks of new alerts are frozen by then, before the earlier message is delivered |
| Cut the overtaken message down to its ends and send that | A second body under one `Idempotency-Key`, which a receiver may drop |
| Never let a message be passed | A paused rule would hold the lane for up to 24 h |
| The lineage as the lane | A group that ends and fires again has a new lineage, so an old *resolved* could follow the new *firing* |
| Send the refused job again with a second body (#790) | A receiver may drop a second body under one `Idempotency-Key` ([ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md)) |
| Send the own part and leave the older message waiting (#790) | The own part's delivery would skip it, and what only it told would be lost |
| Let a group leave the digest and send its news as a message (#789) | Each such message takes a send token. After one retry under a low rate limit the queue grew with every window, and the old news could go before a page |
| Take apart a digest that is put off (#789) | Up to 100 messages to a receiver in trouble |
| Hold a single message until the digest with its group is out (#789) | A digest that cannot be prepared would hold back the pages of all its groups |
| Decide by the jobs instead of the history (#789) | A finished job goes after `keep_done`, which can be shorter than a digest's wait |
| Send the refused alerts as a third message (#790) | It could arrive after the alert fired again |
| Read past every failed message | One refused end would be copied into every later page (above) |
