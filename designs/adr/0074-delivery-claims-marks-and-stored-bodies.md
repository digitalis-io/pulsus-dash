# ADR-0074: Delivery claims, send marks and stored bodies

| | |
|---|---|
| **Status** | Accepted (2026-12-03) |
| **Amends** | [ADR-0073](0073-leader-elected-alert-evaluation.md) §4 (the delivery guarantee and the delivery claims); [T16](../technical/T16-alert-evaluator.md) T16-014, T16-016, T16-038 and §4.9; [T11](../technical/T11-postgres-schema.md) §4.6 and §4.13.2 |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md) (delivery state in Postgres), [ADR-0015](0015-go-bff.md) (Go BFF) |
| **Source** | #572 (the delivery engine and the generic webhook); its plan reviews (lost final attempt, pre-send crashes spending the budget, duplicate rows for one attempt, re-rendered bodies, `Retry-After` beyond the claim) |
| **See** | [07](../product/07-alerting.md) ALR-055, ALR-060, ALR-068; [T18](../technical/T18-security.md) T18-021, T18-024 |

## Context

ADR-0073 §4 promises that each notification is enqueued exactly once and sent at least once. It
also sets delivery claims to `timeout + 10 s`, and says a worker finalises only with its claim
token. Building the engine shows that this promise cannot hold as written:

- A worker that crashes after its request left, or a claim that expires mid-send, leaves the
  outcome unknown. Under a fixed attempt budget, a run of such losses can end a notification
  `failed` although no request was ever confirmed. Under a budget charged per claim, crashes
  *before* the send spend it too.
- A paused worker can wake after another worker took the job over and still send. If the body is
  rendered per attempt, one idempotency key can carry two different bodies, and receivers that
  dedupe on the key keep the wrong one.
- Without a durable record of a send's start, the takeover worker cannot tell a crash before the
  send (costless) from one after it (a possible duplicate). If both workers write attempt rows, one
  HTTP attempt can appear twice.
- "At least once" has no upper bound in time. A receiver answering `Retry-After: 86400`, or an
  endpoint down for days, keeps a job pending for ever.

## Decision

### 1. The guarantee

**Each notification is enqueued exactly once and sent at least once within its delivery lifetime
(default 24 h); a notification that cannot be sent within it ends `expired` and raises the
contact-point health signal.**

`delivery_jobs.expires_at` is set at enqueue (`alerting.delivery.job_lifetime`, 1 to 168 h). An
`expired` job writes a decision row (attempt 0, status `expired`), which the health counts include
with the failures.

### 2. Claims

- **Per organisation.** Workers run on every process and list organisation ids through one gated
  definer, `alerting_org_ids()`. They then claim inside an organisation-bound transaction under
  RLS with `FOR UPDATE SKIP LOCKED`. No function claims across organisations.
- **Length.** A claim lasts `3 · timeout + 10 s` and increments `claim_token`.
- **Pre-send check.** A worker sends only while at least `3 · timeout` remain before its local
  deadline, which sits 1 s inside the claim. That leaves at least `2 · timeout` after the send for
  the finalise.

### 3. The send mark

Before each send, the worker commits a send mark in one transaction fenced by its claim token:
`attempt = attempt + 1` on the job row, and an `in_flight` attempt row with that number. If the
token no longer matches, nothing is written and nothing is sent.

- **A crash before the mark costs nothing.** The next claim finds no mark and sends at once, with
  no attempt charged.
- **A crash after the mark is an unknown outcome.** The next claimer turns the `in_flight` row
  into `unknown` (class `lost`) in its claim transaction and counts one `lost_resends`. It then
  retries under the normal backoff (`k = attempt`), with the same key and body.
  - Unknown outcomes never count against `max_attempts`: the budget applies to
    `attempt − lost_resends`.
  - There is no cap. A notification is never ended `failed` for an unknown outcome; only a
    delivery, a permanent error or the lifetime ends it.
  - A `test` job is not resent after an unknown outcome. It ends `failed` with
    `test outcome unknown`.
