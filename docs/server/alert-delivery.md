# Alert delivery

The delivery engine sends notifications to contact points (#572). Every `serve` process runs one
delivery worker (`server/internal/notify`). Workers on all replicas share one queue in Postgres,
the `delivery_jobs` table. Each job is one notification for one integration of one contact point.
The [dispatcher](alert-dispatcher.md) (#601) enqueues jobs inside its fenced transaction, one per
enabled integration of the default contact point, keyed `notify.JobKey(nflog key, integration
index)`; the contact-point API (#600) writes contact points and their secrets. The integrations
are the [generic webhook](webhook.md), [Slack](slack.md) and [email](email.md) (#574),
[push](push.md) (#662) and [Microsoft Teams](teams.md) (#755). Every
connection leaves through the [egress client](egress.md). With `alerting.delivery.enabled: false` no worker runs (#617).
Operating the engine is covered in [Operating alerting](../operations/alerting.md).

Design: [ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md) (claims,
send marks, stored bodies and the delivery guarantee), which amends
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §4. Also ADR-0073 §9 (the
drain) and §11 (metrics); T16-014, T16-015 (rate limits and digests, #633), T16-016, T16-019,
T16-022 and T16-038 in
[T16](../../designs/technical/T16-alert-evaluator.md); T11 §4.6 and §4.13.2 in
[T11](../../designs/technical/T11-postgres-schema.md) (migration 14 grants `UPDATE (reason)`); T18-021 and T18-024 in
[T18](../../designs/technical/T18-security.md); ALR-055, ALR-060 and ALR-068 in
[07](../../designs/product/07-alerting.md);
[ADR-0085](../../designs/adr/0085-credential-requests-in-webhook-delivery.md) (credential
requests, #602, Proposed).

## The guarantee

Each notification is enqueued exactly once and sent at least once within its delivery lifetime
(`alerting.delivery.job_lifetime`, default 24 h). A notification that cannot be sent within the
lifetime ends `expired`. The `expired` decision row counts towards the contact point's health
signal.

- A worker that crashes before its send mark costs nothing. The next claim sends; only the
  lifetime bounds this.
- A worker that crashes after its send mark leaves an unknown outcome. The job is resent with the
  same key and the same body under the normal backoff, with no cap, until it is delivered, fails
  permanently, or its lifetime ends. An unknown outcome never ends a notification `failed`.
- A paused worker can still send after another worker took its job over. It sends the same
  `Idempotency-Key` and byte-identical body, so a receiver that honours the key drops the
  duplicate. The paused worker's late result updates its own attempt row, so each HTTP attempt has
  exactly one row.

## Claims

A worker lists the organisations through `public.alerting_org_ids()` (ids only, cached for at most
10 s). It then claims per organisation, in random order, inside an organisation-bound transaction
under RLS. There is no cross-organisation claim.

```sql
WITH c AS (SELECT id, (claim_expires_at IS NOT NULL) AS lost FROM delivery_jobs
  WHERE org_id = $org AND done_at IS NULL AND coalesce(send_at, due_at) <= now()
    AND (claim_expires_at IS NULL OR claim_expires_at <= now())
  ORDER BY coalesce(send_at, due_at) LIMIT $n FOR UPDATE SKIP LOCKED)
UPDATE delivery_jobs j SET claimed_by = $worker, claim_token = j.claim_token + 1,
  claim_expires_at = now() + 3 · timeout + 10 s …
RETURNING …, j.send_at, clock_timestamp() AS db_now
```

A heartbeat job is **parked** (#645): due at its `send_at`, with `due_at` past its `expires_at`
(`delivery_jobs_parked`), so a schema-20 worker, which claims by `due_at` only, reaches it only once
it expired. `db_now` is the claim statement's `clock_timestamp()`, and the worker's local anchor
(`ClaimedJob.Local`) is taken just before that statement is sent: see [strict
expiry](#test-jobs-and-heartbeat-jobs).

A digest job (#633) has `due_at` and `expires_at` `infinity`, so a claim of an older release
never selects it; the claim has a second branch over `digest_due_at <= now()` (index
`delivery_jobs_digest_due`), each branch `FOR UPDATE SKIP LOCKED`, ordered together by the
effective due time. Its first claim sets `expires_at = now() + digest_lifetime` (the job lifetime
in force at its enqueue) in the claim statement; from then on a digest job is an ordinary job.
`RetryDeliveryJob` and `HoldDeliveryJob` move a digest job's `digest_due_at`, never its `due_at`.

A **gated** row (#703: an owner-of-origin job, or a digest job inserted with an owner member) has
`due_at` `infinity` and `send_at` and `digest_due_at` NULL, kept so by a trigger on every write
whatever binary writes it ([the send gate](#the-send-gate)). The claim's third branch is
`gate_due_at <= now()` (index `delivery_jobs_gate_due`), and a gated claim caps `expires_at` at
`gate_expires_at` (enqueue + lifetime), so a row past it ends `expired` by the run's usual check,
unsent. Retries and holds of a gated row move `gate_due_at`.

- `n` is the number of free slots, at most 32 per organisation and pass. A pass repeats at once
  while it claimed jobs and slots remain free. Otherwise the worker waits for a `NOTIFY` on
  `dash_delivery_jobs` (sent by every enqueue; the `LISTEN` holds a lease connection, so it needs a
  direct or session-mode URL like the [lease](alerting-leader.md#lease-connections)), a freed slot,
  or the poll
  (`alerting.delivery.poll` ±20 %).
- A job waits for the earlier messages of its group to the same integration ([order](#order)). The claim runs
  with just-in-time compilation off: PostgreSQL would otherwise compile it each time once many jobs wait.
- A claim lasts `3 · timeout + 10 s`, where `timeout` is the contact point's `timeoutSeconds`.
- `claim_token` fences every later write of the claim: the body, the send mark and the job's final
  update all carry `WHERE claim_token = $t`.
- A job whose previous claim expired is *lost*. If that claim wrote a send mark, the new claimer
  turns the `in_flight` row into `unknown` (class `lost`, error `claim expired; outcome unknown`),
  counts one `lost_resends` and sets `unknown_pending`. This happens in the same transaction as the
  claim. If that claimant dies before deciding, the next claimant finds `unknown_pending` and makes
  the same decision; every decision clears the flag.

### Messages after a mute

At the end of a broad [silence](silences.md) thousands of messages can wait that only tell alerts which come out of it (`delivery_jobs.after_mute`, set by the
[dispatcher](alert-dispatcher.md#new-alerts-first)). New alerts go first:

- **The claim** takes the other jobs first. In the slots that are left it takes marked ones, the oldest first, but never more than half of all the worker's slots at a time, and one at the least. So a receiver that
  takes 10 s for each message can't fill the worker. It is one statement for each of the two, over `delivery_jobs_claim`, so a backlog of marked jobs isn't read to find a new one.
- **The send log.** A marked job needs a token of the shared logs and of its own (`s:m:…`), which have half the count, at least one. So half of a limit stays for new alerts. A limit of a single message
  can't be halved: there a marked job lets the token go, and asks again a second later, while a new alert's job waits for that token (`NewWaitsForToken`). One that waits for another log, with the limit of its own contact point at the
  same host, isn't meant: it is due only when that log has a token.
- **Order.** Among themselves the marked jobs of a lane go in their order. One that isn't marked doesn't wait for them, unless one is being sent: it passes, tells what they tell, and they are
  skipped once it was delivered, as any that is [overtaken](#order). A marked job in turn waits for a later unmarked one of its lane that is due within 20 s. When a message that passed marked ones is refused with what it took
  over, they lose the mark (`UnmarkEarlierInLane`), whatever they wait for, and go before its [own part](#order). One that waited for a token is due at once, since it was one of theirs that was missing. One that is still held when the
  own part is delivered, by a paused rule or because an ordinary token is missing too, is skipped, as any that is overtaken. The own part, the short form of a digest and the rest of a message are marked as the message was.
- **What such a message says when its turn comes**, perhaps hours later in a digest, is checked as for any other: [nothing older than what was sent](#nothing-older-than-what-was-sent).

So a backlog of any size delays a new page only where the limit is one message (by one interval) or the worker has one slot (by one send).

## One job

| Step | What happens |
|---|---|
| Unknown outcome (converted now, or `unknown_pending`) | A `test` job ends `failed` with `test outcome unknown`. A notification is retried after `backoff(attempt)`. If that wait passes `expires_at`, it ends `expired` instead |
| Claimed after `expires_at` | An `expired` decision row (`not sent within delivery lifetime`); the job ends `expired` |
| Load | Read the contact point and the integration (by uid), check it still has the kind the job was enqueued for (`delivery_jobs.integration_kind`, #574), look up the kind, and `Validate` the settings. If the job has no body yet, compute the group id under the organisation's group key (created on first use), load the organisation's redaction policy, select the alerts (`AlertSelector`), render the title and text ([templates](templates.md#rendering-a-notification); for a `PushComposer`, the [push](push.md) too, at the worker's clock), `Render` the body, and store it with its SHA-256 and its template fallback code (fenced, only while `body IS NULL`). Then, in one REPEATABLE READ snapshot, read the contact point and the integration again and `GetForUse` each secret field, so the settings a send uses and its secrets are from one version (#574). A notifier's organisation secrets (`OrgSecrets`: the push kind's VAPID key) are ensured, each in its own transaction, before the first render, and opened beside the integration's. For a `GoneTracker` (push, #662) the same snapshot reads the endpoint version, and a notification job whose version is recorded gone ends here ([push](push.md#gone-subscriptions)) |
| Local deadline | The claim time plus `3T + 10 s − 1 s`. If less than `3T` is left, the secrets are released and the claim is released (no row, no attempt) |
| Send mark | One fenced transaction: first the pause flag of each rule the notification's alerts come from — or, when the payload has `pauseCheckRules` (a routed decision, #575), of those rules only: the rules of the eligible alerts the payload carries, not a held member kept firing nor a resolved member left out by `sendResolved: false` — (a paused rule's job is held, below), then, for a `GoneTracker`, the send sequence (`push_send_seq`, kept as the row's `send_seq`), then `attempt = attempt + 1` and an `in_flight` row with that attempt number and the payload hash: the SHA-256 of the bytes the receiver gets (`notify.WirePayload`: email's message without its envelope frame; `body_hash` stays the stored bytes'; for [PagerDuty](pagerduty.md#the-request) the stored event, since the routing key added at send is never hashed). If the token no longer matches, nothing is sent |
| Send | One `secrets.UseAll` over the integration's secrets wraps the whole request, with a deadline of `T` |
| Finalise | One transaction past cancellation, with a deadline at the claim's local deadline minus 1 s (`finaliseMargin`), and never sooner than 5 s after it starts (`finaliseLimit`; #716): lock the job row, write the attempt row's outcome (and for a `GoneTracker` a 2xx or gone answer into `push_subscription_state`, fenced or not), then the job's next state. The job row comes first, as in the claim, so a late finalise and a reclaim never deadlock; a transaction Postgres aborts for a deadlock or serialisation failure is retried (at most 3 runs) with the same result |

A body over 4 MiB (`maxBody`) after the integration's own fitting is a failed render, as it has
always been: the job ends `failed` with `notification could not be rendered`. The
[notification preview](alert-preview.md) reports the same render as `too_large`.

**The preview's render.** `notify.Previewer` runs this load's render over an in-memory job, in the
caller's read-only snapshot: no claim, no stored body, no attempt row, no secret created (the group
id is 64 zeros until the organisation's group key exists). A digest renders the prefix its body
carried (`packDigest` with the fixed prefix: the same `prefixFits` bound the pack uses), and a past
job keeps its stored idempotency key. See [notification preview](alert-preview.md).

`T` is the contact point's timeout. A failed load ends the job without a send attempt (the two
redaction outcomes write a decision row, attempt 0):

| Cause | `last_error` | Kind |
|---|---|---|
| Contact point deleted | `contact point deleted` | permanent |
| Integration missing, disabled, unknown kind | `integration removed`, `integration disabled`, `integration kind not supported` | permanent |
| The integration's uid now has another kind than the job's (#574: an older release's in-place edit, or a removed uid reused) | `integration kind changed` | permanent, before any render or send; test reason `integration_removed` |
| Settings invalid | `invalid integration settings` | permanent |
| Payload invalid, render failed (a default template or the body) | `invalid notification payload`, `notification could not be rendered` | permanent |
| A test send's `[TEST] ` marker cannot be kept within the output's limit after redaction (#573) | `test marker could not be preserved` | permanent; test reason `redaction_failed` |
| Redaction policy unusable (a stored document this server cannot use) or `Apply` failed | `redaction policy failed` | permanent; nothing stored or sent; one `failed` decision row, `error_class` `redaction` |
| Redaction policy could not be read (the version read failed, or the run was cancelled) | `redaction policy unavailable` | retried; nothing stored or sent; one `retrying` decision row per job, `error_class` `redaction_unavailable` |
| `GetForUse`: `ErrNotFound`, `ErrBinding`, `ErrDisabled`, `ErrKEKUnavailable` | `secret not usable` | permanent |
| `GetForUse`: any other error | `secret store unavailable` | retried |
| A push integration's endpoint version is recorded gone (a 404 or 410 before, #662); never for a test job | `push subscription gone` | permanent; nothing sent, no attempt row |
| A job overtaken by a newer one of its [lane](#order): for PagerDuty, incident.io and Jira as soon as a newer one exists (#754, #756, #757), for every other kind once a newer one was delivered (#772) | `superseded: newer notification` | expired, no attempt, no health outcome unless it failed an attempt before and no newer one was delivered; never sent |
| A job whose lane has an earlier job in flight | `waiting for an earlier notification of the group` | held (≤ 5 s or until that claim expires), then looked at again |
| A job, but PagerDuty's, incident.io's and Jira's, that a newer one passed and that is due while the newer one is in flight (#772) | `waiting for a newer notification of the group in flight` | held in the same way |
| A job of a lane, but PagerDuty's, incident.io's and Jira's, that is over 1 min old and could not be loaded or marked in more than three claims (#772) | `notification could not be prepared` | parked: tried again every 30 s ([stuck messages](#order)) |
| A job of a ticket whose create is less than 5 min old and has no certain answer (#757) | `waiting to see whether the ticket exists` | held until then, no attempt ([tickets](tickets.md#the-stamp)) |

**Paused rules (#616).** A notification whose rule is paused is never sent: a first attempt
queued before the pause, a retry falling due during it (after a 429, say) and a resend of an
unknown outcome alike. The mark transaction reads the rule's `paused` flag with `FOR KEY SHARE`,
held until it commits. `SetPaused` locks the rule `FOR UPDATE`, so the two serialise: a pause
issued while a mark is in flight commits after it (that attempt was decided before the pause and
is sent), and a mark that starts while a pause holds the rule waits, then reads `paused`. The lock
does not conflict with the evaluator's updates of the rule. When the flag is set, the same
transaction defers the job (`HoldDeliveryJob`): no attempt is marked or counted, no row is
written, `last_error` is `rule paused` (logged `alerting_delivery_held`), and the job is due again
after 30 s, but never after its `expires_at`. The decision is taken on the database clock: a job
at or past `expires_at` is not deferred but ends `expired`, unsent, so an early expiry cannot come
from a slow claim. A resume makes the rule's unexpired held jobs due at once in its own transaction (a job already
due stays due) and, when there are any, notifies `dash_delivery_jobs` at commit, so an idle worker claims them at once rather than at its
next poll; because
the deferral happens under the rule's `KEY SHARE`, which the resume's `FOR UPDATE` waits for, no
deferral can land after a resume. So a held job is sent after a resume within its lifetime, unless a
newer message of its group was delivered meanwhile ([order](#order)), and
a pause through its `expires_at` ends it `expired`, never earlier. Test jobs have no rule and are
never held.

**Membership at freeze (#576).** The transaction that stores a notification job's body also
writes its `notification_job_log` row and one `alert_notifications` row per alert the body
carries: the prefix of the selected alerts the integration kept (`RenderResult.Kept`: the
webhook's after its `maxAlerts` and the 4 MiB limit, Slack's after its ten-section limit, Teams' after its size limit, every
selected alert for email); the alerts it dropped are counted in the log's `truncated`. An
alert is recorded by the payload's `key` (the hex of its episode key, rule id ‖ `labels_hash`, set
by the dispatcher and never emitted by an integration) and its `pulsus_state` label. A payload
whose alerts lack a key (an older dispatcher) and a test job record nothing. The log's `outcome`,
`attempts` and `finished_at` are kept by the `delivery_jobs_job_log` trigger on every change of
the job's status, attempt or `done_at`, whichever binary makes it, so they are final before the
job can be pruned ([alert state and history API](alert-history-api.md#tables)).

**Stored bodies.** The body is rendered once and stored in `delivery_jobs.body` (at most 4 MiB).
Every retry and resend sends those bytes, even if the contact point or its templates change
meanwhile. One key therefore always carries one body: what is left of a message whose news
[got old](#nothing-older-than-what-was-sent) is another job with another key. A body stored by a schema-14 binary (no
`title` or `message`) is sent as stored too.

**Templates (#573).** The title and text are rendered once, from the alerts actually sent, into
the stored body: the contact point's overrides, else the defaults, under the same policy
([templates](templates.md)). An override that fails falls back to the default, and the job's
`template_fallback` holds its code (`parse`, `forbidden`, `exec`, `steps`, `output`, `memory`,
`depth` or `deadline`); a trigger copies it to every attempt row, whichever binary inserts it, so the delivery history shows which sends
used a default. The worker logs `alerting_template_fallback` with the job, kind and code only.

**Redaction (T16-019, T18-024).** `Render` passes every string the body carries from the
notification, the contact point or the configuration through the organisation's `redact.Policy`:
label and annotation keys (a key that redacts like an earlier one, in sorted order, gets `#2`,
`#3`, …) and values, group and common label and annotation values, the receiver name, the
external URL, the notification reason, and each alert's `generatorURL`. The fixed-format,
service-generated values are exempt, so a tenant rule cannot break the wire format: the
statuses (`firing`, `resolved`), the fingerprints, the times, the counts and the keys. The webhook's `groupKey` is the HMAC-SHA256 of the internal
group key under the organisation's group key, never the key itself ([webhook](webhook.md#the-body)). Only the redacted body is stored and sent.

The policy is the built-in floor plus the organisation's saved document, read at the version the
render's transaction sees, so a policy saved before the render applies on every replica
([redaction](redaction.md)). It fails closed, in two ways (#604):

- An unusable policy (a stored document this server cannot parse or compile) or an `Apply`
  failure ends the job `failed` with `redaction policy failed`, and writes one decision row
  (attempt 0, status `failed`, `error_class` `redaction`, reason and error `redaction policy
  failed`). The contact point's health counts it. No body is stored, no mark is written, and
  nothing is sent.
- A failed read of the policy (Postgres, or the run's cancellation) retries the job after the
  backoff with `redaction policy unavailable`. The job keeps exactly one decision row (attempt 0,
  status `retrying`, `error_class` `redaction_unavailable`) whose time each failure moves to now,
  so health counts it while reads fail. When a later render succeeds the row's error becomes
  `redaction policy recovered`; it is not refreshed again and leaves the one-hour window. The
  delivery lifetime still applies: past it the job expires.

Stored bodies are never re-rendered: a job whose body was stored before a policy change is sent
as rendered (ADR-0074).

### New alerts

A message says which of its alerts are new to its receiver (#783): the title names a new one first
([the name in the title](templates.md#the-name-in-the-title)), the lists mark them, and the webhook sets
[`new`](webhook.md#the-body). **An alert is new for an integration until a delivered message to that
integration has carried it as firing in its current run.**

- **Delivered** is the job log's outcome `delivered`. An alert whose message failed, expired or was
  superseded is new in the next message, whatever that message is sent for. While a message is still being
  retried, or its outcome is unknown, the next one says new as well: twice is safer than never.
- **Carried** is what the membership above records: an alert that a message only counts (`… and N more`) was
  carried; one that `maxAlerts` or a size limit cut was not.
- **A run** is unbroken firing. A resolve ends it, also within one group interval; a [silence](silences.md) doesn't, so an alert
  that is told again after one isn't new. A change between firing, NoData and Error does not: the payload's
  [`runStart`](alert-dispatcher.md#the-payload) says when the run began.
- The answer is **per integration**, by its uid, not per group: an alert that a policy change moved to
  another group is still known (but for a kind that keeps [tickets](tickets.md#news), which asks for the group); an integration that was added has been told nothing; editing one changes
  nothing.
- Never marked: an alert of a paused rule that is still listed as firing, a test send, a heartbeat, a
  pipeline notification, and a notification with an alert that has no `key`.
- Each member of a digest is marked against what was delivered before the digest, so an alert can be new
  in two members of one digest. A change of state that one member announces holds for the later ones: their
  alert is still in the run of the first.

**The lookup.** The worker reads the history (`ToldAlerts`) just before it renders and freezes a body, for
all the message's alerts in one statement. It has its own transaction, before the freeze's, and so holds
none of the organisation's locks; it gets 1 s in all, the wait for a connection included (900 ms for the
statement). When it fails or runs out of time the message goes out unmarked, as if nothing were new:
`alerting_new_lookup_failed` is logged and `dash_alerting_new_lookup_failed_total` counts it. It decides
wording only, but for a kind that keeps [tickets](tickets.md#news): there a new alert is a comment, and a new ticket after
one that a person closed. So the payload records a failed lookup (`marksFailed`), and such a kind then takes a firing message as
news. Whether a message is sent, retried or resolved never depends on the lookup. A retry sends the
stored body and looks nothing up. The limit is per load: a contact point saved while the message loads
makes the worker load it a second time, with a second lookup.

A resolved message, in which nothing can be new, looks nothing up. A message is frozen after the one before
it was delivered ([order](#order)), so what that one told is known. A message that was skipped told nothing,
so its alerts are new in the next one.

**The stored marks.** The transaction that stores the body also stores the payload with the marks, when they
differ from those it came with, so a [preview](alert-preview.md) of the job shows the message that was sent.

**Limits.**

- A message that passed an older one ([order](#order)) and is then held or fails is already frozen. If the older
  one is delivered first, both call the alerts they share new.
- An alert that changed its state, for example from firing to NoData, is new again in the messages after the
  one about the change until that one is delivered: the dispatcher forgets the earlier episode once the
  message is queued. So it is while that message has failed, is held or is being retried, but not within one
  digest. It is new as well when the change moves the alert to another group (a policy that matches
  `pulsus_state`).
- An alert that has been muted or paused for longer than the organisation keeps its alert history (3 months
  or more) is new again.
- The statement walks each alert's messages, newest first, until it finds a delivered one, so its cost grows
  with the messages that were not. An integration that has failed for a long time, or that was just added
  beside others, in a group of very many alerts can run out of time. The message then has the plain title,
  though a new alert may be there.
- While an older server still runs during an upgrade, a message it sends has no marks, and in a message its
  dispatcher made a change of state counts as new.

### Order

**Each integration gets the messages of one alert group in the order they were decided, each after the one
before it has finished** (#772, [ADR-0086](../../designs/adr/0086-messages-of-a-group-are-claimed-in-order.md)).
A message that must wait more than 20 seconds (its rule is paused, or the receiver asked for a long pause) lets
newer ones pass. The newer one then also reports what only the older one told, an alert's end or an alert that
still fires but is inhibited, and the older one is skipped once the newer is delivered. Digests have no place in that line. Whatever goes first there, one rule holds for every message:
[nothing older than what was sent](#nothing-older-than-what-was-sent).

| Kind | What "in order" means | Beyond our reach |
|---|---|---|
| webhook, Slack, Teams | a request starts after the previous one was answered | a request we timed out may be processed late |
| email, push | handed to the relay or the push service in order | the order in the inbox or on the device |
| PagerDuty, incident.io | [the latest notification wins](pagerduty.md#order-the-latest-notification-wins) (#754, #756) | a request we timed out can reopen what a later one resolved |
| Jira | the latest notification wins (#757) | a create we timed out is [looked for](tickets.md) before another one |

There is no order between groups or between integrations, nor for test sends, heartbeats and pipeline
notifications.

**The lane.** A job's `order_key` names its contact point, integration and group (for PagerDuty, incident.io and Jira the lineage), and
`order_seq` its place, taken while the dispatcher holds the group's lock. The claim leaves a job out while an
earlier one of its lane is unfinished, unless that one is not due within 20 s. A waiting job takes no worker slot.

| Earlier message of the group | The next one |
|---|---|
| waiting for a slot, being sent, or its worker died | waits |
| retrying, or waiting for a send token, due within 20 s | waits |
| parked for longer (a paused rule: 30 s per look; `Retry-After`; a token; a late retry beyond the default 5) | passes, and takes over what only it told |
| waiting as one [after a mute](#messages-after-a-mute), and the next one isn't | passes at once, and takes over what only it told |
| finished | goes at once (on another replica at its next poll, 1 s) |

The longest wait behind **one** earlier message; several add up:

| Earlier message | Wait |
|---|---|
| default retries: failing fast; timing out; timing out with `Retry-After: 20` each time | 31 s; 91 s; 160 s |
| 10 retries, 30 s timeout, with that header | 530 s |
| its worker died | 40 s (100 s at a 30 s timeout) plus a backoff, each time; not capped |
| its rule is paused | about 20 s |
| it can never be loaded; it can never be marked | about 1 min; about 2 min (5 min at a 30 s timeout) |

#### Nothing older than what was sent

**A receiver never gets news of an alert in a group that is older than what was already sent to it** (ADR-0086 §10). The rule is kept in one place, in the transaction that marks a send
(`sentSince` in `internal/notify/sent.go`), for every message of a kind whose messages are all sent: single, digest of any cause, the rest of a split one, short form, own part, a first attempt or a
retry, [marked](#messages-after-a-mute) or not. PagerDuty, incident.io and Jira send only the latest of a lane, which is the same rule. The lane, the claim and the digests' places before
it are for speed, and so that messages read well one after another.

- **Places.** All messages of a group have their place from one sequence, taken under the group's lock: a job as `order_seq`, a digest's member as `seq` in its payload. So no clock decides what is newer.
- **The check and the send are one.** The mark takes the lock of each group's lane, a digest's in the order of their keys, until its COMMIT. If another message of one of the groups is being sent (its claim lives), in the lane
  or in a digest, the job is held for up to 1 s and asks again (`waiting for another notification of the group in flight`). The claim of a worker that died lives on until `claim_expires_at`, 40 s with the default timeout: so long
  a digest that it was sending holds the single messages of all of the digest's groups. A digest's send ends inside its claim, as that of a job with a lane does.
- **What is old** (`OldNews`), by what was *delivered* to the integration after the message's place (`SentAfter`):

  | The message says | Left out when |
  |---|---|
  | the alert fires | the latest delivered one has it neither as firing in the same state from the same start, nor as muted (`carried`): it is over, or goes on in another state or run, which the receiver was told |
  | the alert ended | any delivered one has it as firing or muted: it goes on in another state, or began again |

  A digest can wait for hours, so it also leaves out what a single message that still *waits* says is untrue: that an alert fires which is over, or is over which runs again. An alert that goes on in
  another state stays then, since nobody told that yet.
- **What nobody else tells stays.** An alert that still fires is always told: by this message, or by the delivered one that made it old. One that the later message lists the same way stays too, though it says it twice: that
  message may have cut it from its text. An alert that began and ended without the receiver hearing of it is left out, or told as ended by the message with its end. So an end can come without a beginning.
- **The rest goes on as a new job** (`leaveOut`): at the same place, with the same expiry and mark, due now, under a key of its own, since a receiver may drop a second body under the first one's. The old job ends `expired`, `superseded: newer
  notification`, as when nothing is left; the log has `alerting_delivery_sent_again`. The history has for each job what its body said. The rest is held only by the rules of its own alerts. What is left of a digest
  with owner-of-origin work is gated as the digest was, and gets no short form; an owner change since isn't seen, as at a retry of the stored body.
- **The group's status in the rest.** What is left of a single message can be only the end of an alert, while the newer news has another one of the group as firing or muted. A webhook then gets `status: firing` (`groupFires` in the payload), else it
  would close a group that fires. The title and the text go by the alerts that are listed (`Resolved: …`), as in every other kind. If the group is over when a rest that was put off is due again, it goes on as one that says `resolved`.
  A whole message with nothing old but its `resolved` is treated the same way: it only told ends and was put off, and a digest told meanwhile that another alert of the group fires. It goes on as such a rest (`TestEndRetriedWhileGroupFires`).
- **When what was sent can't be read** (5 s for a statement) the message is put off for 30 s (`stuckPark`, `newer messages could not be read`, log `alerting_delivery_order_failed`), never sent unchecked. If that goes on it expires.
- **Cost.** One or two more statements for each send, and for a digest a lock for each group. Beside 100,000 finished messages of the integration (`TestOldNewsBench`, PostgreSQL 15 and 16): 1.5 ms for a single message, also one of 2,000 alerts; 6 to 8 ms for a
  digest of 100 groups; 30 ms when it has 5,000 alerts and each group was told twice since; 0.16 s when 20 other digests of that size were delivered since.

An alert that a long message only counts, because its text was cut, was told by it, as everywhere.

Not covered: a request that timed out may be processed late; an attempt whose outcome is unknown (its worker died) counts once it is known, so an older message can go out before it is sent again. Between two *groups* there is no order: the
[dispatcher](alert-dispatcher.md#a-silenced-alert-that-moves) sees to an alert that moves. What was delivered is known as long as the job is kept (`alerting.delivery.keep_done`). When the contact point got another address
meanwhile, the new one gets the message without what the old one was told since, until the group's next message or repeat. A digest member that an older server collected has no place, and isn't checked.

**At the mark**, under the lane's lock, an older message is skipped when a newer one was delivered: it ends
`expired`, `superseded: newer notification`, with a decision row and no health outcome, and
`dash_alerting_delivery_superseded_total{kind="newer"}` counts it. While another message of the lane is in
flight it is held for a moment. A newer message that *failed* skips nothing. The send of a job with a lane
starts only if it can end inside its claim, so it never overlaps the resend of a lost one.

**Taking over ends.** An alert's end is in one message only, so a skipped message must not take it along. When a
message is frozen, and the contact point sends resolved alerts, the worker walks back over the messages before it
that still wait or were skipped. It adds each alert that such a message lists only as ended and that no later one
lists, with its true end time. It stops at a message that is frozen (which did the same), and at one that was
delivered. The ends are in the stored payload, so the history and the preview show them. An end can be told twice,
with one end time, when the older message is delivered after all.

**Taking over a muted alert.** The dispatcher leaves an alert that an inhibition rule or a silence mutes out of a message, and
counts it as told if an earlier message listed it. When that message is still waiting, nobody was told. So the
dispatcher names such alerts in the payload (`carried`: key, state, start; never sent), and the worker lists one as
firing when it finds it in a message that it passes. It keeps its [new](#new-alerts) mark, so it can lead the title:
it was never told. The lookup of the new alerts asks about these alerts too, so one that a delivered message told
is not told again, also when that message's job is pruned (only if the lookup fails can it be). It is listed before
the ended alerts, so a long message is not cut there first. When its rule is paused by then, it is listed as the dispatcher lists the alert of a paused rule:
held, not new, never the lead. An alert that ended, or whose rule was deleted, is in the newer
message with its end.

The walk also stops at a message that was **refused**. A receiver can refuse a body for the ends in it (413 for its size,
400 for a label), and copying them on would make it refuse every later page of the group. A message that only used
up its attempts is read past, unless the last of them was such a refusal, and so is one whose
[credential request](#credential-requests) failed. An alert that fired in a message that was read past has no older
end any more.

**A refused message is sent again without what it took over (#790).** A receiver can refuse a message (HTTP 400, 413
or 422; SMTP 552 or 554; the mail client's own `size_exceeded`) only because of the alerts it took over, or
because of the size of the two together. The message then ends `failed`, as any refused one, and in the same
transaction:

1. its **own part** is queued: a new job, with a key of its own, at the same place in the lane, with the same expiry
   and limits and all its attempts. It has the message's own alerts, their status, and the labels and annotations that
   they share. It never takes anything over, so it is not sent a third time;
2. the older messages that wait for a retry are due now, unless their rule is paused, they wait for a send token
   or they are stuck.

So the older message goes first, then the own part, then any newer message: the refused job blocks the lane until
its own part is there. This can cut an older message's `Retry-After` short, once for each refusal: the receiver
has just given a later request a final answer. If it asks for time again, it gets it, unless that was the older
message's last attempt. A message adds at most one
request. Another refusal (401, 403, 404 and so on) is not about the content and changes nothing.

The own part looks its [new alerts](#new-alerts) up again. The history and the health see two messages, and the
failure counts once. In the history the own part comes right after the refused message, before any newer one. The
log is `alerting_delivery_sent_again`. A walk never reads a refused job that has an own part, which stands for it.
While the own part waits, or when it used up its attempts, the walk goes on to the messages before both: the
message that takes over from them has an own part too, so that costs at most one more refusal.

**Stuck messages.** A message whose body or send mark cannot be stored would block its group. Once it is over a
minute old and more than three of its claims made no send, it is parked for 30 s at a time
(`notification could not be prepared`), and newer messages pass it, and take over nothing from it. A hold counts as a claim, so
one failed load can park an old, held message for 30 s.

**Limits.**

- **Lost ends.** The ends of a message that itself fails are lost. So are the ends of a *waiting* message when the
  one that took them over expires, or when the waiting one is stuck or behind a stuck one, and a
  newer message is then delivered: the waiting one is skipped. After a refusal they are lost only if the waiting
  one is still held when the own part is delivered: its rule is paused, or the receiver put it off again. A receiver that keeps state then shows those alerts
  open until it times them out or someone closes them. An end that `maxAlerts` or a size limit cuts from the
  message that took it over is counted as truncated and not told again.
- **An alert that ended untold.** When the contact point sends no resolved alerts and an alert ends while its page
  waits, the message that passes does not mention it, and its page is skipped.
- **A paused rule's page.** When a rule is paused while its first page waits, another message of the group can pass
  and lists its alert only as held: never the lead, never `new`, and the first firing one that `maxAlerts` cuts. The
  page of its own is then skipped, also after the resume, so the alert has no message of its own until the repeat,
  and none before it when it was cut. A pause that comes *after* the newer message was frozen does not change that
  message: while it is retried or waits for a token, it still goes out with the alert as firing.
- **`keep_done` shorter than `job_lifetime`.** A message is skipped because a newer one's row says `delivered`. Keep
  [`alerting.delivery.keep_done`](#configuration) at least as long as `job_lifetime` (both are 24 h by default), or
  a message that a longer `Retry-After` parks can be sent after its resolved one.
- **A lost page.** The waiting message can hold the only page of an alert that still fires but is inhibited now. In
  the same case, a refusal and the waiting one still held when the own part is delivered, that page is
  lost until the repeat, by default 4 h later. The refused message shows as `failed` in the history and counts in
  the contact point's health. The refused message's own alerts are not lost: they are in the own part.
- **A rolling upgrade or a rollback.** Jobs that an earlier release queued have no lane and stay unordered. A worker
  of an earlier release skips a message as soon as a newer one of its group is queued
  ([operations](../operations/alerting.md#the-order-of-a-groups-messages)).

## The send log and digests

The worker is the send side of the notification rate limits (#633, T16-015); the admission side
and the digest payload are the [dispatcher's](alert-dispatcher.md#rate-limits-and-digests). The
code is `internal/notify/limited.go`, `digest.go` and `sendlimit.go`.

**The send log.** In the mark transaction, after the pause check and before the mark, a
notification job (never a test, a meta or a heartbeat send) reads the activation with `LimitsActive()` (`FOR
SHARE` to COMMIT). While active it takes one token of each `s:` log of the integration (the
contact point's `rateLimit`, and its host's limit) at Postgres's `clock_timestamp()`, under its
claim token; the logs are locked in key order, so concurrent workers serialise. Without a token
the job is held (`HoldDeliveryJob`) until the next one returns: no mark, no attempt, `last_error`
`waiting for a send token`, `alerting_delivery_send_held`, `dash_alerting_send_held_total{kind}`.
A job at or past its `expires_at` ends `expired`, unsent, as a paused rule's does. Every attempt
takes a token: first sends, retries and resends of unknown outcomes.

**The destination host.** With `alerting.delivery.host_limits` set, the load reads the
integration's `notify_integration_hosts` row at the contact point's version. Without one, the
secrets' snapshot derives it (`notify.HostOf`): email from its relay `host`; a webhook, Slack or
Teams integration through a second `GetForUse` of its `url` secret and one `UseAll` around `HostOf`
(the URL's host, lowercase, no port). The row is written in the mark transaction, at the version
the run read (`alerting_host_repaired`). A host that cannot be read fails the job (`invalid
integration settings`); an unusable secret fails it `secret not usable`, as any send would, so
nothing is sent without its host.

**A digest's body.** A job whose payload has `digest` renders each member alone (one template
session over all of its alerts, the job's memoised policy, the contact point's overrides), then
packs (`packDigest`):

- If member 1 does not fit even alone (the integration's alert selection drops some of its
  alerts, or its one-member composition is trimmed or `Cut`), it is sent alone, encoded exactly as
  its single send would be.
- Otherwise the body carries the largest `p` such that members 1..p each fit and their
  composition does: the selection of all their alerts drops nothing, the composed text is at most
  256 KiB and HTML at most 1 MiB, and the notifier encodes it whole (`Kept` = all, not `Cut`). The
  cheap checks bound `p`; at most 8 notifier renders confirm it or binary-search below it.

The composition is `Digest: p notifications`, then the intro (`p notifications held by a rate
limit, <from> to <to> UTC.` or `… collected for this digest, …` for email digest mode), then each
member: a blank line, `[i/p] <title>` (Slack: `*[i/p] <title>*`, `&<>` escaped) and its text; for
email the HTML has a `<p>` intro and an `<h3>` heading before each member's HTML. Every member's
alerts go in the body's `alerts`.

**The freeze and the split.** The transaction that stores the body deletes the job's `sending`
digest (its members cascade). When `p` is less than the members, the rest become a sealed, open
remainder due now, with ids derived from the job id (`dr1`, `dj1`) and the members' original keys,
and one `coalesced` row (`digest_split`) per member inserted, naming the remainder's job; a
replayed freeze inserts nothing new (`alerting_digest_split`). The dispatcher flushes the
remainder under the admission log. The log row's reason is `digest`, and an alert carried twice
(firing, then resolved in a later member) is recorded once, as the later member sent it. A paused
member rule holds the digest job like any job (its `pauseCheckRules` are the members' union), and
a resume wakes it (`WakeHeldDigestJobs`).

**A refused digest's short form (#806).** When a digest with two or more notifications in its body ends in a refusal of its content
(`bodyRefused`, as for an [own part](#order)), `sendAgain` queues one new job in the transaction that ends it (`sendShort`,
`internal/notify/short.go`): its id and key derive from the refused job's (`ds1`, `short1`), it has its expiry and limits, and its
payload has only the members that were in the body, with `digest.short` set to the refusal's text. A repeat of the transaction adds nothing. The
freeze of every digest stores how many members the body has (`digest.sent`), because the refusal can come in a later run. A short form that is refused
ends `failed`. Not sent again: a digest frozen by an older worker (no `sent`), and one with owner-of-origin work (`gate_due_at`), because
the members' lineages are deleted when the body is stored.

- **The body** (`renderShort`) is a fixed text with a line for each member. `plainText` redacts a value, replaces every character but letters,
  marks and digits up to U+FFFF, the space and `-_./:()%` with `?`, and cuts it: a name at 60 bytes, a severity at 16, the values of the
  group's labels at 40 together. A webhook's `alerts` are at most 140 (`shortAlerts`) and at most `maxAlerts`, the ended ones first, with two labels and no
  annotations. With 100 groups of 20 alerts and the longest names the bodies measured 63 KiB (webhook), 14 KiB (Slack), 23 KiB (Teams) and
  76 KiB (email), so no kind cuts a line. The status is that of the alerts in it. The history records the alerts that the body identifies: a
  webhook's `alerts`, elsewhere those of members with one alert. The public URL passes the redaction policy; without one the text has no link.
- **Before each send** it goes through the [check](#nothing-older-than-what-was-sent) of every message. With nothing left it ends as one that a newer one of its group replaced: `expired`, `superseded: newer notification`, with a decision row. If it
  had a failed attempt before, the outcome trigger still counts it as a failed message: it looks for the newer one in the job's lane, and
  a digest has none.
- **A resume** does not wake a held short form (`WakeHeldJobs` looks at `alerts`, `WakeHeldDigestJobs` at `digest_due_at`): it is looked at within 30 s.
- **Rolling upgrade:** an older worker that takes a short job sends the full digest again, unchecked. It is mostly refused.

## The send gate

Owner-of-origin work (#703 part 1, T16 §4.8.2,
[ADR-0083](../../designs/adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md))
is refused once its owner changed: the [dispatcher](alert-dispatcher.md#owner-of-origin) supersedes
the old receiver's lineage (`nflog_lineages.superseded_at`) in the deadline that pages the new one,
and every owner job and digest member carries its lineage.

- **A plain job** (`lineage_id` set). The mark transaction first reads the lineage `FOR SHARE`, before
  the pause check: an owner change waits for this mark, or this mark sees it. Superseded, the job
  ends `expired` with `last_error` `superseded: receiver changed` and a decision row (attempt 0,
  `expired`, reason `superseded`); no mark is written and nothing is sent, also for a retry or a
  resend after an `unknown` outcome. A missing lineage row reads as live (the retention keeps a
  superseded one while its work is pending).
- **A digest job**, at its freeze (the render that stores the body): the sending digest is locked
  first, then its members' lineages are read (not locked). A member of a superseded lineage is
  dropped with its own decision row; the body, the stored payload (for the retries) and the pause
  check use the kept members, whose pause rules alone hold the job. With none kept the job ends
  expired as above and its digest is deleted. A split keeps each member's lineage in the remainder.
- **No health outcome.** A superseded job is not a delivery failure: the outcome trigger records
  nothing for it and the contact point's health leaves its decision rows out (the T16-038
  exception).
- **Gated rows.** Owner work is invisible to a schema-36 worker: the trigger
  `delivery_jobs_gate_owner` keeps it at `due_at` infinity (an older binary's wake, retry, hold or
  upsert moves the due into `gate_due_at`). A pause hold of a gated row polls every 30 s plus up
  to 5 s, so after a resume an older binary's wake missed (it never wakes a gated digest) it is
  claimed within about 35 s; this release's resume sets `gate_due_at` to now.
- **Lock order**: `notify_groups` → `nflog_lineages` → rule rows → `notify_digests` →
  `delivery_jobs`. The mark takes the lineage, then the rule (`FOR KEY SHARE`), then the job; the
  freeze takes the sending digest, then the job, and no lineage.
- **Residuals.** A send that passed the gate (marked before the change committed, or a digest frozen
  before it) completes at most once within its claim (≤ 100 s), and a frozen digest's retries resend
  its body. A superseded `unknown` outcome is not resent. The old owner gets no resolve.

## Classification and retries

The contact point's `delivery` is `{"retries": 5, "timeoutSeconds": 10, "sendResolved": true}`
(retries 0–10, timeout 1–30 s), so `max_attempts = retries + 1`.

| Outcome | Kind | Row status |
|---|---|---|
| 2xx | ok | `delivered` |
| 429 | rate limited, honours `Retry-After` | `rate_limited`, or `failed` when exhausted |
| 408, 425, 5xx | retryable, honours `Retry-After` | `retrying`, or `failed` when exhausted |
| 3xx (redirects are never followed), 1xx, other 4xx | permanent | `failed` |
| class `timeout`, `dns`, `connect_refused`, `connection_reset` | retryable | `retrying` |
| class `canceled` | retryable; at once when the drain cancelled it | `retrying` |
| class `smtp_reply`, code 400 to 499 (#574) | retryable, no `Retry-After` | `retrying`, or `failed` when exhausted |
| class `smtp_reply`, code 500 to 599 or a local stop (code 0) | permanent | `failed`; a local stop keeps no `response_code` |
| class `tls`, `body_too_large`, `internal` (panics, egress refusals, all else) | permanent | `failed` |
| 401 `token_rejected` (#602: a cached OAuth2 token the receiver refused) | retryable, with a new token | `retrying`, or `failed` when exhausted |
| class `oauth2_token` (#602, a failed token request): 429 | rate limited, honours the token endpoint's `Retry-After` | no row ([credential requests](#credential-requests)) |
| class `oauth2_token`: 408, 425, 5xx, `token_expired`, an endpoint not reached (`token_timeout`, `token_dns`, `token_connect_refused`, `token_connection_reset`, `token_unreachable`) | retryable | no row |
| class `oauth2_token`: `token_tls`, `token_response_invalid`, 3xx, other 4xx (`invalid_client`, `invalid_scope`, …) | permanent | no row |

A test job's final row is `test`.

- **Ordinary attempts.** An outcome is retried while
  `attempt − lost_resends − not_sent_attempts < max_attempts`. Unknown outcomes and `not_sent`
  attempts (#602) never count.
- **Backoff.** After ordinary attempt `k` the wait is
  `max(Retry-After, U[0, min(300 s, 1 s · 2^(k−1))])` (full jitter).
- **`Retry-After`.** Integer seconds, or an HTTP-date minus the response's `Date` header (the local
  clock when there is none), rounded up to the whole second. Negative is 0, an unparsable value is
  ignored, and a value is never shortened.
- **One send per mark.** The egress client never lets the HTTP transport replay a request, so a
  failure on a reused connection is classified and retried with a new mark. A response whose body
  fails mid-read keeps its status and headers: a 2xx is delivered, a 429 keeps its `Retry-After`.
- **Lifetime.** If a wait would pass `expires_at`, the job ends `expired`, with a decision row
  `retry-after beyond delivery lifetime`.

### Refusals

A send the egress policy refused, or a 3xx answer (never followed), is a *refusal* (#615). Its
attempt row keeps the class and the fixed error text as above, and its `reason` column holds the
refusal reason, one of `core.DeliveryRefusals`:

| `reason` | Cause | Row |
|---|---|---|
| `mode` | `egress.mode: deny` | class `internal`, `send failed: egress policy refused the receiver` |
| `scheme` | not `https` (or `http` without `egress.allow_http`) | as above |
| `host` | mode `allowlist` and the host is not in `egress.allow_hosts` | as above |
| `denied_cidr` | the host resolved to an address in the fixed deny list that no exception of the organisation covers | as above |
| `cluster_cidr` | the host resolved to an address in `alerting.delivery.egress.cluster_cidrs` | as above |
| `redirect` | the receiver answered 3xx | class `http_status` with the code |

The secret store keeps the egress client's reason on the `SendError` only when it is exactly one
of `core.DeliveryRefusals`: any other value is dropped inside `UseAll`, and nothing else of the
error is kept. The worker logs one `alerting_delivery_refused` line per refused attempt with
the organisation, the contact point and integration uids, the job, the attempt and the reason.
The URL, its host and the address it resolved to are never logged or stored.

**Health.** `OrgTx.ContactPointHealth(cp, since)` returns the contact point's rows from the shared
`DeliveryOutcomes` query (which `core.DeliveryHealth` reads, as the alerting status does) and,
when its newest finished notification row since `since` (test sends left out) carries a refusal
reason, that reason and the row's time. A later delivered (or otherwise failed) row
clears it. The [contact-point API](contact-points.md#health) serves it over the last hour. In API
answers (health and the attempts history) `cluster_cidr` reads `denied_cidr` (#767): only the rows,
the logs and the metric tell a tenant's blocked address from a cluster one.

**Status codes.** A receiver code outside 100–599 is not kept: the webhook fails the send
(class `internal`, not retried) and the row has no
`response_code`. For email, `response_code` is the SMTP reply code (250 delivered, the first
failing reply otherwise) and the content type class is `none`.

**Receiver reasons (T18-030, #574).** Besides its numbers, a send may keep one *receiver reason*,
a fixed token, only when it is on the secret store's closed list: Slack's error tokens
(`channel_not_found`, `invalid_token`, …, else `other`) and the SMTP client's local stops
(`starttls_unavailable`, `auth_unavailable`, `size_exceeded`, `reply_too_large`), and `conflict`, incident.io's 409 (#756), which
makes that answer retryable (Jira's too, #757); a 409 without it is permanent. Two more are a closed grammar (#757):
`ticket_not_closed`, and `ticket_field:<f>` with one of Jira's own field names or `customfield_<digits>`. These two are also in
the row's `reason`. A reason is part of
the fixed error text (`send failed: receiver answered HTTP 404 (channel_not_found)`,
`send failed: SMTP send stopped (size_exceeded)`, `send failed: receiver answered SMTP 550`); any
other value is dropped inside `UseAll`. No reply text is ever kept.

**The response record (T16-016).** A row keeps the status code, the content type as a class
(`json`, `text`, `html`, `xml`, `other`, `none`: `secrets.ContentKindOf`, never the header's
text), the length drained (at most 10 MiB) and the latency. It also keeps the class and the fixed
error text. No byte of the response body or of any response header is kept.

## Credential requests

A webhook with OAuth2 client credentials (#602, [webhook](webhook.md#oauth2-client-credentials))
needs an access token before each send. The token request is a credential request
([ADR-0085](../../designs/adr/0085-credential-requests-in-webhook-delivery.md)), not a delivery
send:

1. The load opens the notifier's `TokenKeys` (`url`, `auth.client_secret`) as separate values,
   apart from the send's.
2. After the load and before the claim's deadline check and the receiver mark, one `UseAll` over
   those values calls `TokenSource.AcquireToken`: the binding is checked, the url must be `https`
   (else the egress refusal `scheme`, the job `failed`), and the token comes from the cache, or a
   new request (always for a test job). A strict job's request ends by its expiry.
3. A failure writes no mark and no attempt row. It is classified, and one transaction fenced by
   the claim token records `token_attempts + 1`, `token_status`, `token_class`, `token_reason`
   and the decision:

   | Failure | Decision |
   |---|---|
   | permanent, or a test job | `failed` (`TokenFail`), `last_error` the fixed text |
   | retryable or rate limited, and `token_attempts + 1 < max_attempts` or `receiver_unknown` | due again after `max(Retry-After, backoff(token_attempts + 1))` (`TokenRetry`); `expired` (`retry-after beyond delivery lifetime`) when that is past `expires_at` |
   | retryable, the token budget spent, `receiver_unknown` false | `failed`, class `oauth2_token` |
   | the drain or the run's end | the claim is released; nothing is recorded |

   A result whose claim another worker took over writes nothing (0 rows). A crash during the
   request or before that transaction leaves nothing either: the next claim requests again.
4. On success the run goes on to the mark as usual, with the token in `DeliveryCtx.Token`. The
   mark transaction locks the job row (`LockClaimedJob`, fenced by the claim token, the lock the
   mark then holds; it stays the last lock the transaction takes, as before) and checks the 30 s
   acquire margin again under it: a token that lost it in between (a slow claim check, a lock
   wait on the row) is not marked or sent; the transaction rolls back and the failure is recorded
   as `token_expired` (retryable) as in step 3.

**`not_sent`.** When the token has less than the wire margin (10 s) left as the request would be
written, `Send` returns `notify.ErrNotSent` and nothing reaches the receiver. The marked attempt's
row is closed with `error_class` `not_sent` (status `retrying`; no latency, no response) and
counted in `not_sent_attempts`, never in `max_attempts` or `lost_resends`; the job is retried after
the normal backoff and requests a new token. A test job ends `failed`, not sent.

**`receiver_unknown`.** A claim that converts a lost receiver mark sets it; only a sent attempt's
recorded outcome clears it, and only when no newer attempt's outcome is still unknown (a late
result of an older attempt keeps it); a `not_sent` close never does. While it is set, token failures are retried
without the token cap: only a delivery, a permanent error or the lifetime ends the job. The
watchdog's lane outcome (migration 37) reads `lost_resends` only, so a lane job that had only
`not_sent` attempts and then failed is known not delivered, while a truly lost send stays unknown.

**Out of older binaries' reach.** A job whose integration has OAuth2 or a client certificate is
flagged `needs_webhook_auth` (the insert trigger, or the save that switched the integration), and
RLS lets only a transaction that declares `webhook_auth_v1` (`pulsus.caps`, set by this release's
organisation binding) lock, update or delete it; any session of the organisation may read it. A
binary of an earlier release never claims, updates or fails one, and its own enqueues (a
heartbeat schedule's `INSERT … RETURNING` included) succeed: during a rollback such jobs wait for
a capable worker or expire.

## Secrets

Each secret setting is stored as `{"ref": "<uuid>"}`, owned by
`{Table: "contact_points", ID: <contact point id>, Field: "<integration uid>.<key>"}` (the
[secret store](secrets.md)).

- The worker calls `GetForUse` for each secret field in the load transaction.
- Exactly one `secrets.UseAll` wraps the request. Inside it, `DeliveryCtx.Secrets` maps each key to
  its plaintext, and `Send` builds the URL, the authentication, the secret headers and the
  signature, then sends.
- `UseAll` zeroes every value and returns `*secrets.SendError`. Its `Error()` is fixed text plus at
  most a number.
- Values that will not be sent are released by a no-op `UseAll`. This covers a failed deadline
  check, a fenced mark, a failed load and a test-hook crash. A later `Use` answers `ErrUsed`.
- Go strings built from a value inside `UseAll` (the URL, `Bearer …`) cannot be zeroed. This is
  the secret store's documented limit.

**Stacks.** A panic inside `Send` becomes class `internal`, logged as
`alerting_delivery_send_panic` with `SendError.Stack()` (`function file:line` lines). The worker's
own `recover` logs `alerting_delivery_panic` with the job id, the text `internal error` and
`secrets.Frames()`, then ends the job `failed`. Neither logs the panic value or a goroutine dump.
`forbidigo` refuses `debug.Stack` and `runtime.Stack` in `internal/notify` and `internal/egress`.

## Test jobs and heartbeat jobs

The [contact points API](contact-points.md#test-send) enqueues a `kind=test` job (#600): one
attempt (`max_attempts` 1), an absolute `expires_at` (`NewDeliveryJob.ExpiresAt`, the API's
deadline minus 50 ms, since `now()` in its transaction is the transaction's start), and the TEST
payload of `notify.TestNotification`. The worker runs it like any job, with three differences:

- After the claim, and again before `MarkSendStarted`, a test job whose `expires_at` has come
  ends `expired` (`not sent within delivery lifetime`) without a send. One absolute instant is
  used throughout: `expires_at − db_now` (the time Postgres reported left at the claim) from the
  local monotonic instant taken inside the claim transaction when its rows arrived, so a wait for
  a connection before the claim is never charged.
- The mark transaction runs under the job's expiry: its context ends at that instant (the pool
  acquire included) and `lock_timeout` is set to the time left, so a lock wait cannot carry it
  past expiry. `BumpAttempt` also refuses a test job unless `expires_at > clock_timestamp()`. A
  refused mark zeroes the job's secrets and then ends the job `expired` (fenced). A mark
  transaction that returns an error is ambiguous (its COMMIT may have landed with the answer
  lost): after zeroing the secrets, one transaction under the job row's lock and the claim token
  closes this claim's `in_flight` attempt row if one committed and finishes the job, with no
  retry. Past `expires_at` both end `expired` (`not sent within delivery lifetime`, with the
  unsent decision row when no mark committed); before it, both end `failed` with `mark failed`,
  class `internal`, so the API never reports an early expiry. No `in_flight` row outlives it,
  and an attempt closed without its send keeps no latency (`latency_ms` NULL): latency is kept
  only for a started send. A job marked but past that
  instant before dispatch ends `expired`, its attempt row too, with no send.
- The send's deadline is `min(start + timeout_ms, expires_at)`, so a send is cut at `expires_at`.
- Its final attempt row has status `test`; an unknown outcome is never resent (`test outcome
  unknown`).

**Heartbeat jobs (#645)** are *strict* like test jobs (`kind = 'test' OR send_at IS NOT NULL`):
the claim, the mark (`BumpAttempt`'s guard, the mark's deadline and `lock_timeout`) and the check
after the mark all refuse a send at or after the local expiry, and a retry whose wait passes it
expires the job; otherwise a retry moves `send_at` and keeps `due_at`. For both, the expiry is
checked once more immediately before the notifier is called (past it, the marked attempt and the job
end `expired`, nothing sent). Unlike a test job, whose send's deadline is min(start + timeout,
expiry), a heartbeat that started before its expiry runs its full timeout (start + at most 5 s), and
its mark error before the expiry is
left to the claim's expiry (whose re-claim, at least 13 s later, is past it), and its rows are
ordinary notification rows. **The local expiry** is `Local + (expires_at − db_now)` for every job:
`Local` is taken after the connection and `BEGIN`, just before the claim statement, and `db_now` is
that statement's clock, so any delay after `Local` only brings the instant earlier, and the checks
need no Postgres ([heartbeat](alert-heartbeat.md#strict-expiry)).

So a test sends at most once and never after the API answered. `notify.TestReason` maps a job's
fixed `last_error` to the API's `reason` (`secret_unusable`, `expired`, …). Expired test jobs
write `expired` decision rows like any job: the health badge leaves `kind=test` jobs out, and the
[pipeline watchdog](alert-watchdog.md#integration-health)'s outcome trigger records only
`kind=notification` jobs. The watchdog also expires an overdue, unclaimed meta job itself, with the
same decision row ("not sent within delivery lifetime") the worker writes.

## Shutdown and failures

- **Drain (ADR-0073 §9 step 4).** On SIGTERM, `Worker.Shutdown` stops claiming and waits for the
  sends in flight within `server.shutdown_grace`, beside the HTTP drain. A send the grace cuts
  short is recorded as `canceled` and retried at once with the same key. A claim left unfinished
  expires and is taken over.
- **Postgres failures.** If the finalise transaction fails, the claim expires. The next claimer
  marks the row `unknown` and resends with the same key.
- **The finalise budget (#716).** A send starts only with `3T` left before the local deadline, so
  its finalise has at least `2T` of the claim left. The finalise runs until the local deadline
  minus 1 s (2 s inside the claim of `3T + 10 s`), so a commit slowed by a loaded database still
  lands within the claim: no `in_flight` row is left for the next claimer to mark `unknown` and
  resend (about 40 s later at the default timeout). A finalise on that claim-length deadline that
  is still open when it passes is cancelled and rolled back, so it never commits after the claim;
  the claim then expires and the next claimer marks the attempt `unknown` (`lost`) and resends, as
  for a crash. The budget is never shorter than 5 s, the old flat budget: a finalise that starts
  within 5 s of that deadline, or after the claim has expired (a paused worker), gets 5 s from its
  start, as before #716. Such a finalise can commit after the claim has expired on the database
  clock: it always records its own attempt row, and it still decides the job while its claim
  token matches (no other worker has reclaimed the job); after a reclaim its job update matches
  no row ([ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md) §3, late
  results). The attempt states, the idempotency key and the fencing are unchanged. A finalise that
  ran to the claim's deadline, took more than 5 s and decided the job under its own token logs
  `alerting_delivery_finalise_slow` and counts `dash_alerting_delivery_finalise_extended_total`;
  a late result that only updates its own attempt row, or a finalise on the 5 s floor, is not
  counted.
- **Health counts.** `DeliveryOutcomeCounts(cp, since)` counts a contact point's rows by status,
  `in_flight` excluded. `expired` decision rows count with the failures; the health badge and the
  meta-alert read them (T16 §4.9 row 13). `ContactPointHealth` adds the refusal reason
  ([refusals](#refusals)).
- **Pruning.** `serve`'s 24 h maintenance run deletes finished jobs older than
  `alerting.delivery.keep_done`, at most 10 000 per organisation and run. Attempt rows stay for
  the organisation's `alert_history` retention (13 months by default,
  [retention classes](retention.md)).

## Metrics

They are registered on `serve`'s Prometheus registry and served on the [admin listener](alerting-status.md#the-admin-listener).
The job backlog gauges (`dash_alerting_delivery_jobs_pending`, `dash_alerting_delivery_oldest_due_seconds`, and `dash_alerting_delivery_after_mute_…` for the messages after a silence)
are measured on every process by the [backlog refresher](alerting-status.md#the-backlog-gauges),
also with delivery disabled.

| Metric | Type and labels |
|---|---|
| `dash_alerting_delivery_attempts_total` | counter; `integration`, `outcome` = `delivered`, `retrying`, `rate_limited`, `failed`, `unknown`, `expired`, `test`. `unknown` has an empty `integration` |
| `dash_alerting_delivery_duration_seconds` | histogram 0.05–30 s; `integration` |
| `dash_alerting_delivery_in_flight` | gauge |
| `dash_alerting_delivery_claims_expired_total` | counter; `marked` = `true`, `false` |
| `dash_alerting_delivery_finalise_extended_total` | counter; finalises after a send that took more than 5 s and decided the job under their own claim, with a deadline within it (#716): each one a lost resend the old 5 s budget would have caused. Late results that only update their attempt row are not counted |
| `dash_egress_denied_total` | counter; `reason` = `mode`, `scheme`, `host`, `denied_cidr`, `cluster_cidr` |
| `dash_alerting_email_thread_invalid_total` | counter; an email whose payload `thread` was malformed, sent without `In-Reply-To` ([email](email.md#threading)) |
| `dash_alerting_send_held_total` | counter; `kind`: attempts held for the send log's next token (#633) |
| `dash_alerting_delivery_superseded_total` | counter; `kind` = `job`, `digest_member`: owner-of-origin work refused at the send gate (#703); `newer`: a message a newer one of its group overtook ([order](#order), #754, #772) |
| `dash_alerting_new_lookup_failed_total` | counter; lookups of a message's [new alerts](#new-alerts) that failed or took over 1 s: each message was sent without the marks (#783) |
| `dash_alerting_oauth2_token_requests_total` | counter; `outcome` = `ok`, `token_expired`, `refused` (an egress refusal), `failed`: webhook OAuth2 token requests (#602) |
| `dash_alerting_oauth2_token_cache_hits_total` | counter; access tokens served from the per-process cache (#602) |

`dash_alerting_delivery_attempts_total{outcome="not_sent"}` counts the attempts closed `not_sent`
(#602); a job ended by a token failure counts as `failed` or `expired`.

## Logs

| Message | Level | Fields |
|---|---|---|
| `alerting_delivery_failed` | warn | `org`, `contact_point` (uid), `kind`, `attempt`, `code`, `class`, `error` (`SendError.Error()` or a fixed message), `content_type` (the class) |
| `alerting_delivery_refused` | warn | `org`, `contact_point` (uid), `integration` (uid), `job`, `attempt`, `reason` (a refusal reason, [above](#refusals)) |
| `alerting_delivery_held` | info | `org`, `job`, `contact_point`, `retry_in`, `gated`; the job's rule is paused |
| `alerting_delivery_superseded` | info | `org`, `job`, `contact_point` (id), `reason`; an owner job refused at the send gate (#703) |
| `alerting_delivery_sent_again` | info | `org`, `job`, `new_job`; a refused message is sent again without the alerts it took over ([order](#order), #790) |
| `alerting_digest_members_superseded` | info | `org`, `job`, `dropped`; a digest's freeze dropped superseded members (#703) |
| `alerting_new_lookup_failed` | warn | `org`, `job`, `error` (Postgres, or the deadline); the message goes out without its [new alerts](#new-alerts) marked (#783) |
| `alerting_delivery_claim_expired` | warn | `org`, `job`, `marked` |
| `alerting_delivery_finalise_slow` | warn | `org`, `job`, `attempt`, `took`; a finalise took more than 5 s and decided the job within its claim (#716) |
| `alerting_delivery_expired` | warn | `org`, `job`, `reason` |
| `alerting_delivery_token_failed` | warn | `org`, `contact_point` (uid), `job`, `kind`, `token_attempt`, `code`, `class`, `reason`, `decision` (`retry`, `failed`, `expired`), `error`; a failed OAuth2 token request (#602) |
| `alerting_delivery_not_sent` | warn | `org`, `contact_point` (uid), `job`, `kind`, `attempt`, `not_sent`, `error`; a marked attempt refused before the wire (#602) |
| `alerting_delivery_token_panic` | error | `org`, `job`, `error`, `frames` |
| `alerting_delivery_send_panic`, `alerting_delivery_panic` | error | `org`, `job`, `error`, `frames` |
| `alerting_delivery_finalise_failed`, `…_mark_failed`, `…_load_failed`, `…_claim_failed` | error, warn | `org`, `job`, `error` (Postgres) |
| `alerting_delivery_listen_failed` | warn | `error`; the worker still polls every `alerting.delivery.poll` |
| `alerting_delivery_orgs_failed` | warn | `error`; the organisation list could not be read |
| `alerting_delivery_prune_failed` | error | `error`; the maintenance run's prune of finished jobs failed (a success logs `delivery jobs pruned` with `deleted`) |
| `alerting_email_thread_invalid` | warn | `org`, `job`; an email job's `thread` was malformed ([email](email.md#threading)) |

URLs, relay hosts, mailboxes, header values, request and response bodies, SMTP reply texts, secrets,
OAuth2 client secrets, access tokens, token answers, client keys and goroutine dumps are never
logged.

## Configuration

| Key | Default | Rule |
|---|---|---|
| `alerting.delivery.workers` | `16` | sends in flight per process, 1 to 256 |
| `alerting.delivery.poll` | `1s` | 200 ms to 10 s, ±20 % jitter |
| `alerting.delivery.keep_done` | `24h` | 1 h to 168 h |
| `alerting.delivery.job_lifetime` | `24h` | 1 h to 168 h; the producer sets `expires_at = now() + job_lifetime` at enqueue |
| `alerting.delivery.egress.cluster_cidrs` | `[]` | see [egress](egress.md) |

## Code layout

| Path | What |
|---|---|
| `server/internal/notify/notifier.go` | `Notifier`, `SecretFields`, `SecretBinder` (a secret bound to part of the settings: email's password and its relay), `DeliveryCtx` (with the render's `Ctx`), `Receipt`, the registry |
| `server/internal/notify/notification.go`, `keys.go`, `model/` | the job payload, `Renderer`, `AlertSelector`, `JobKey` |
| `server/internal/notify/templates/`, `server/internal/gotmpl/` | the [templates](templates.md) |
| `server/internal/notify/worker.go`, `run.go` | the claim loop, the drain, one job's run |
| `server/internal/notify/newalerts.go` | `markNew`: which alerts of a message are [new](#new-alerts), before its body is frozen |
| `server/internal/notify/token.go`, `oauth2cc/` | credential requests (the token step, `TokenFail`/`TokenRetry`, `not_sent`) and the OAuth2 token cache (#602) |
| `server/internal/notify/classify.go`, `backoff.go`, `ctype.go` | classification, `Retry-After`, backoff, content type class |
| `server/internal/notify/metrics.go` | the metrics |
| `server/internal/notify/webhook/`, `slack/`, `email/`, `push/`, `teams/`, `pagerduty/`, `incidentio/`, `jira/` | the [webhook](webhook.md), [Slack](slack.md), [email](email.md), [push](push.md), [Teams](teams.md), [PagerDuty](pagerduty.md), [incident.io](incidentio.md) and [Jira](jira.md) integrations |
| `server/internal/notify/ticketed.go`, `ticket/` | the ticket at the mark and in the finalise; the flow over a vendor's calls ([tickets](tickets.md)) |
| `server/internal/notify/webpush/` | the Web Push encryption and VAPID signing ([push](push.md#sending)) |
| `server/internal/notify/pushstate.go`, `orgkey.go` | the push steps of a run (organisation secrets, the gone check, the send sequence, the outcome); `EnsureOrgSecret` |
| `server/internal/notify/form/` | the settings helpers they share (secret fields, the validator, URL and PEM checks, the shape checker) |
| `server/internal/notify/notifytest/` | itest seeding, and `SMTPServer`, a scripted relay (also without the `itest` tag) |
| `server/internal/redact/` | the redaction policy: floor, document, loader, service ([redaction](redaction.md)) |
| `server/internal/store/delivery.go`, `server/queries/delivery.sql` | the statements |

## Tests

The unit tests cover backoff, `Retry-After`, the classification of every HTTP row and every secret
store class, and the content type class. The itests (`make itest`, PostgreSQL 15 and 16) use the
real secret store with a KEK file, `httptest` receivers and captured logs.

- `itest:delivery-attempt-record` is `TestDeliveryRetriesThenDelivers`.
- `itest:delivery-claim-expiry` is `TestDeliveryClaimExpiryResends`.
- `TestDeliveryEgressRefusalReason` (#615): a webhook whose host resolves to a denied address,
  then to a cluster CIDR, records the reason on the row, logs it with the uids, shows it as the
  health reason, and leaves no URL, host or address in the rows or logs;
  `TestContactPointHealthReasonClears` the reason cleared by a later delivery;
  `TestWebhookRedirectNotFollowed` the `redirect` reason.
- `TestDeliveryHeldWhilePaused` (#616): a rate-limited notification whose retry falls due after its
  rule is paused sends nothing while paused and is delivered once after the resume.
  `TestPauseSerialisesWithMark` the commit order of a pause and an in-flight mark, both ways;
  `TestPausedJobUntilExpiry` a held job pending to its `expires_at` (4 s lifetime, 10 s recheck),
  and one woken by the resume; `TestHeldJobExpiryOnDatabaseClock` a claim whose connection is delayed longer than half the
  lifetime; `TestResumeWakesIdleWorker` an idle worker (10 s poll) woken by a resume, also for a held job
  already due.
- [New alerts](#new-alerts) (#783): `TestNewInDigestAfterStateChange`, `TestNewLookupFailure` (the history locked: sent within the lookup's second,
  unmarked), `TestNewLookupBlocksNoOther` (a held lookup delays its own message only),
  `TestNewMarksAfterRerun` (a contact point saved during the load) and, in `internal/store`,
  `TestToldAlerts` and `TestToldAlertsPlan` (2,000 alerts over 30 days of history: read by index), and for
  [tickets](tickets.md#news) `TestToldInGroup` and `TestToldInGroupPlan`; through the
  dispatcher `internal/alerting/dispatch/newalert_itest_test.go`; against the preview `TestPreviewSentNew`.
- [Order](#order) (#772) is `itest:delivery-order`: `internal/store/order_itest_test.go` (the claim),
  `internal/notify/order_itest_test.go` (the worker) and `internal/alerting/dispatch/order_itest_test.go` (from the
  dispatcher to the receivers).
- Others cover stale sends, fenced marks, crashes before and after the mark, expiry, frozen
  bodies, redirects, every send error class, echoed secrets, panics, redaction and the drain.
- `itest:slack-delivery` is `TestSlackDelivery`; `itest:email-delivery` is `TestEmailDelivery`
  (#574). `TestEmailTLSTransient`, `TestEmailUnknownOutcomeSameMessageID`, `TestEmailRefusals`,
  `TestEmailTitleInjection`, `TestKindEditBetweenAttempts` and `TestKindBackfillUIDReuse` cover
  TLS failures, resends with one `Message-ID`, SMTP refusals, header injection and the kind
  binding.
- `itest:teams-delivery` is `TestTeamsDelivery` (#755).
- `itest:push-delivery`, `itest:push-gone`, `itest:push-gone-races` and `itest:push-topic`
  (`push_itest_test.go`, #662): [push](push.md#tests). A digest's first member sent alone is
  rendered under its own group's id (`TestPushDigestTags`).
- `itest:owner-send-gate` (#703, `internal/alerting/dispatch/owner_gate_itest_test.go`, the
  dispatcher and a worker together): `TestGateRetryBeforePass`, `TestGateExpiredAndLiveClaims`,
  `TestGateRace` (the owner change waits for a mark holding the lineage; or refuses the job),
  `TestGateDigestMixed`, `TestGateDigestPauseRules`, `TestGateDigestOnlySuperseded`,
  `TestGatePrunedNflog`, `TestDigestAppendAfterSupersede`, `TestGateExpiresDuringRoll` and
  `TestGateFreezeConcurrent` (50 rounds of freezes racing owner changes: no deadlock); the
  trigger's `TestGateOwnerTrigger` (`internal/store`); `TestGateHeldDigestOldResume` and
  `TestOwnerMixedVersion` under `make itest-old-binary`.
- `itest:template-delivery` (`templates_itest_test.go`) covers overrides, the fallback flag on the
  job and its rows, frozen and schema-14 bodies, the `[TEST]` marker, `maxAlerts` before
  rendering, the 4 MiB rounds and the checked replacement.

Test hooks (`export_test.go`) end a run at four points without finalising, to simulate a crash.
`HookInfo.FinaliseDeadline` is the deadline of the run's finalise, set before its transaction:
`TestDeliveryFinaliseBudget` (`claim_itest_test.go`, #716) holds the finalise inside its
transaction past 5 s within the claim (it commits, no resend, the extended counter is 1) and until
Postgres reports the claim expired (refused; the next claim marks it `unknown`, `lost`, and
resends the same key and body), and holds a run after its send until Postgres reports the claim
expired, before any reclaim (its finalise runs on the 5 s floor, its token still matches, so it
decides the job as before #716: one request, not counted as extended). `TestFinaliseDeadline`
checks the deadline arithmetic.

## Jobs of a routed decision (#575)

A routed decision can carry, as firing, a member whose rule is paused (a held member, H): it is
listed so the receiver keeps seeing it, not because it notifies. Its alert has an empty `ruleId`
and its rule in `heldRuleId`, and the payload's `pauseCheckRules` lists the rules of the eligible
alerts it carries. This release's worker pause-checks `pauseCheckRules`; a worker of the previous
release pause-checks every non-empty `ruleId`, which is the same set, so either release sends the
job once and holds it when one of those rules pauses (`TestHeldPayloadOldBinary`). Neither field is
in a rendered body, so bodies do not change; a body rendered by the previous release during an
upgrade sees the held member's rule id empty only in the payload, which it never shows.
