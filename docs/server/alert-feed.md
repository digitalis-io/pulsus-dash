# Live alert feed

The live alert feed (#640) is a WebSocket of JSON text frames that keeps a client's alert set
current: a snapshot of the live instances of its rules, then the changed rows, and every
acknowledgement and unacknowledgement as its own frame in commit order. It is the v1 of the
alert-set feed of [T16](../../designs/technical/T16-alert-evaluator.md) §4.15: JSON instead of
the Arrow snapshot, filtered by rule only (no Context filter yet). Since #695 a socket may also
subscribe to the organisation's [incidents](#incident-subscriptions): their rows, changes and the
caller's unacknowledged count; every alert row names the incident it is active in. Acks are written
through the [state and history API](alert-history-api.md#acknowledging), incident acks and resolves
through the [incident API](incidents.md#the-incident-api).

Code: `internal/alerting/feed` (the hub, its sessions and reads), `internal/gateway/alertfeed.go`
(the upgrade and the socket), the triggers of migration 23 and `store.Db.ListenNotices`.

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.3, §4.15, T16-026, T16-019,
T16-023; [T11](../../designs/technical/T11-postgres-schema.md) §4.6 (migration 23), T11-003,
T11-015; [T06](../../designs/technical/T06-bff-architecture.md) T06-021 (limits);
[T18](../../designs/technical/T18-security.md) T18-030 (the instance key stays in its
transaction); [T05](../../designs/technical/T05-testing-and-performance.md) §7.1 (`bench:alert-feed-100k`);
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) (unfenced acks),
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md). Requirements ALR-020 and SCN-011
(the API part), ALR-032 (the server part of the 100k snapshot)
([07](../../designs/product/07-alerting.md), [13](../../designs/product/13-core-flow-storyboard.md)).

## Connecting

`GET /api/dash/v1/alerting/feed` with the WebSocket upgrade headers (`openAlertFeed`,
`x-permission` `alert.rule.read`; every role holds it). While sign-in is on, the page sends the id of its user as `user`.

| Answer | When |
|---|---|
| 101 | The upgrade; then the messages below |
| 403 `forbidden`, `hint.reason` `feed.origin` | No `Origin`, or its host:port is not the request's `Host` (same origin only) |
| 403 `scope_denied`, `hint.reason` `scope.restricted` | A restricted data scope (T16-023, until T10) |
| 503 `hint.reason` `feed.full` | The replica holds 1 000 sockets |
| 503 | No feed configured (`Deps.AlertFeed` nil) |

A reverse proxy in front must pass the HTTP/1.1 `Upgrade` (see
[operations](../operations/alerting.md#the-live-alert-feed)).

## Messages

Client → server (each at most 4 KiB, else close 1009):

| Message | Meaning |
|---|---|
| `{type: "alerts.subscribe", id, filter: {ruleUids?}, resumeSeq?}` | `id` matches `^[A-Za-z0-9_-]{1,64}$`, unique on the socket; `ruleUids` at most 50 (absent or empty: every readable live rule); `resumeSeq` the last `alerts.ack` seq (or snapshot `seq`) the client applied, on a reconnect |
| `{type: "incidents.subscribe", id}` | An [incident subscription](#incident-subscriptions) (#695): the same id space and 16-subscription cap; no filter and no `resumeSeq` |
| `{type: "alerts.unsubscribe", id}` | Ends that subscription (an incident one too): nothing more of it is sent (a snapshot in flight stops), and the id is free at once |
| `{type: "ping"}` | Answered `{type: "pong"}`; send one at least every 25 s |

Server → client:

| Message | Meaning |
|---|---|
| `{type: "alerts.snapshot", id, reset, seq, resumed, rows, last}` | The subscription's live instances (state other than `normal`), at most 500 rows a frame, `last` on the final frame (also when there are none). `seq` is the ack seq the rows include; `reset` is set on a resync (replace the set); `resumed` says whether every ack frame since `resumeSeq` was sent before it |
| `{type: "alerts.delta", id, upsert, remove}` | Rows changed: `upsert` live rows, `remove` `{rule, instance}` of rows no longer live (gone, `normal`, or their rule deleted) |
| `{type: "alerts.ack", id, seq, rule, instance, acked, actor: {kind, id, name?}, at}` | One per ack and unack, in seq order (never n+1 without n, for the rules shown), always before the row's upsert |
| `{type: "alerts.ruleRemoved", id, rule}` | A rule of the subscription was deleted or is no longer readable; no row of that rule follows it (a snapshot in flight restarts without it, as a `reset` snapshot) |
| `{type: "alerts.error", id?, code, message}` | With `id`, that subscription ended (an incident subscription's too) |
| `{type: "incidents.snapshot", id, reset, rows, last}` | The visible open incidents (`Incident` rows), at most 500 a frame, `last` on the final frame; `reset` on a resync |
| `{type: "incidents.delta", id, upsert, remove}` | `upsert` open incidents whose row changed, and once a held incident resolved for the caller (a resolved incident never held is not sent); `remove` the ids (`INC-n`) of incidents sent before and no longer visible |
| `{type: "incidents.counters", id, myUnacked}` | The caller's open, unacknowledged incidents: after the snapshot, then whenever the count changes |
| `{type: "pong"}` | The answer to a ping |

A row is `AlertFeedRow`: the [instance](alert-history-api.md#routes) without `annotations` and
`lastNotification`, labels redacted by the organisation's policy (T16-019), `acked`, `ackedBy`,
`ackedByName` (a user's, #60) and `ackedAt` only while the ack is effective, and (#695) `incident`, the `INC-n` of the incident it
is active in (its newest active membership; absent when none; never in a state-at row). The
schemas are `AlertFeedClient`,
`AlertFeedServer` and `AlertFeedRow` in `api/openapi.yaml`.

`alerts.error` codes: `alerts.subscribe.invalid` (a bad id or filter, over 50 uids),
`duplicate_subscription` (a subscribe with an id in use, checked before the filter: the
subscription that had the id ends, as every error with an id does, and nothing more of it is sent;
the client may subscribe with the id again), `not_found` (a uid unknown, deleted or not readable), `feed.tooManySubscriptions` (the
17th), and the part A reasons `redaction_policy_failed`, `secret_store_unconfigured`,
`query_timeout`, `store_unavailable` (fail closed: nothing unredacted is sent).

Close codes: 1000; 1001 (the replica shuts down); 1008 (a message the protocol does not allow, or
none for 60 s); 1009 (a message over 4 KiB); 4001 (a slow consumer: over 32 MiB queued, or a
snapshot frame waiting over 30 s for the socket to drain). A client reconnects with `resumeSeq`.

## How changes reach a socket

Every write of an `alert_instances` row NOTIFYs `dash_alert_feed` with `org:rule:labels_hash hex`:
an `AFTER INSERT OR DELETE` trigger, and an `AFTER UPDATE` trigger when a column the feed shows
changed (state, `state_since`, flags, the ack columns, labels, `last_value`, the activity times,
`last_eval_at` or the data status). The leader of any release, an ack on any replica and a
schema-22 binary all fire it. Each replica's hub LISTENs on `dash_alert_feed` and
`dash_alerting_rules` on one lease connection, and one loop goroutine:

1. takes a notice, then gathers for 20 ms or 2 000 keys (at once when a subscription is
   catching up);
2. applies rule notices: a deleted or unreadable rule sends `alerts.ruleRemoved`, any other change
   resyncs the subscriptions that have it (its severity may have changed);
3. runs one batch per organisation in one REPEATABLE READ snapshot: the ack seq H, the ack log from
   the lowest subscription cursor up to H a page of 1 000 at a time (each page's frames queued
   before the next page is read), then the changed rows by key, their rules and severities, each
   row encoded once.

A subscription is BUFFERING while its snapshot streams (the loop adds every changed key of its
organisation to it), CATCHUP when the snapshot is sent (the loop's next batch re-reads its
buffered keys and the ack log from its cursor, then it is LIVE), then LIVE. It is registered
before its first read, so a change committed before is in that read, and one committed after has
its notice dequeued after it, buffered and re-read; notices are dequeued only between batches, so
a batch serves only subscriptions that were CATCHUP or LIVE when it started. A row may be sent
twice; the later read wins. At most 4 snapshots run at once per replica.

Every message of a subscription is queued under its own send lock, after a check that the
subscription has not ended and (for snapshot and replay frames) that its snapshot has not been
invalidated since it started. Unsubscribing, a duplicate id or an error ends the subscription and
cancels its snapshot under that lock; a rule removal moves the snapshot's generation and sends
`alerts.ruleRemoved` under it. So nothing of an ended subscription is sent after its end, and no
frame a snapshot held for a removed rule follows the removal. The whole ending runs under the
session's registration lock: the call that marks the subscription ended there is the only one
that cancels it, queues its `alerts.error` (if any) and frees its id; a concurrent ending (an
unsubscribe racing a failed read) finds it ended and does nothing. A subscription is registered
under the same lock, so one that reuses the id is never ended by the previous one's error: that
error is either queued before it registers or never sent.

## Snapshot reads

A snapshot's live rows (#670) are read as key ranges, spans of 5 000 instance keys in
`(rule_id, labels_hash)` order, several at a time, and sent by one consumer in key order:

- **Bounds.** A bounds goroutine finds each span's upper bound: the key 4 999 keys after the
  previous bound, keys only, from the partial index `alert_instances_active`, each bound in its
  own short transaction with a 5 s statement timeout. The spans are `(start, b1]`, `(b1, b2]`, …,
  `(bn, open)`; fewer than 5 000 rows means no bound and one open span, the read before #670. A
  deleted rule's keys count for the bounds but are never read, so a span may hold no row.
- **Span readers.** Each span has a reader that reads it a page of up to 5 000 rows at a time,
  each page in its own organisation-bound transaction with the policy and the instance key
  (`history.View`). Inside the transaction it drops the records of rules the subscription may not
  read (`RuleRead`, or the explicit filter), reads the remaining rules' severities and makes the
  instance ids under the key (`View.Prepare`); after the transaction it redacts and encodes the
  page (`Prepared.Encode`) on `GOMAXPROCS / 4` goroutines (at least 1). Only the ids and the
  immutable policy leave the transaction: the key and the rule keys' ciphers stay in it (T18-030).
- **Consumer.** The snapshot's goroutine takes the spans in key order, each page in turn, frames
  the rows by 500 and sends them; it alone sends, through the subscription's send lock, so the
  frames are in key order and a resync, an unsubscribe or a rule removal drops whatever the
  readers prefetched. A span's token is returned when the consumer has drained it.
- **Bounds on work.** At most 4 spans are in flight per snapshot (the tokens), and at most 8 page
  reads run per replica (the read slots, shared by its snapshots), so a replica holds at most 8
  page and 4 bound transactions for snapshots at once (4 before #670) and a snapshot holds about
  4 spans × 2 encoded pages (about 11 MB at 100 000 rows of the bench's size).
- **Coverage.** The spans partition the key space, so a row live throughout the snapshot is sent
  once; a row changed after the subscription registered is buffered and re-read by its CATCHUP
  batch, as before.
- **Errors and cancellation.** The first error in span order ends the snapshot after the frames
  before it, with its reason (a policy failure is `redaction_policy_failed`, fail closed,
  T16-019). Every wait selects on the snapshot's context, which is cancelled before the snapshot
  waits for its goroutines on any return, so an ended or resynced subscription frees its snapshot
  slot within one transaction's rollback.

The rows encode as before, byte for byte: the label decode, the row encoder and the redaction
prefilter ([redaction](redaction.md#performance)) have fallbacks to the general path and
differential tests against it.

## Incident subscriptions

`incidents.subscribe` (#695 part 1, T16 §4.15) keeps a client's incident set current. It is
served by the same hub, loop and phases (BUFFERING, CATCHUP, LIVE) as an alert subscription:

- **Notices.** Every write of an `incidents` or `incident_alerts` row NOTIFYs `dash_incident_feed`
  with `org:incident id` (migration 34's triggers: `AFTER INSERT`, and `AFTER UPDATE` when the row
  changed). A member inserted or changing `active` also notifies its instance on `dash_alert_feed`,
  so the alert row's `incident` follows. The hub LISTENs on the three channels on its one lease
  connection.
- **Snapshot.** The organisation's stored-open incidents are read 500 a page, number descending,
  each page in its own short READ ONLY snapshot; the rules of each page go through the rule read
  filter, and each incident is built from R (the members whose rule the caller may read,
  [derivation](incidents.md#who-sees-what)). The visible ones whose derived status is open are
  sent in frames of at most 500 rows, without a cap; hidden-only and resolved incidents are never
  in a snapshot. Then one `incidents.counters`. Changes during the snapshot are buffered (by id)
  and re-read at the catch-up.
- **Held set.** Per subscription, every visible open incident sent: its row's hash, whether it is
  acked, whether it is the caller's, and its members' rules. `myUnacked` counts the held incidents
  that are unacked and the caller's (every incident until teams exist, #391 to #393, D12;
  `Options.MyTeams` decides once they do).
- **Live batches.** Per organisation, one read of the changed incidents (and of the CATCHUP
  subscriptions' buffered ones), shared by its subscriptions. Per subscription each incident is
  built from its R: open and different from the held row → `upsert`; held and now resolved for the
  caller → its resolved row, once, and it leaves the held set (resolved rows reach the client only
  so); resolved and never held → nothing (so a hidden member's activity on an incident resolved for
  the caller never shows); held and now hidden → `remove`; held and now **merged** into another
  incident (#693) → `remove`, and it leaves the held set (the survivor's row, which took its
  members, is an `upsert` of the same batch); a hidden member's change builds the same row and sends
  nothing. A changed `myUnacked` sends `incidents.counters`. A merged incident is never in a
  snapshot or a rule notice's re-read. Rows may carry `originEntity` (#693).
- **Rule notices.** A `dash_alerting_rules` notice of a rule re-reads, as a live batch, every open
  incident with a member of the rule (all pages) and every held incident listing it: a rule that
  became readable adds the incidents it makes visible and its members to those already sent; one
  that became unreadable removes the incidents it alone made visible. A grant that changes
  readability without a rule notice must emit one, or resync (#391 to #393).
- **Resync.** A dropped LISTEN, or over 100 000 buffered incidents, resyncs the subscription: a
  fresh snapshot with `reset: true`. A failed batch read is retried after 1 s; a policy or key
  failure ends the subscription (`alerts.error` with the reason).

## Ack frames, resume and resync

Each ack and unack takes the organisation's next seq in `alert_ack_seq` (the row stays locked to
COMMIT, so seq order is commit order) and writes one `alert_ack_log` row. A subscription's cursor
is the last seq it is past; a frame is sent once per seq, in order, and the rows of other rules
move the cursor without a frame. The log keeps 7 days: the daily prune removes the contiguous
prefix older than the cutoff and records it in `pruned_through`, so a row older than the cutoff
above a younger one stays.

Every log page returns `pruned_through` in the same statement, also when it is empty. A page whose
`pruned_through` is past the cursor it starts from means a frame the subscription needs is gone:

- **Resume** (`resumeSeq` r; each replay page its own transaction): r absent or past H → no frames,
  `resumed: false`; r = H → `resumed: true`; r below `pruned_through` → no frames,
  `resumed: false`; else the frames (r, H] of the filter, `resumed: true`, stopping with
  `resumed: false` at the first page that is incomplete. A snapshot always follows, carrying the
  current acks, so a client that missed frames is still correct.
- **Live or catching up**: the subscription gets no frame of that page and resyncs: BUFFERING, a
  fresh snapshot with `reset: true`, resuming from its own cursor (never moved across a reset).

A failed batch read keeps every cursor where it was and retries the keys after 1 s. The hub also
resyncs every subscription when the LISTEN connection reopens or drops a notice (its queue of
8 192 is full), and a subscription whose buffer passes 100 000 keys.

## Limits

| Limit | Value |
|---|---|
| Sockets per replica | 1 000 (then 503 `feed.full`) |
| Subscriptions per socket | 16 |
| Rule uids per filter | 50 |
| Client message | 4 KiB (1009) |
| Silence | 60 s (1008) |
| Snapshot | Any size, streamed: spans and pages of 5 000 rows, frames of 500, waiting while the socket holds over 8 MiB (over 30 s: 4001) |
| Spans in flight | 4 per snapshot |
| Snapshot page reads | 8 per replica |
| Queued per socket | 32 MiB of deltas and frames (4001) |
| Writes | 10 s per frame |
| Snapshots at once | 4 per replica (alert and incident subscriptions together) |
| Incident snapshot | Any size: pages of 500 incidents, frames of 500 rows |

A 100 000-instance snapshot streams as 200 frames. Its server time, the wall time from the first
read to the last frame queued, has a 500 ms budget (T16 §7), enforced by the local gate
`bench:alert-feed-100k` (`make bench-alert-feed`, see
[build and CI](../development/build-and-ci.md#bench-alert-feed)): three timed snapshots by clients
that never hold the server back (no backpressure wait, asserted), median at most 500 ms. On the
reference host the median was about 200–250 ms (about 1.9 s before #670). The session keeps the
backpressure waits apart (`snapWaited`); they are within the server time, never subtracted.

## Metrics

On the admin listener: `dash_alert_feed_sockets` (gauge), `dash_alert_feed_delta_seconds` (a
notice to its delta queued), `dash_alert_feed_resyncs_total{reason}` (`listen`, `pruned`, `rule`,
`overflow`), `dash_alert_feed_closed_total{code}`.

## Tests

`TestFeedLimits` (`internal/gateway`, the upgrade's refusals, 1009, 1008, ping; and
`internal/alerting/feed`, the subscription and queue limits), `TestFeedSnapshotDelta`,
`TestFeedAckFrames`, `TestFeedResume`, `TestFeedResumeOrder`, `TestAckPruneRace`,
`TestCatchupWake`, `TestFeedOrdering`, `TestAckLogPaging`, `TestFeedRuleEvents`,
`TestFeedRedacted`, `bench:alert-feed-100k` (`TestFeedSnapshot100k`), the span tests
`TestSnapshotSpansInOrder`, `TestSnapshotSpansChurn`, `TestSnapshotSpanEdges`,
`TestSnapshotSpanAuthz`, `TestSnapshotReadSlots`, `TestSnapshotRedactionFailClosed`,
`TestSnapshotTimeNoWait`, `TestSnapshotTimePublished`, `TestSnapshotCancelJoins` and `TestSnapshotRestartJoins`
(`internal/alerting/feed`); `TestPreparedEncodeSame`, `TestDecodeLabelsSame`, `FuzzDecodeLabels`,
`TestAppendFeedRowSame`, `FuzzAppendFeedRow` (`internal/alerting/history`); `TestAckLogPrune`,
`TestFeedTriggerCost`, `TestFeedRangeReads`, `TestFeedRangePlans` (`internal/store`); `e2e:ack-propagation`
(`TestAckPropagation`, two replicas, 100 acks, p95 ≤ 1 s) and `itest:feed-old-binary`
(`TestFeedOldBinary`, `make itest-old-binary`) (`cmd/pulsus-dash`).

Incident subscriptions (#695, `itest:incident-feed`): `TestFeedIncidentRows`,
`TestFeedIncidentAckWithinOneSecond`, `TestFeedIncidentBuffered`, `TestFeedIncidentSnapshotPaged`,
`TestFeedIncidentRuleAccess`, `TestFeedIncidentHiddenChange` (`internal/alerting/feed`) and
`TestNocQueueOneIncident` (`cmd/pulsus-dash`).