- **A decision survives the claimant.** The conversion also sets `delivery_jobs.unknown_pending`
  in the claim transaction. If the claimant dies before deciding, the next claimant finds the flag
  and makes the same decision (resend under the backoff, or fail a `test` job); every finaliser
  clears it. `lost_resends` is counted once, at the conversion.
- **One HTTP send per mark.** The request body is not replayable by the HTTP transport, so a
  failure on a reused connection is never resent below the mark; a body that fails mid-read keeps
  the status and headers already received.
- **One lock order.** The claim locks the job row and then converts its attempt row; a finalise
  locks the job row before it updates its attempt row, so a late finalise and a reclaim never
  deadlock (an aborted finalise is retried with its result).
- **One row per HTTP attempt.** The attempt number is incremented under the job row's lock in the
  statement that writes the mark, so `(job_id, attempt)` is unique by construction. The partitioned
  table cannot carry that unique index.
- **Late results.** A paused worker's late result updates its own row (`in_flight` or `unknown`).
  `pulsus_app` may update only the outcome columns of attempt rows. The job's own update by that
  worker matches no row, because the token has moved on.

### 4. Stored bodies

The body is rendered once, on the first claim, through the organisation's redaction policy
(T16-019, fail closed). It is stored in `delivery_jobs.body` with its SHA-256 and sent
byte-identical on every retry and resend. A paused worker that sends after takeover sends the same
key and the same bytes, so a receiver that honours the key dedupes.

**One exception (#806): the short form of a refused digest**, and since [ADR-0098](0098-silences-are-decided-at-the-deadline.md) §4 a digest of messages after a silence. It stands for up to 100 groups, and may wait hours for a send token or
a retry. When newer messages made a part of it old, its body is made anew from the rest, under the same key, also after an
attempt. Sent as stored, it could say that an alert fires after its end was told; dropped, it would cost the news of
all the other groups. A receiver that already has the first body ignores the second, and one that has not gets the newer
one. Both say the same of the groups that are in both. When nothing newer is found, the stored body is sent.

### 5. Retries within the lifetime

- **Retryable outcomes.** A known retryable outcome retries while
  `attempt − lost_resends < max_attempts`, where `max_attempts = retries + 1` (default 5 retries).
  The wait is `max(Retry-After, full-jitter backoff)`, and `Retry-After` is never shortened.
- **Beyond the lifetime.** If a wait would pass `expires_at`, the job ends `expired` with
  `retry-after beyond delivery lifetime`.
- **Late claims.** A job claimed after `expires_at` ends `expired` with
  `not sent within delivery lifetime`.

## Consequences

- **Bounded and observable.** "At least once" is bounded in time, and every notification that does
  not leave becomes a counted `expired` row, never a silent drop.
- **Crash costs.** Crash loops before the send cost nothing; crash loops after it cost only
  resends with one key.
- **Duplicates.** A receiver that ignores the key can see a duplicate after an unknown outcome or
  a stale send. T16 §4.9 documents this residual risk per endpoint.
- **Claim length.** Claims are three times longer than under ADR-0073 §4. A crashed worker's job
  waits up to `3 · timeout + 10 s` (40 s at the default timeout) before takeover.
- **Storage.** A job stores its body (at most 4 MiB). Finished jobs are pruned after
  `alerting.delivery.keep_done`; attempt rows stay for the `alert_history` retention.

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| A cross-organisation claim function | It would hand any `pulsus_app` connection every tenant's payloads |
| Per-job advisory locks | No fencing, and unsafe behind transaction poolers (ADR-0073 §1) |
| Rendering per attempt | One key could carry different bytes after a takeover |
| A cap on unknown-outcome resends | A job could end `failed` without any request having left, breaking the guarantee |
| Inserting a second row for a lost attempt | One HTTP attempt would appear twice in history and health |
| Clamping `Retry-After` to the claim | It would hammer a receiver that asked for patience; the lifetime bounds the wait instead |
