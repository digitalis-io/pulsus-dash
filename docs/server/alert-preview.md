# Notification preview

`POST /api/dash/v1/alerting/preview` shows what a rule's firing would send, per contact point and
integration. The delivery worker's own code renders it, under the organisation's redaction policy,
in one read-only snapshot. The rule editor's **Preview notification** drawer reads this route (see
[the client's alerts page](../client/alerts.md#notification-preview)).

Nothing is stored, sent, claimed or audited. No secret is created. The only secret the preview
reads is the organisation's group key, and only when it already exists.

Implements [ALR-013, ALR-064 (preview against real past alerts), ALR-067 and
ALR-099](../../designs/product/07-alerting.md), per
[T16 §4.11 and §5.1](../../designs/technical/T16-alert-evaluator.md), with
[ADR-0015](../../designs/adr/0015-go-bff.md) and
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md) (stored bodies, the
render a past job is compared with).

## The request

```json
{
  "rule": { "uid": "checkout-5xx" },
  "firing": { "backtest": { "labels": { "instance": "a" }, "startMs": 1767225000000 } },
  "contactPoint": null,
  "integration": null
}
```

The body is at most 256 KiB, read strictly: an unknown, repeated or mistyped member is a 400 at its
pointer.

### `rule`

`rule` names the rule in one of three forms:

| Form | Members | Checks |
|---|---|---|
| Saved | `uid` alone | Read as `getAlertRule` reads it: unknown or unreadable (T16-036) is 404 at `/rule/uid`. Any other member is 400 `field.unexpected`. |
| New draft | `draft` with `ownerTeam`, `title`, `severity` and optionally `labels`, `annotations`, `notify` | `draft` is an `AlertRulePreviewDraft`, checked by `ParsePreview` (fields at `/rule/draft…`). `ownerTeam` (1–128 B), `title` (1–200 B) and `severity` (`SEV1`–`SEV4`) are required (`/rule/<member> field.required`). `labels` takes at most 64 entries, `annotations` at most 16 of at most 16 KiB. The caller needs `alert.rule.write` on `ownerTeam`: else 403 with `request_access {owner_team}`. |
| Edited saved rule | `uid` and a draft with its members | Both checks; the draft renders under the saved rule's id and uid. |

A draft renders and routes with its own members: title, severity, labels, annotations and notify.
It never uses `ParsePreview`'s placeholders. The draft itself is only checked: its queries are not
run.

### `firing`

`firing` has exactly one member:

