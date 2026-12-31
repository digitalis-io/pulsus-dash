# Tickets: one per alert group

Some receivers make a ticket's id themselves, and making a ticket twice makes two. The shared part for them
(#757) keeps each alert group's ticket and decides, at each message, whether to make, comment on or close it.
[Jira](jira.md) uses it.

Design: [ADR-0088](../../designs/adr/0088-a-tickets-create-is-stamped-before-it-is-sent.md); T16 §4.9 (*Tickets*) in
[T16](../../designs/technical/T16-alert-evaluator.md); T11 §4.6 in
[T11](../../designs/technical/T11-postgres-schema.md); ALR-055 and ALR-068 in
[07](../../designs/product/07-alerting.md).

## The table

`notify_tickets` (migration 45) has a row for each ticket that was, or may have been, made.

| Column | What it holds |
|---|---|
| `ticket_key` | SHA-256 of the contact point, the group's incident key (one per integration and lineage, as PagerDuty's [dedup key](pagerduty.md#dedup-key)) and the site. So an id is never used on another site |
| `contact_point_id`, `integration_uid` | whose it is |
| `external_id`, `external_key` | the receiver's id and key; the id is what the requests use |
| `create_at` | **the stamp**: since when a create may be under way, or its answer be lost. NULL: none is |
| `closed_at`, `updated_at` | when the group ended, and when the row last changed |

The daily prune deletes rows whose group ended more than 30 days ago, and rows that no message touched for 400
days.

## The stamp

A create that timed out may have made a ticket. So the row is stamped in the transaction that marks the
attempt, **before** the request is sent, and the outcome is stored with the attempt's.

| At the mark, `create_at` is | The message |
|---|---|
| NULL | is sent |
| younger than 5 minutes | is held until then (`waiting to see whether the ticket exists`). It uses no attempt and no send token |
| older | is sent, and first searches for the ticket by its mark |

| After the send | The stamp |
|---|---|
| the create's answer is certain: an id, a refusal (300 to 499 but 408), or it never left (egress, DNS, a refused connection) | goes |
| the answer is lost: a timeout, a dropped connection, 408, 5xx, or a 2xx without an id | stays |
| the search failed, so no create was sent | goes back to what it was: the next try searches without another wait |
| the worker died, or the outcome could not be stored | stays |

The marks of one ticket are serialised by an advisory lock, so two messages without an order lane (the pipeline
watchdog's) cannot both make one. An id that was found or made is stored whatever else failed, also by a worker
whose claim was taken over; it never clears a newer stamp.

## What a message does

`ticket.Run` (`server/internal/notify/ticket`), over the vendor's five calls:

| Message | The ticket | What happens |
|---|---|---|
| firing | none | it is made |
| firing | open | a comment when there is [news](#news), else nothing |
| firing | closed or deleted there | a new one when there is news, else nothing: a person decided |
| the end | open | closed, with a comment |
| the end | none, closed or deleted | nothing; delivered |

**Nothing is believed gone without proof.** "Not found" counts only when the vendor's client proved that the
sign-in is valid at that moment; otherwise the message fails, and the id stays. A create starts only with at least
half of the send's time left.

### News

| The message | It has news when |
|---|---|
| the history marked its alerts | one of them is new **to this ticket**: no delivered message *of this group* carried it as firing in its current run. The [other kinds](alert-delivery.md#new-alerts) ask for the integration instead; here an alert that joins from another group, or that two routes with their own grouping both send, is news in each group's ticket. **The reason does not count**: `new_alerts` also stands for a change between firing, NoData and Error, which is no new alert |
| the history could not be read in time | an alert fires in it, whatever the reason. The new alert may be told by no other message. The comment then says only what fires. It can be a comment too many, or a new ticket after one that a person closed |
| it is never marked (the pipeline watchdog's, or an alert without its key) | its reason is `first` or `new_alerts` |

"This group" is its key, which outlives a ticket. An alert that this group told, that then left it, and that joins it again in
the same unbroken run counts as told, even when the group ended meanwhile and has a new ticket: that ticket gets no
comment about it, and may never have named it. It takes two policy edits or more while the alert fires, and other alerts that
started the new ticket first. When all come back together, the new ticket lists them.

**After a silence** an alert that still fires is news once more, though it was told in the same run ([ADR-0098](../../designs/adr/0098-silences-are-decided-at-the-deadline.md)). The dispatcher puts into the
message at the end of the silence, and into every later one, when that message was decided (`unmutedAt`). The alert is then new until a message of the group **decided since** was
delivered. So an open ticket gets one comment, and a closed or deleted one a successor, also when that message was replaced before it was sent, failed or expired: the next one does it. A repeat
after it has no news. An alert that is silenced again, or that changes its state in the silence, is told by the message at that silence's end, which has a time of its own.

The lookup (`ToldInGroup`) reads the group's own attempts, by `notification_deliveries_group`, and the messages of the alerts
that it asks about. How much the contact point's other groups send makes no difference (#851); how often these alerts
were told, in any group, still does.

## What can still make two

- A create that the receiver finishes, or its search shows, more than 5 minutes later. If the group has ended by
  then, that ticket stays open instead.
- A lost [group key](../operations/secrets-kek.md#what-replacing-the-server-made-keys-changes): every group is new.

## Adding a kind

Implement `notify.Ticketed` (`Ordered`, `IncidentKeyed` and `TicketPlace`), store a `ticket.Body`, and call
`ticket.Run` in `Send` with a `ticket.API`; return what it learnt in `Receipt.Ticket` with any error. Before any
request, return `CreateUnsearched`.

Tests: `TestRun`, `TestSettled`, `TestTicketRows`, `TestToldInGroup`, `TestToldInGroupPlan`, `TestJiraDelivery`,
`TestJiraLifecycle`, `TestSilenceKinds` and `TestSilenceKindsReplaced`.
