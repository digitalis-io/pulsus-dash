# ADR-0088: A ticket's create is stamped before it is sent

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (one attempt may be several requests; a lost attempt is not resent as it was), [ADR-0086](0086-messages-of-a-group-are-claimed-in-order.md) (tickets are *latest wins*); [T16](../technical/T16-alert-evaluator.md) §4.9, T16-014; [T11](../technical/T11-postgres-schema.md) §4.6 |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md) (delivery state in Postgres) |
| **Source** | #757; its plan reviews r1 and r2 (a dead token that looks like a deleted ticket, a failed search, an id that comes with an error) |
| **See** | [07](../product/07-alerting.md) ALR-055, ALR-068; [T05](../technical/T05-testing-and-performance.md) §7.1 `itest:jira-delivery` |

## Context

PagerDuty and incident.io deduplicate by a key that we choose, so sending an event twice is harmless. Jira is not like
that. It makes the ticket's id, its create takes no key of ours, and closing needs the id. ADR-0074 resends an attempt
whose outcome is unknown: for a create that would be a second ticket. Jira's search finds a ticket by a label, but only
after "a few seconds to minutes". And Jira Cloud answers a dead token as an anonymous caller: a ticket is not found and
a search is empty, though both exist.

## Decision

**The row of a group's ticket is stamped, in the transaction that marks the attempt, before every create is sent. While
the stamp stands, no other create is sent until a search that is known to be signed in found nothing.**

1. **The row.** `notify_tickets` holds the id, and `create_at`, the stamp. Its key is a hash of the contact point, the
   group's incident key and the site, so an id is never used on a site that did not give it.
2. **The mark** reads the row under the ticket's lock, after the job's. A stamp younger than 5 minutes holds the
   message: no attempt, no send token. With an older one the send searches first. Every ticket's message carries the
   group's mark, and the ticket has it as a label.
3. **The outcome** is stored with the attempt's. The stamp goes only when the create's answer is certain: an id, a
   refusal, or a request that never left. When the search fails, nothing was created, and the earlier stamp is put
   back, so the next try searches at once. In every other case, the lost worker's included, it stays.
4. **An id is stored whatever else failed**, and by whoever learnt it. Only the send whose stamp the row still has may
   clear it.
5. **"Not there" needs proof.** A missing ticket, an empty search and a missing transition count only when a call that is
   never anonymous succeeded in the same send. Without it the message fails and the id stays.
6. **One flow** (`ticket.Run`) decides over five calls of a vendor: make, comment, close, or nothing. A person's
   closing or deleting is respected until a new alert joins the group. **A new alert is one that no delivered message
   of this group has carried as firing in its run**: the marks of #783, asked for the group and not for the integration, since each
   group has a ticket of its own. An alert that joins from another group, or goes to two groups, is new to each ticket. What counts is
   not the reason `new_alerts`: that one also stands for a change between firing, NoData and Error, and would make a
   second ticket for an alert that never stopped. When the history could not be read, a firing message counts as new, since its alert
   may be told by no other. A message that is never marked (the watchdog's) goes by its reason.

The messages are *latest wins* (ADR-0086): each holds the group's whole state, and an end must not wait behind the
retries of an older message. A send whose claim is nearly over does not start, also for a message without a lane.

## Consequences

- After a lost answer the group's ticket is silent for up to 5 minutes. A message whose lifetime ends in that time
  expires.
- **What is left:** a create that Jira finishes, or its search shows, more than 5 minutes later makes a second ticket,
  or one that stays open when the group has ended by then. Lags of hours have been reported; the guide says so.
- One attempt is up to six requests within one timeout. A comment may appear twice after a lost answer.
- A replica of the release before does not know the kind and fails its jobs: add the integration after every replica is
  upgraded, and remove it before a rollback.
- Another receiver that makes its own ids needs a client of five calls and nothing in the worker.

- The marks of new alerts (#783) decide more than wording for these kinds, so a failed lookup is recorded with the payload. It
  can cost a comment too many, or a new ticket after one that a person closed: rarer and milder than an alert that nobody is told of.

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| Search before every create | It costs a request each time, and a search that lags finds nothing just when it matters |
| Store the id after the create, without a stamp | A worker that dies between the two leaves no trace of the create |
| Never retry a lost create | The page would be lost whenever the network drops an answer |
| Keep the id in `incidents.external_refs` (T11 §4.5) | It is per incident; a ticket is per alert group and integration |
| Take the reason `new_alerts` as a new alert | A flap to NoData would comment each time, and make a second ticket for one that a person closed (code review of #757) |
| Reopen the ticket when the group fires again | How differs per workflow, and a new ticket is needed anyway when that is not allowed |
| Trust a 404 | A token that expired would close every open ticket in our books, and leave them open there |
