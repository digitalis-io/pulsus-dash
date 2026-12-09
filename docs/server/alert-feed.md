# Live alert feed

The live alert feed (#640) is a WebSocket of JSON text frames that keeps a client's alert set
current: a snapshot of the live instances of its rules, then the changed rows, and every
acknowledgement and unacknowledgement as its own frame in commit order. It is the v1 of the
alert-set feed of [T16](../../designs/technical/T16-alert-evaluator.md) §4.15: JSON instead of
the Arrow snapshot, filtered by rule only (no Context filter, incident rows or counters yet).
Acks are written through the [state and history API](alert-history-api.md#acknowledging).

Code: `internal/alerting/feed` (the hub, its sessions and reads), `internal/gateway/alertfeed.go`
(the upgrade and the socket), the triggers of migration 23 and `store.Db.ListenNotices`.

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.3, §4.15, T16-026, T16-019,
T16-023; [T11](../../designs/technical/T11-postgres-schema.md) §4.6 (migration 23), T11-003,
T11-015; [T06](../../designs/technical/T06-bff-architecture.md) T06-021 (limits);
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) (unfenced acks),
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md). Requirements ALR-020 and SCN-011
(the API part), ALR-032 (the server part of the 100k snapshot)
([07](../../designs/product/07-alerting.md), [13](../../designs/product/13-core-flow-storyboard.md)).

## Connecting

`GET /api/dash/v1/alerting/feed` with the WebSocket upgrade headers (`openAlertFeed`,
`x-permission` `alert.rule.read`; the local principal holds it, D12).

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
| `{type: "alerts.unsubscribe", id}` | Ends that subscription: nothing more of it is sent (a snapshot in flight stops), and the id is free at once |
| `{type: "ping"}` | Answered `{type: "pong"}`; send one at least every 25 s |

Server → client:

| Message | Meaning |
|---|---|
| `{type: "alerts.snapshot", id, reset, seq, resumed, rows, last}` | The subscription's live instances (state other than `normal`), at most 500 rows a frame, `last` on the final frame (also when there are none). `seq` is the ack seq the rows include; `reset` is set on a resync (replace the set); `resumed` says whether every ack frame since `resumeSeq` was sent before it |
| `{type: "alerts.delta", id, upsert, remove}` | Rows changed: `upsert` live rows, `remove` `{rule, instance}` of rows no longer live (gone, `normal`, or their rule deleted) |
| `{type: "alerts.ack", id, seq, rule, instance, acked, actor: {kind, id}, at}` | One per ack and unack, in seq order (never n+1 without n, for the rules shown), always before the row's upsert |
| `{type: "alerts.ruleRemoved", id, rule}` | A rule of the subscription was deleted or is no longer readable; no row of that rule follows it (a snapshot in flight restarts without it, as a `reset` snapshot) |
| `{type: "alerts.error", id?, code, message}` | With `id`, that subscription ended |
| `{type: "pong"}` | The answer to a ping |

A row is `AlertFeedRow`: the [instance](alert-history-api.md#routes) without `annotations` and
`lastNotification`, labels redacted by the organisation's policy (T16-019), `acked`, `ackedBy`
and `ackedAt` only while the ack is effective. The schemas are `AlertFeedClient`,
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
| Snapshot | Any size, streamed: pages of 5 000 rows, frames of 500, waiting while the socket holds over 8 MiB (over 30 s: 4001) |
| Queued per socket | 32 MiB of deltas and frames (4001) |
| Writes | 10 s per frame |
| Snapshots at once | 4 per replica |

A 100 000-instance snapshot streams as 200 frames with at most about 1.3 MB queued; its server
time (reads, redaction and encoding) measured about 1.7 s on a development host against the
500 ms target (`bench:alert-feed-100k`, `TestFeedSnapshot100k`, report only).

## Metrics

On the admin listener: `dash_alert_feed_sockets` (gauge), `dash_alert_feed_delta_seconds` (a
notice to its delta queued), `dash_alert_feed_resyncs_total{reason}` (`listen`, `pruned`, `rule`,
`overflow`), `dash_alert_feed_closed_total{code}`.

## Tests

`TestFeedLimits` (`internal/gateway`, the upgrade's refusals, 1009, 1008, ping; and
`internal/alerting/feed`, the subscription and queue limits), `TestFeedSnapshotDelta`,
`TestFeedAckFrames`, `TestFeedResume`, `TestFeedResumeOrder`, `TestAckPruneRace`,
`TestCatchupWake`, `TestFeedOrdering`, `TestAckLogPaging`, `TestFeedRuleEvents`,
`TestFeedRedacted`, `bench:alert-feed-100k` (`TestFeedSnapshot100k`) (`internal/alerting/feed`);
`TestAckLogPrune`, `TestFeedTriggerCost` (`internal/store`); `e2e:ack-propagation`
(`TestAckPropagation`, two replicas, 100 acks, p95 ≤ 1 s) and `itest:feed-old-binary`
(`TestFeedOldBinary`, `make itest-old-binary`) (`cmd/pulsus-dash`).
