# Push links: the compact Alert Lens link

A push notification has room for only a few words, so it carries a short link into the Alert Lens
instead of the full `lensLink`: `<base>/a/<rule uid>/<fingerprint>/<from>.<to>`. This page covers
the link's format and fixed window, its budget, the two pushes that link the rules page instead,
and the `GET /a/{uid}/{fp}/{win}` route that turns it into the Alert Lens address (#630 part A).
How the push itself is composed is in [Notification templates](templates.md#the-push). The push
transport (Web Push, #662 part B) is the [push integration](push.md).

The user's view is [Alerting](../user/alerting.md#push-notifications); the operator's is
[Operating alerting](../operations/alerting.md#serverpublic_url-and-push-links).

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.11, §5.1, T16-019, T16-027 and
T16-036; [07](../../designs/product/07-alerting.md) ALR-065;
[T19](../../designs/technical/T19-deployment.md) T19-002;
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md) (a push is rendered
once into its stored body, so a retry keeps its window).

## The format

```text
https://dash.example.test/a/checkout-errors/00000000000000a1/hjamc.hjap9
└──────── base ─────────┘  └── rule uid ──┘ └─ fingerprint ─┘ └ window ┘
```

| Part | Value | Pattern |
|---|---|---|
| base | `server.public_url` (trimmed of its trailing `/`) | at most 40 characters |
| rule uid | the alert's `pulsus_rule_uid` label | `^[a-z0-9-]{1,40}$` |
| fingerprint | the alert's fingerprint (16 hex of its labels hash) | `^[0-9a-f]{16}$` |
| window | `from.to`: whole minutes since the epoch, lowercase base 36, no leading zero | `^[0-9a-z]{1,6}\.[0-9a-z]{1,6}$` |

**The window is fixed when the push is rendered.**

- `from` is the alert's start − 1 hour, rounded down to the minute (never before the epoch).
- `to` is the alert's end + 15 minutes when it is resolved, or the render time + 15 minutes while it
  is firing, rounded up to the minute.

So a push always opens the moment it was about. When the alert resolves and fires again, the old
push still opens its own window, and the next push carries a new one; no link ever means "now".
The link is stateless: the route reads only the rule, so the cleanup of notification state cannot
break it.

**The codec's range.** Six base-36 digits hold every minute up to `zzzzzz` (2 176 782 335, in the
year 6108). That is the whole range: a window past it is refused when the push is rendered.

**The alert it names.** The lead alert of the notification, the one its default title is named after:
of the firing alerts (of all of them when none fires), one that is new to the receiver before one it
knows (#783), then the one that started first, ties by rule name and then by fingerprint ([the name in the title](templates.md#the-name-in-the-title)). So when a rule joins a group that already
fires, the push opens the alert that caused it.

**Rule-less pushes.** Two pushes have no alert window, and link `<base>/alerts/rules` instead:

- a contact point's **test send** (its payload is the fixed `TEST` notification);
- a **meta notification** of the pipeline watchdog (group key `@meta`,
  [watchdog](alert-watchdog.md)).

Every other push carries the alert's identity and window. When that link cannot be built (no
alert, a uid or fingerprint outside its pattern, no render time, a window past the codec's range),
the push fails; nothing is substituted.

## The budget

A push is at most 178 characters (ALR-065), and a test send spends 7 of them on `[TEST] `. The link
is never cut, so its longest form must leave room for the minimum of every part:

| | Characters |
|---|---|
| Push limit | 178 |
| `[TEST] ` | − 7 |
| The five parts at their minimum (title 8; impact 3 + 8; `⊕` origin 3 + 2 + 8; `Δ` change 3 + 2 + 8; sentence 3 + 8) | − 56 |
| The space before the link | − 1 |
| The longest path: `/a/` + uid 40 + `/` + fingerprint 16 + `/` + 6 + `.` + 6 | − 74 |
| **Longest base** | **40** |

That is why `server.public_url` is at most 40 characters: a longer URL fails start-up with
`config: server.public_url: too long for push links (at most 40 characters); use a shorter URL that
reaches this server` ([operations](../operations/alerting.md#serverpublic_url-and-push-links)).

## The route

`GET /a/{uid}/{fp}/{win}` (`openAlertLink`, permission `alert.rule.read`) answers the phone's tap.

```mermaid
flowchart LR
  T[tap] --> P{path valid?}
  P -- no --> N1[404]
  P -- yes --> S{service?}
  S -- no --> U[503]
  S -- yes --> R[read the rule: caller's organisation, RLS, alert.rule.read]
  R -- unknown, other org, filtered --> N2[404]
  R -- restricted scope --> F[403]
  R -- store error --> U
  R -- ok --> L[302 to the Alert Lens]
```

| Step | Check | Answer |
|---|---|---|
| 1 | The uid, fingerprint and window patterns; each number canonical and in range; `from` ≤ `to` (no I/O) | 404 `not_found` "alert rule not found" |
| 2 | The rule service and the organisation are configured | 503 |
| 3 | The rule read: `GetRule` in the caller's organisation (under RLS, one snapshot), then `alert.rule.read` on the rule as that read saw it | unknown, another organisation's or not readable: the same 404 as step 1; a restricted data scope: 403 `scope_denied`; any other failure: 503 |
| 4 | The redirect | 302, empty body |

The 302's `Location` is relative to the request, so it stays on the server's origin:

```http
HTTP/1.1 302 Found
Location: ../../../alerting/rules/checkout-errors?fp=00000000000000a1&from=1767222000000&to=1767228300000
Cache-Control: no-store
Referrer-Policy: no-referrer
```

`from` and `to` are the window in milliseconds. Only the 302 has a `Location`; every other answer
is the JSON error envelope. No path under `/a/` (including `/a/x` or `/a/x/y`) falls through to the
client document.

**What the route reads.** Only the rule. It never reads an episode, `notify_alerts` or a delivery
row, and it has no clock: the same link answers the same window forever, as long as the rule
exists and the caller may read it.

**Permission.** The route asks the gateway's authoriser (`Deps.Authz`; `authz.Local` until
authentication and roles land, D12) for `alert.rule.read` on the rule as its read saw it (the head's
owner team from the same snapshot), as `GET /api/dash/v1/alerting/rules/{uid}` does, and a rule the
caller cannot read is the unknown rule's 404 ([Authorization](authorization.md)). A link opened in another
organisation reads nothing and answers that 404.

**Stability.** `Parse` accepts exactly the paths `Path` writes. A new link format needs a new
prefix (for example `/a2/`).

## Board links: detach and permissions

A rule's other links, to the board panels it was made on or pinned to, are not push links; they are
`spec.links` ([alert rules API](alert-rules-api.md#links)). Since #530 they follow T16-036 through
the same authoriser ([Authorization](authorization.md)):

- **Detach by a board editor.** `DELETE /api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}`
  removes one link as a new rule version authored by the caller. A caller with write on the rule's
  team, or `board.write` on `{board}`, may detach. A board editor who cannot read the rule detaches
  from their own board only, without `If-Match`, and gets 204 with nothing about the rule; every
  other refusal of such a caller is the unknown rule's 404. The panel list's **Detach** uses this
  route ([detach](authorization.md#detach)).
- **`board.read` on added or changed links.** A create checks `board.read` on every link's board; a
  save only on the links it adds or changes (a new board and panel pair, or other `refs` or
  `source`), so an unchanged link to a board the editor cannot read is kept.
- **Still to come with #579.** Pin (`POST …/rules/{uid}/links`, `alert.rule.write` + `board.read`,
  `board.write` for a new panel), drift (`GET …/links/{board}/{panel}/drift`) and re-sync
  (`POST …/links/{board}/{panel}/resync`, `alert.rule.write` + `board.read`) use the same checks.
  Until then the client pins by saving the spec.

## Code layout

| Path | What |
|---|---|
| `internal/notify/pushlink/` | the codec: `ForAlert`, `Path`, `Parse`, `Location`, `CheckBase` and the budget constants; a leaf (depguard `pushlink-leaf`) |
| `internal/notify/templates/push.go` | the link a push carries (`pushLinkFor`) and the push's composition |
| `internal/gateway/alertlink.go` | the route |
| `internal/gateway/alertrules.go` | `readRule` and the mount |
| `internal/config/validate.go` | the 40-character check of `server.public_url` |

## Tests

| Test | What |
|---|---|
| `TestPushLinkCodec`, `TestPushLinkParseRefuses`, `TestPushLinkBudget` | the codec, the refusals, the budget arithmetic and the range |
| `TestPushLinkChoice` | which alert the link names; the two rule-less pushes; every link failure |
| `TestAlertLinkRoute`, `TestAlertLinkRefire`, `TestAlertLinkDenied`, `TestAlertLinkRefusals` | the redirect, a re-fired alert, the read gate, every refusal without a `Location` |
| `TestDetachRouteUnit`, `itest:rule-link-rbac` | the detach route and the board-link permissions ([Authorization](authorization.md#tests)) |
| `TestAlertLinkItest` | Postgres: the redirect before and after the cleanup of `notify_alerts`; another organisation's 404 |
| `TestPublicURLPushBudget` | the 40-character check |
| `TestHistoryPermissionDeclared` | `openAlertLink` declares `alert.rule.read` and is excluded from server generation |
