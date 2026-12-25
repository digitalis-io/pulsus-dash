# Links in alert messages

Every link in an alert message opens a page of the app, provided that `server.public_url` is the address
that the app is served from, **without a path** (`https://dash.example.test`, not
`https://example.test/dash`): the app has no base path, so a link that starts with one would open no page, and `serve` refuses such a URL (#797). This page lists the links, says how each one
finds its page and its tenant, and then covers the push's compact link in detail.

## The links and the pages they open

| Link | In | Opens |
|---|---|---|
| `<base>/alerting/rules/<uid>?fp&from&to` (`lensLink`) | Slack, email, the texts of the webhook, incident.io and Jira, incident.io's `source_url`, the "Chart" links of Teams and PagerDuty | [the alert's page](#the-alert-that-a-link-opens) |
| `<base>/alerting/rules/<uid>` (`generatorURL`) | the webhook's alerts, the "Rule" links of Teams and PagerDuty | the rule, at the app's default range: the link has no times |
| `<base>/a/<uid>/<fp>/<from>.<to>` | push | the alert's page |
| `<base>/alerts/rules` | a push's test send, a push of the pipeline watchdog | the rule list |
| `<base>` (`externalURL`, `client_url`) | webhook, PagerDuty | the boards |

A test send and a watchdog message of Slack, Teams, email, incident.io and Jira have no link.

**The addresses stay as they are, and the app takes them.** Messages that were sent keep their links,
receivers parse them, and a push has no room for a longer one. So the client's router has a route for
each and replaces it with the page, in place, so Back does not return to it
(`client/src/app/alertLinks.ts`). `alertLinkPage` there is the only place that decides which page a link
to an alert opens.

A template of your own can write a link of its own, without `fp` or with other times. Without `fp` it opens the rule at
its time range.

**The time range.** It counts where a link opens the rule or the history. The links write `from` and `to` in epoch milliseconds and the app's addresses in
ISO, so the redirect converts them. A push link that was damaged
or cut short is refused as the server refuses it ("Page not found"), so it never opens another range; a
damaged full link, whose `from` or `fp` cannot be read, opens the rule. A firing alert's full link ends at `now`, as [`lensLink`](templates.md) writes it; a push's end is fixed.

**The tenant.** The links name none: a rule belongs to the organisation, and each of its tenants
shows it. The app opens, in this order:

1. the tenant that the rule queries (`spec.tenant`), when the reader has it;
2. the reader's default tenant: for a rule without its own, for one that cannot be read, and for the
   rule list.

Both come from the server, so the first visit from a phone works as any other.

**A rule that cannot be opened.** The page says "This alert rule can’t be opened. It was deleted, or you
don’t have access to it.", and links the rule list. The text is the same in both cases and for a
restricted data scope, and shows nothing of the rule (T16-036). When the read failed for another
reason, the page says that the rule could not be read, and has a Retry. The page uses the redirect's read,
failed or not, so the reader waits for it once, and sees "Opening the link…" meanwhile.

## The alert that a link opens

A message is made before the history's address of its alert is known, and its form cannot change, so
the app finds the alert by what every link says: the rule, the fingerprint and the start (its `from` is the start
less 1 hour). It asks the [event list](alert-history-api.md) for `rule`, `fp` and that time, and reads all
pages before it finds none.

| The link's start | Asked for |
|---|---|
| has seconds or milliseconds | that millisecond |
| is a full minute | the whole minute, as a push's start is rounded down to it |

| In the answer | Opens |
|---|---|
| one alert that began then | its page, `/t/<tenant>/alerts/history/<rule>/<instance>/<at>` |
| none, but one that ran then | that one's page. A message can name a start inside the run, as what the dispatcher tells of is not always one run (T16-043) |
| several that began then (in one minute) | the rule's history of that minute, filtered by the labels that they share, with "More than one alert began in the minute of this link. Choose one." |
| none | the rule's history at the link's range, with "The alert of this link wasn’t found. It may be older than the history that is kept, or you may not have access to it." |
| a failure | "The alert of this link could not be read", with **Retry** and **Open the rule** |
| 403, a restricted data scope | the rule's page, which says so |

- **It holds** after the run has ended and after the rule was changed or deleted: the list has the alerts of
  deleted rules, and both forms of the fingerprint. The server answers a deleted rule's `/a/…` with a refusal,
  which a browser gets as the app, and the app then finds the alert.
- **An alert whose rule was paused and resumed, or whose messages are damped,** goes on in messages under its first start.
  When the run that began then is over, the app reads the newest run of the alert (at most 10 pages, for a rule with very many alerts of other series, and 2.5 s). If that one fires now, and its own
  messages still name the link's start as firing (or `toldBefore` does, when nobody was told since), the link
  opens it: whoever is paged lands where the alert can be acknowledged. In any other case, and when this can't be read, the link opens the
  run that began then, whose page says **It alerted again at …** first of all, with a link.
- **It gives nothing away.** An alert that never was, one past retention and one of a rule out of reach get the same text.
- The history's `alertLink` key (`missing`, `several`) is only this notice. Other filters drop it, and Share view leaves it out.

## Push links: the compact link

A push notification has room for only a few words, so it carries a short link into the Alert Lens
instead of the full `lensLink`: `<base>/a/<rule uid>/<fingerprint>/<from>.<to>`. These sections cover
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

So a push always names the moment it was about. When the alert resolves and fires again, the old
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
is a refusal, as is any other path under `/a/` (for example `/a/x` or `/a/x/y`).

**A refusal** keeps its status. For an API client its body is the JSON error envelope. For a browser (a
`GET` or `HEAD` that accepts `text/html`) it is the app's document with `Cache-Control: no-store`: the app
then opens the alert or says that it wasn't found, or shows "Page not
found" for a malformed link. The document is byte for byte the same for every refusal, so it tells an unknown
rule and an unreadable one no more apart than the envelope does. A server without the app's assets always
answers the envelope.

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
| `internal/gateway/alertlink.go` | the route and its refusals |
| `client/src/app/alertLinks.ts` | the alert, the page and the tenant of every link; its routes are in `router.tsx` |
| `client/src/app/AlertLinkFailed.tsx` | the page of a link whose alert could not be read |
| `client/src/pages/alerts/RuleUnavailable.tsx` | the page of a rule that cannot be opened |
| `internal/gateway/alertrules.go` | `readRule` and the mount |
| `internal/config/validate.go` | the 40-character check of `server.public_url` |

## Tests

| Test | What |
|---|---|
| `TestAlertMessageLinks` | the links of every kind's rendered messages (firing, resolved, test, watchdog, a stored override, a digest) are `wire/fixtures/alert-message-links/links.json`; `-update-links` rewrites it |
| `client/src/app/alertLinks.test.tsx` | every link of that file opens its page; the alert by its millisecond or minute, inside a run, on a third page, of a deleted rule; several, none and a failed read; the tenant; a deleted, denied or failed rule |
| `TestAlertLinkOpensMessages` | the pushes of that file redirect to the full link of the same alert |
| `e2e:alert-links` | in a browser: a push and a full link without an alert, also of a deleted rule, and a test push |
| `e2e:alert-event` | in a browser: the link of a message that was sent, and a push's, open the alert, also after its rule is deleted |
| `TestPushLinkCodec`, `TestPushLinkParseRefuses`, `TestPushLinkBudget` | the codec, the refusals, the budget arithmetic and the range |
| `TestPushLinkChoice` | which alert the link names; the two rule-less pushes; every link failure |
| `TestAlertLinkRoute`, `TestAlertLinkRefire`, `TestAlertLinkDenied`, `TestAlertLinkRefusals` | the redirect, a re-fired alert, the read gate, every refusal without a `Location`, as the document and as the envelope |
| `TestDetachRouteUnit`, `itest:rule-link-rbac` | the detach route and the board-link permissions ([Authorization](authorization.md#tests)) |
| `TestAlertLinkItest` | Postgres: the redirect before and after the cleanup of `notify_alerts`; another organisation's 404 |
| `TestPublicURLPushBudget` | the 40-character check |
| `TestHistoryPermissionDeclared` | `openAlertLink` declares `alert.rule.read` and is excluded from server generation |
