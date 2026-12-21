# ADR-0085: A webhook's OAuth2 token request is a credential request, recorded on the job, not a delivery send

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) §3 (recovery) and §5 (the attempt budget), for credential requests only; [T16](../technical/T16-alert-evaluator.md) §4.9, T16-014; [T11](../technical/T11-postgres-schema.md) §4.6 |
| **Applies** | [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (claims, marks, stored bodies), [ADR-0015](0015-go-bff.md) (the Go BFF), [ADR-0012](0012-derived-state-in-postgres.md) (state in Postgres) |
| **Source** | #602 (part A: client certificates and OAuth2 client credentials); its plan reviews r1 to r6 |
| **See** | [07](../product/07-alerting.md) ALR-055; [T18](../technical/T18-security.md) T18-021, T18-030; [T05](../technical/T05-testing-and-performance.md) §7.1 `itest:webhook-oauth2` |

## Context

ADR-0074 governs requests that carry a notification. A webhook with OAuth2 client credentials
must first obtain an access token. That request carries no notification content and cannot
deliver or duplicate one.

## Decision

1. A token request is a *credential request*, not a delivery send. It has no send mark and no
   `notification_deliveries` row. A failed one is recorded on the job row (`token_attempts`, the
   last status, class and reason) together with the retry or fail decision and the next due time.
   All of this goes in one transaction fenced by the claim token. A result whose fence no longer
   holds is discarded.
2. A crash during or after a credential request leaves nothing to reconcile. The next claim
   requests again. This holds for test jobs too, since no receiver send happened.
3. Receiver attempts keep ADR-0074 §5's budget, less known-unsent marks
   (`attempt − lost_resends − not_sent_attempts < max_attempts`). Credential failures have their
   own cap, `max_token_attempts` (default `max_attempts`), and the job's lifetime. Exhausting the
   cap ends the job `failed` (class `oauth2_token`). While a receiver outcome is unresolved
   (`receiver_unknown`: set when a receiver mark is lost, cleared only by a known receiver outcome,
   never by `not_sent`), only a delivery, a permanent error or the lifetime ends the job.
4. An access token is used only with ≥ 30 s left before the receiver mark. If less than the wire
   margin is left when the request would be written, the send is refused. The attempt row records
   `not_sent`, which means known unsent. It is counted in `not_sent_attempts`, not in
   `lost_resends` or against `max_attempts`, and the next attempt requests a new token.

## Consequences

Credential failures are visible on the job and in metrics, not in attempt history. A token
endpoint outage cannot spend the receiver budget. History has one row per receiver request, plus a
`not_sent` row for each marked attempt refused before sending.

## Alternatives considered

- **Token requests as marked sends** (a `kind` on the attempt row, counted in `attempt`): four
  plan reviews showed that ADR-0074's resend rules do not fit credentials. A lost token mark would
  be resent as an unknown outcome without a cap, and token failures would spend the receiver
  budget.
- **A Postgres token cache:** one write per refresh, while at most one request per identity and
  token lifetime suffices at 2,000 rules; tokens would also be stored.