- **`backtest`**: `{labels, startMs}`, a series' own labels (at most 64) and the firing's start.
  The labels as the evaluator stores them are the series' with the rule's labels over them (the
  rule's win). As the dispatcher routes them, they also have `alertname`, `pulsus_rule_uid`,
  `alertstate`, `pulsus_state` and `severity` (unless set).
- **`job`**: a past notification job of the saved rule (from
  `GET …/rules/{uid}/notifications`). The rule must be `{uid}` alone. A draft or a draft member
  beside a job is 400 `preview.draft.jobFrozen` (at `/rule/draft` or `/rule/<member>`); a job
  without `uid` is 400 `/firing/job preview.firing.needsRule`. A past job renders the alerts it
  carried as they were sent, through the current templates: unsaved rule edits never apply to it.

### `contactPoint` and `integration`

- `contactPoint` (backtest only): send to this contact point instead of routing, with the first
  match's group fields. It is unknown: 404 at `/contactPoint`. A job's must be absent, `null` or its
  own; anything else is 400 `preview.contactPoint.jobFixed`.
- `integration`: `{contactPoint, uid}`, one integration only (the fetch of a deferred entry).
  Integration uids are unique within a contact point only, so the pair names one everywhere. The
  pair must be eligible in this preview's own snapshot, else 400
  `/integration preview.integration.notEligible`. Eligible means: an integration of a routed (or
  given) contact point; for a job, of its contact point; for a digest job, its own integration.

## The render path

The service (`server/internal/alerting/preview`) runs in one `REPEATABLE READ, READ ONLY`
transaction:

1. The organisation's redaction policy (`redact.Loader.PolicyFor`). An unusable policy is 503
   `redaction_policy_failed`.
2. **Backtest**: `policy.Service.SimulateTx` routes the labels through the routed version. Each
   match's receiver is a target; a missing receiver is a target without a contact point.
   `dispatch.PreviewNotification` builds the payload as a flush would (`buildPayload`, status
   `firing`, reason `first`). At version 0 it uses the interim route's group of the rule; after
   that, the match's group key, route and group labels. Its labels hash is the evaluator's
   (`hash8(keyhash.Labels(series))`).
3. **Job**: `DeliveryJobForPreview` reads the job's payload, idempotency key, body size and
   `body_hash`, never the body. The job must be the organisation's, a notification job with a
   frozen body and a log row, carrying an alert of the rule; anything else is 404 at `/firing/job`.
   The preview renders the payload for the job's own contact point only.
4. `notify.Previewer.Render` reads the contact point and the template library as the worker's
   `loadRender` does. For each integration (or the one asked for) it runs the worker's
   `job.render` over an in-memory job.

**New alerts (#783).** A past job renders with the marks that the worker stored in its payload when it
froze the body ([new alerts](alert-delivery.md#new-alerts)), so the title, the order of the lists and a
webhook's `new` are those of the message that was sent, however much was delivered since. They are the
sending integration's marks, and the contact point's other integrations render with them too, although
one of them may have been told more or less. A backtested firing has no marks: `.New` is false. While an
upgrade is in progress a server of the earlier release ignores the marks, so its preview can say that a
marked message differs from what was sent.

The integration that sent a past job renders with that job's idempotency key; the others with
`SHA-256("pulsus-dash preview v1\0" ‖ org ‖ job ‖ first fingerprint ‖ startMs ‖ index)`. The
group id is the organisation's HMAC when its group key exists. Otherwise it is 64 zeros and
`groupIdPlaceholder` is true. The push's render time and the email's `Date` are the preview's
clock, so a past email or push body differs from the stored one by its date alone.

Every render has the worker's 2 s template deadline. The whole preview has 30 s. Silences and
maintenance do not apply.

### Statuses

| Status | When | Payload |
|---|---|---|
| `rendered` | The body was built. | `payload`, `size`, `sha256` |
| `too_large` | The body is over 4 MiB (the worker's `maxBody`, which it would fail as a render failure); or, with reason `response_budget`, the entry alone does not fit the answer. | `size`, `sha256`, no payload |
| `deferred` | The answer reached its budget before this entry. | none; fetch it with `integration` |
| `withheld` | The notification carries alerts of rules the caller cannot read (`RuleID`, or `HeldRuleID` for a held member). `withheld` counts them. | none, and no size or hash |
| `as_sent` | A digest whose sent members cannot be recovered (below). Reason `split_digest_rerender_unavailable`, `members`, `stored` size and hash. | never a stored body |
| `failed` | Reason `redaction_failed` (the policy failed, or a test marker), `render_failed`, `digest_no_longer_fits`, `push_link_unavailable` or `push_link_redacted`. | none |
| `disabled`, `unsupported`, `settings_invalid` | The integration is disabled, of a kind this server does not send, or its settings do not validate. | none |

The integration that sent a past job is `sent: true`, with `stored: {size, sha256, matches}`.
`matches` is true when the preview's body hash is the stored `body_hash`. The stored bytes are
never returned.

### Digests

A digest job stores no packed count, so the preview recovers it from the job's frozen members
(`JobFrozenAlerts`, the `alert_notifications` rows at the job's log time):

1. `F` is the set of frozen `(rule ‖ labels hash, startsAt, sent_as)`.
2. For every `k` in `1..n`, `A_k` is the set of (key, start, status) of the deduplicated alerts of
   members `1..k`, as the freeze deduplicates them.
3. Exactly one `k` with `A_k = F` is the prefix. The digest's members and keys are cut to it before
   anything renders or is read-checked; only the job's own integration renders.
4. No such `k`, several, or an alert without a key: `as_sent`, with `withheld` counted over every
   member.

The prefix renders with `packDigest(…, fixed = k)`:

- `k = 1` runs the worker's member-1 logic (alone when it does not fit composed).
- `k ≥ 2` needs the cheap bound `prefixFits` (no selection drops an alert; the composed text is at
  most 256 KiB and the HTML 1 MiB) and the notifier's render of all `k`. Either failing is `failed`
  `digest_no_longer_fits`: a preview never re-packs fewer members.

Members after the prefix are never rendered. The short form of a refused digest (#806, `digest.short`) renders only when `F` is the
set of all its members, through `renderShort`; otherwise it is `as_sent`. Its body names a part of the alerts, so a shorter prefix
that matches `F` is not what was sent.

### Template errors

Each override that fell back to its default is an entry of `errors` (at most 8):
`{template: title|text, code, line, col, message}`. `message` is the code's fixed text
(`gotmpl.Message`, for example "template execution failed") passed through the policy; when the
policy fails on it, the entry keeps `template` and `code` only. The template source and its
80-byte context are never returned.

## Bounds

- A payload is at most 4 MiB.
- At most 16 targets and 32 integrations; past them `truncated` is true.
- The serialized answer is at most 16 MiB. The handler encodes the envelope, then each entry in
  order while the bytes so far, the entry and 512 B for each entry after it fit. The rest are
  `deferred` stubs; an entry too big even alone is `too_large` `response_budget`.

A **deferred fetch** is the same request with `integration` set. It is a new preview in its own
snapshot: permissions, routing, templates and policy are all read again, and it has its own
`renderedAt`. Nothing binds it to the first answer.

## The answer

```json
{
  "renderedAt": 1767227400000,
  "identity": "saved",
  "notify": true,
  "source": "backtest",
  "status": "firing",
  "alerts": 1,
  "policyVersion": 1,
  "groupIdPlaceholder": false,
  "truncated": false,
  "targets": [
    {
      "routeId": "r1",
      "routePath": ["root", "r1"],
      "contactPoint": { "uid": "payments", "name": "Payments" },
      "integrations": [
        {
          "uid": "s1", "kind": "slack", "status": "rendered", "reason": null, "sent": false,
          "withheld": 0, "members": null, "fallback": null, "stored": null, "errors": [],
          "kept": 1, "truncated": 0, "size": 412, "sha256": "…",
          "payload": { "kind": "slack", "raw": "{\"text\":\"● Firing (1): checkout 5xx · SEV2\",…}" }
        }
      ]
    }
  ]
}
```

`payload.raw` is the exact body: for push it is base64 of the envelope. Email adds
`view: {from, to, cc, subject, text, html}`, read back from the stored body by `email.View`. Push
adds `view: {body, url, sev, test, resolved}`. The answer has `Cache-Control: no-store`.

## Errors

| Case | Status | Pointer, key or hint |
|---|---|---|
| Shape, or a draft `ParsePreview` refuses | 400 | the member's pointer and `field.*`; `/rule/draft…` |
| A job without `rule.uid` | 400 | `/firing/job preview.firing.needsRule` |
| A job with a draft or a draft member | 400 | `/rule/draft` or `/rule/<member>` `preview.draft.jobFrozen` |
| A job with another contact point | 400 | `/contactPoint preview.contactPoint.jobFixed` |
| A draft without its owner team, title or severity, or a member out of bounds | 400 | `/rule/<member>` |
| An integration pair not eligible in this snapshot | 400 | `/integration preview.integration.notEligible` |
| The draft's owner team is not writable | 403 | `request_access {owner_team}` |
| An unknown or unreadable rule | 404 | `/rule/uid` |
| An unknown job, another organisation's or rule's, a test job, a body never frozen | 404 | `/firing/job` |
| A pruned job whose log row is kept; its contact point deleted | 404 | `/firing/job`, hint `notification_expired`; `contact_point_deleted` |
| An unknown `contactPoint` | 404 | `/contactPoint` |
| An unusable redaction policy; a store failure | 503 | hint `redaction_policy_failed`; `store_unavailable` |

A past job can be previewed while it is kept: for `alerting.delivery.keep_done` after it finished
(see [operating alerting](../operations/alerting.md)).

## Code layout

| Path | What it holds |
|---|---|
| `server/internal/gateway/alertpreview.go` | The route: the strict request, the rule (saved or draft), the 16 MiB encoder |
| `server/internal/alerting/preview/service.go` | The snapshot, routing, jobs, digest recovery, withheld counts |
| `server/internal/notify/preview.go` | `Previewer`: the worker's render without a queue |
| `server/internal/alerting/dispatch/preview.go` | `PreviewNotification`: a backtested firing's payload |
| `server/internal/notify/email/view.go` | `View`: a stored email body read back |

## Tests

`server/internal/alerting/preview/preview_itest_test.go` (`itest:notification-preview-parity`, PG 15
and 16) covers the following:

- Parity with the stored body.
- Rendering past jobs now.
- Redaction.
- Routing and the one snapshot.
- Digest prefixes, duplicates, limits and remainders.
- Withheld and `as_sent`.
- The size and answer budgets.
- Deferred fetches.
- Drafts' members.
- Diagnostics.
- Tenancy.

The size tests reach bodies past the limits through test notifiers that pad a body: the email
message itself stays within its own 4 MiB limit. `server/internal/gateway/alertpreview_test.go`
holds the request and authorisation checks.
