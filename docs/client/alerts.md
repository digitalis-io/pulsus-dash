# Alerts: the Rules room and the rule editor

The client's alerting screens of #528: Alerts › Rules, the standalone rule editor and
Explore's **Create alert**. How to use them is in [Alerting](../user/alerting.md#writing-a-rule-in-the-app);
the routes they call are the [alert rules API](../server/alert-rules-api.md), its
[rule preview](../server/alert-rules-api.md#rule-preview) and the
[contact points API](../server/contact-points.md). The [backtest](#backtest)'s fetch, simulation and
figures (#578) are drawn with the draggable alert line and the lanes on the panel's chart in the
alert window ([#673](#the-backtest-on-the-chart-673)) and in the standalone editor
([#627](#the-editor-backtest-save-paused-and-pin-627)), through one shared hook,
`useRuleBacktest`. The editor also saves a rule paused, pauses and resumes it, and pins through
the pin route, to an existing chart or a new one.

Designs: ALR-011, ALR-088, ALR-099, ALR-100, ALR-101 and VIZ-059 (#627: the editor's backtest,
Save paused, pin to a new chart and drift from the pin's answer), ALR-102 (all but the Unlinked and
Drifted facets, #579) in
[07 Alerting](../../designs/product/07-alerting.md); T16-031 and T16-032 (the client's use of the
query hash) in [T16](../../designs/technical/T16-alert-evaluator.md) §4.17 and §5.1; T09-004 (the
editors reused) in [T09](../../designs/technical/T09-query-editors.md); T27-013 (the preview's
threshold lines) in [T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md);
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md),
[ADR-0017](../../designs/adr/0017-react-router.md).

## Module map

| Path | What it holds |
|---|---|
| `src/alerts/spec.ts` | `AlertRuleSpec` and `checkRuleSpec`, the TS mirror of the server's three validation passes (#524) |
| `src/alerts/draft.ts` | `RuleDraft`, `emptyDraft`, `draftFromSpec`, `draftFromExplore`, `checkDraft`, `specFromDraft`, `isDirty` |
| `src/alerts/condition.ts` | `severityState`, `previewThresholds`, `conditionChip` |
| `src/alerts/preview.ts` | `previewDraft`, `useRulePreviewRun`, `candidateStepMs`, `fitsPreview` |
| `src/alerts/core/` | the TS twin of the alert core (`step`, `fromSpec`, `instanceHealth`, [Alert evaluator core](../server/alert-core.md#the-ts-twin)), the burn windows (`burnScores`, `burnData`, `windowOf` in `burn.ts`, #684), the backtest's `prepare`, `simulate`, `simulateNaive`, `tickInputs` and `figures` (#578) |
| `src/alerts/backtestReads.ts` | `chunksOf`, `probeOf`, `differs`, `inSlot`, `inTime`, `ReadProgress`: the backtest's requests (#814) |
| `src/alerts/backtest.ts` | `joinChunks`, `withPast`, `fetchBacktest`, `contextSeries`, `contextKey`, `useBacktestContext`, `useBacktest` (#578) |
| `src/alerts/useRuleBacktest.ts`, `rulePanel.ts` | `useRuleBacktest`, `spanWindow`, `boundsOf`: the backtest of a rule being edited, shared by the alert drawer and the rule editor; `rulePanel`, the editor chart's synthetic line panel (#627) |
| `src/alerts/fieldErrors.ts` | `errorTarget` (pointer → target), `errorMessage` (`alerts.err.<key>`) |
| `src/alerts/links/hash.ts`, `pin.ts` | the query hash (T16-032); `pinCandidate`, `PinTarget`, `pinBody`, `newPanelRefusal`, `pinRefusal` (#627), `applyIntent` (detach and detach all) |
| `src/alerts/links/state.ts`, `text.ts`, `diff.ts`, `resync.ts` | `evaluateLink` (the server's link evaluation, for the stub); `linkStateTexts`; `textDiff`; `resyncedSpec`, `specPreviewDraft`, `readLinkPair`, `resyncLink` ([below](#drift-compare-and-re-sync-674)) |
| `src/alerts/ruleYaml.ts`, `managed.ts` | `ruleYamlDocument`, the canonical YAML of one rule; `managedLabel` ([below](#rules-as-code-672)) |
| `src/api/Api.ts`, `HttpApi.ts`, `StubApi.ts`, `stub/rules.ts`, `stub/backtest.ts` | the rule, contact-point, preview and backtest methods; the stub's rule store and preview, loaded on first use (the stub is in the initial bundle, the rule validator is not); the stub backtest (three synthetic series on the epoch grid, one routing group, no incident history) |
| `src/alerts/notificationPreview.ts`, `mrkdwn.ts` | the notification preview's model: `backtestFirings`, `pastFirings`, `ruleMeta`, `previewRequest`, `useNotificationPreview`, `useBacktestFirings`; Slack mrkdwn as nodes ([below](#notification-preview)) |
| `src/pages/alerts/NotificationPreviewDrawer.tsx`, `PreviewPayloads.tsx`, `EmailHtml.tsx` | the notification preview drawer (lazy), each payload as its receiver shows it, the email's HTML as React elements (#709) |
| `src/data/decode.ts` | `decodeRulePreview` |
| `src/state/useRuleListParams.ts` | the Rules room's URL keys (`q`, `link`, `board`, `team`, `folder`, `kind`, `severity`, `state`); `RULE_STATES`, `RULE_KINDS`, `RULE_SEVERITIES`, `RULE_LIST_KEYS`, `NO_RULE_FILTER` |
| `src/state/useLeaving.ts` | `isLeaving(router, path)`, `useIsLeaving()`, `stillOn(router, key)`: the data router (provided by `App`), read live, has left `path` or is on its way elsewhere |
| `src/pages/alerts/` | `RulesPage` (with `LinkCell`), `FilterCombo` (#529), `RuleEditorPage`, `RuleQueriesField`, `ConditionBuilder`, `BurnWindowsField` (#684), `RulePreview`, `RuleBacktest`, `RuleEditorHead` (header and footer) and `linkIntents.ts` (#627), `RuleSideCards` (with `RuleYamlCard`, #672), `PinDialog`, `ManagedBadge` (#672), `ImportDialog` and `ImportDialog.module.css` (#682), `RuleConflict` (conflict, outcome unknown, delete, leave guard), `ErrorSummary`, `Alerts.module.css` |
| `src/i18n/messages.alerts.ts`, `src/alerts/t.ts` | the `alerts.*` strings and `ta()`, their own catalogue so they load with the alerts route chunks (the sidebar's and Explore's few are in `messages.en-GB.ts`) |

## Routes

| Path under `/t/:tenant/` | Route id | Page |
|---|---|---|
| `alerts/rules?q&link&board&team&folder&kind&severity&state` | `alertRules` | `RulesPage` |
| `alerts/rules/new` | `alertRuleNew` | `RuleEditorPage` (new) |
| `alerts/rules/:uid` | `alertRule` | `RuleEditorPage` (edit) |
| `alerts/history?state&severity&rule&label&q` | `alertHistory` | `HistoryPage` ([below](#history-792)) |
| `alerts/silences` | `silences` | `SilencesPage` ([below](#silences)) |
| `alerts/silences/new?copy`, `alerts/silences/:uid` | `silenceNew`, `silenceEdit` | `SilenceFormPage` |
| `alerts/routing?rule&route` | `routing` | `RoutingPage` ([below](#routing-764)) |
| `alerts/contact-points?q` | `contactPoints` | `ContactPointsPage` ([below](#contact-points-763)) |
| `alerts/contact-points/new`, `alerts/contact-points/:uid` | `contactPointNew`, `contactPoint` | `ContactPointEditorPage` |

The sidebar's **Alerts** group holds **History** (`history`), **Rules** (`bell`), **Silences** (`bell-off`), **Routing** (`git-branch`) and **Contact points** (`send`); the breadcrumb is `Alerts` on the room and
`Alerts / Rules` on the editor. No query text is ever in these URLs (T09). Explore's **Create
alert** navigates to `alerts/rules/new` with the time Context only (its filter params dropped) and
`state: {prefill: {lang, query, rate, filters}}`, where `filters` are Explore's active label filters
as `{label, value}`. From the Inspector (#527) the prefill also carries `series: {labels}`,
`entityId` and `threshold` (`prefillWithSeed`, below): the condition's value, the **Entity** chip
and an unchecked **Only this series** (`SeriesMatcher`). `isPrefill` checks every member. The
editor reads the state once into ref A and `keep.filters`, then replaces the history entry with
`state: null`, so Back, a reload or a copied link never carries the query. For someone already on
their way to another page the entry stays as it is (`src/state/useArrival.ts`, #774): replacing it
would take them back.
The Rules search box writes `q` 250 ms after typing stops (replace); any location the page did not
make itself (Back, Forward, a link, the time picker; told apart by the location's key, so an entry
with the same `q` counts) copies its `q` into the box and drops any write still waiting. The timer captures the router's
location key when it is set and, when it fires, writes only if the router is still on that entry
with no navigation under way (`stillOn`); otherwise the write is dropped.

## Draft and checks

`RuleDraft` is the spec as typed: queries are `{ref, kind: query | expression, text, rate?,
planStepMs?, scrapeMs?}` in the rule's one language; the condition's numbers (`value`, `low`, `high`, `by`)
stay text. `scrapeMs` (#888), the data interval, is only kept and shown: the Queries card has "Data interval 1m: a rate
spans at least four of it" with **Remove** under a query or expression that has one, and nothing else in the client
writes it yet. The preview, the backtest and a re-sync send it on. Members the editor does not edit (`vars`, `varAll`, `filters`, `fanOut`) are kept
verbatim in `keep`. `present` records which optional members (`keepFiringFor`, `noData`, `error`,
`notify`, `damping`) the loaded spec had, so `specFromDraft(draftFromSpec(s))` equals `s` for every
valid fixture; a default member is otherwise omitted. A row without a name is dropped, and so is a
new rule's Summary, Description or Runbook URL row (`placeholder`) left without a value; a loaded
label or annotation keeps its value, the empty string included. Each row's `fixed` is set when the row is made
(a new rule's three rows, or a loaded annotation with one of those names) and never changes: a
fixed row shows only its value, and every other row, a custom one named `summary` included, keeps
its name field and Remove.

A new draft is query A in PromQL, above on A, every `1m` for `5m`, keep firing `0`, SEV3, missing data not told of (`noDataAlert`), the error
policy `alert`, notifications on and the Summary, Description and Runbook URL rows; its `tenant`
is the route's tenant only when that is not the session's default; the owner team is the last one
saved in this browser (`localStorage` `pulsus-dash.alerts.ownerTeam`). The condition's ref is the
draft's own: A for a new rule, the loaded one otherwise; it changes only when the author chooses a
query or the chosen query is removed (then the first query left). The kind is `absence` for No data,
`sloBurn` for SLO burn, else `threshold`, and each condition type writes only its members
(threshold `{type, ref, op, value}`, range `{…, low, high}`, change `{…, by, byMode, over}`, no
data `{type, ref, over}`, SLO burn `{type, ref, objective, windows: [{long, short, factor}]}`).

**Short windows** (`alerts/shortWindows.ts`, `ShortWindowNote`). `useShortWindows` reads the PromQL that ran with the query page's own reader (loaded only
when a query has a window written as a time) and takes the windows of the functions that need two samples. How often each metric's data arrives is asked with one preview
request, `quantile(0.5, count_over_time(‹selector›[10m]))` over the last minute, with the draft's tenant, variables and filters, kept for ten minutes, at most four. A window
of fewer than four samples is said by its query, in the editor and in the window on a panel, with the next usual window (1m, 5m, 10m, 15m, 30m, 1h, …) to take. When the read
fails or finds nothing, nothing is said.

**SLO burn** (#684). The draft keeps `objective` (text, per cent) and `windows`, rows of
`{long, short, factor}` as typed, whatever the type, so switching to another type and back keeps
the pairs; only an SLO burn spec writes them. `BURN_PRESETS` are Page (14.4 over 1h/5m, 6 over
6h/30m) and Ticket (3 over 1d/2h, 1 over 3d/6h). Switching to SLO burn with no rows sets 99.9 and
Page. `BurnWindowsField` shows the preset (`presetOf`: Page or Ticket when the rows equal it, else
Custom; choosing Custom changes nothing), one row per pair on `--surface-2` with 6 px corners and
tabular numerals ("Long window 1", "Short window 1", "Factor 1", **Remove window 1**, disabled on
the last row) and **Add window** while there are fewer than four. The condition chip of a burn
rule is `⚠ SEV1 burn 14.4× 1h/5m, 6× 6h/30m · 2m` (`burnText`, shared by `ruleChip` and
`conditionChip`); the preview draws no line.

`checkDraft` runs first and nothing is sent while it reports: each number its type needs through
`parseNumber` (blank `alerts.number.required`, not a number `alerts.number.invalid`, `0` kept), a
row value without a name (`alerts.row.nameRequired`) and a repeated row name on each later row
(`alerts.row.duplicate`), at the client pointers `/condition/<f>`, `/labels/@<row>` and
`/annotations/@<row>`; an SLO burn draft's objective and each row's factor at `/condition/objective`
and `/condition/windows/<i>/factor`. Then `checkRuleSpec(specFromDraft(d))` runs the server's checks. After a
refused save the checks re-run on every change, so the summary follows the draft.

`isDirty` compares the specs the two drafts build (the drafts themselves, without empty rows,
while a draft does not build one; a value typed before its row's name counts). A dirty draft blocks a route change with **Discard unsaved
changes?** (`useBlocker`) and asks before the page unloads.

## Error targets

Client and server field errors share one map from a spec-relative pointer to the element the
summary focuses and the inline message (`errorTarget`, `ErrorSummary.tsx`):

| Pointer | Target (`data-target`) |
|---|---|
| `/title`, `/ownerTeam`, `/interval`, `/for`, `/keepFiringFor`, `/severity`, `/noData`, `/error` | that field (`field:<name>`) |
| `/tenant` | the Queries card's tenant chip (`tenant`) |
| `/queries/<i>/…`; `/queries` | the i-th query's editor (`query:<i>`); the Queries card |
| `/condition/<f>`; `/condition` | that field (`condition:<f>`); the Condition card |
| `/condition/windows/<i>/<long\|short\|factor>`; `/condition/windows/<i>` | that cell of burn row i (`condition:windows.<i>.<f>`); a repeated pair, its long window (`condition:windows.<i>.long`) |
| `/labels/<key>`, `/labels/@<row>`, `/annotations/…`; `/labels`, `/annotations` | that row's name field (`row:<list>:<row>`; a key is looked up by name); the list |
| `/links/<i>/…`; `/links` | Boards row i (`link:<i>`, its Detach button or the row); the Boards card |
| `/vars…`, `/varAll…`, `/filters…`, `/fanOut…`, `""`, other | none: summary text only |

The text is `ta('alerts.err.' + key)`, else "This value is not valid (‹key›)"; every key of
`wire/fixtures/alert-rule-spec/` has one. The summary is one `role="alert"` region, focused after a
refused save; a targeted problem is a button ("Interval: At least 30 s").

## Preview

The editor shows the preview only for a condition the backtest cannot simulate (a saved anomaly or
composite rule), below the backtest's notice
([#627](#the-editor-backtest-save-paused-and-pin-627)).
`previewDraft(d, runTexts)` is the draft's planning members (`kind`, `queries` at the texts they
last ran, `condition: {ref}`, `interval`, `tenant`, the kept members) and nothing else. An SLO burn
draft goes as kind `threshold`: the route plans its ratio ref unchanged.
`useRulePreviewRun(binding, draft, window)` posts `{draft, from, to}` to the preview route under the
key `['rulePreview', binding, JSON(body)]`, where `binding` is the draft's tenant or the session's
default; there is no placeholder across keys, so a tenant switch never shows the other tenant's
series. The client plans nothing: the server plans the condition ref as a tick and answers the
planned text and step (`decodeRulePreview`). The card draws it with `framePlan('line', …)` and
`ChartFrame`, adds `previewThresholds` to the line's `thresholds` (T27-013, until #526), and shows
"Step ‹1m 30s› (the rule's)". It runs once every query has run a text (a removed or re-added ref forgets its last run), and not while the window
needs more than 11 000 steps at the rule's step (`fitsPreview`; those window presets are
disabled). Field errors of the answer are shown at their targets (the pointer without `/draft`) and
in the card. A truncated answer has the boards' **Partial data** badge beside the title, one with
warnings alone **Warnings**; pressing it lists the notices (`PanelNotices`, PRF-031).

## Notification preview

The Notifications card's **Preview notification** opens `NotificationPreviewDrawer`
(#709 §4.3, ALR-013, ALR-099). It is loaded with `React.lazy` on first open and listed in
`bundle-budgets.json`'s `lazyModules`. Its strings are in `messages.alerts.ts`
(`alerts.notifyPreview.*`). It reads the server's
[notification preview](../server/alert-preview.md).

**Its model** is in `src/alerts/notificationPreview.ts`:

- **Firings.** `backtestFirings(figures, data)` lists the backtest's firings newest first (at most
  50): one per entry into Firing, with its series' labels and its end (`null` while still open at
  the window's end). `useBacktestFirings(live, data)` reads them from the editor's live figures.
  `pastFirings(page)` gives one choice per job of the rule's last 7 days of notifications.
- **The request.** `previewRequest(head, dirty, draft, meta, firing, contactPoint, integration?)`
  builds it:
  - a clean saved rule's backtest sends `{uid}`;
  - a dirty one sends `{uid, draft, …meta}`;
  - a new rule sends `{draft, …meta}`;
  - a past job sends `rule: {uid}` alone, with no draft, meta or contact point.

  `meta` (`ruleMeta(draft)`) is the editor's owner team, title, severity, labels, annotations and
  notify. The request is null while the draft does not build, or for a job without a saved rule.
- **The run.** `useNotificationPreview(req)` posts it 400 ms after it last changed, keeping the
  previous answer meanwhile.

**The drawer** is a non-modal `<aside role="dialog" aria-modal="false">` on the right:

- `min(520px, 100vw − 48px)` wide, with `--elevation-3`.
- Escape or × closes it and focuses **Preview notification** again.
- Controls: **Firing** (Backtest or Past; Past only for a saved rule), the firing, and **Send to**
  (Routed (vN) or a contact point; disabled in Past mode, with its note).

Each integration is a card keyed `${contactPoint}/${uid}`. It shows:

- the kind with a 3 px accent, the uid, a status chip (`--ok` rendered, `--watch` fallback or
  as sent, `--failing` failed or too large), the fallback code and "Sent this notification";
- **Preview** or **Raw**;
- the errors as `template · code · line:col · message`.

A deferred card's **Load** posts the same request with `integration` and shows "Rendered
separately at ‹hh:mm:ss›". A 404 with `notification_expired` reads "No longer kept".

`PreviewPayloadView` draws each payload kind:

- **Slack:** the title, then each section's mrkdwn through `mrkdwn()` as React nodes: links only
  through `classifyUrl`.
- **Email:** Subject, From, To and Cc, `EmailHtml` and the text.
- **Webhook:** pretty JSON.
- **Push:** the body and its length out of 178.

**No iframe.** The CSP rules out `srcdoc`, so `EmailHtml` draws the email's HTML itself. It parses
the document with `parseHtmlDocument` (`src/security/sanitise/findIframes.ts`, still the one parse5
import of ADR-0024) and walks the `<body>`:

- these tags are kept with their text: `a b br div em h1–h4 hr i li ol p pre small span strong
  table tbody td th thead tr u ul`;
- other tags are unwrapped (their children kept);
- `script`, `style` and `img` are dropped with their content;
- `href` is kept only through `classifyUrl`;
- `style` keeps only `color`, `background-color`, `font-*`, `text-*`, `padding*`, `margin*`,
  `border*`, `width`, `vertical-align` and `line-height`, set through React's style prop (the
  CSSOM), never as an attribute string;
- every other attribute is dropped.

No HTML string reaches the DOM.

## Backtest

The backtest (#578; ALR-005, ALR-006, ALR-011; [T16](../../designs/technical/T16-alert-evaluator.md)
§4.5) shows what the rule being written would have done over a past window: the server reads the
condition query's series once, and the browser simulates the rule over them for every change of
threshold, `for` or policy, with no round trip. The routes are the
[backtest routes](../server/alert-rules-api.md#backtest). The alert window draws it on the panel's
chart ([below](#the-backtest-on-the-chart-673)), and the standalone editor in its backtest row
([#627](#the-editor-backtest-save-paused-and-pin-627)), both through `useRuleBacktest`.

Three hooks (`src/alerts/backtest.ts`):

- `useBacktestData(draft, ownerTeam, ruleUid, window, opts?)`: the fetch, the join, the context and
  the figures' context (`figuresContext`), the draft's core rule (`rule`) or why there is none
  (`problem`: `invalid`, or `unsupported` for a kind the core cannot simulate). `opts.preview`
  overrides `previewDraft(draft)` in the data key and the chunk body (the Re-sync cards pass each
  spec's own `specPreviewDraft`, so each query keeps its language); `opts.enabled` false reads
  nothing (default true).
- `useBacktestSim(data, figuresContext)`: the simulation engine of the data
  ([the shard pool](#the-shard-pool-673)), made by an effect when the data arrives and disposed
  when it changes or the caller unmounts; a new figures context re-merges without simulating.
- `useBacktest(draft, ownerTeam, ruleUid, window, opts?)`: the two composed, running the rule as
  `draft`; its `figures` are only ever the current rule's (null until they are computed).

### Fetch and join

`useBacktestData(draft, ownerTeam, ruleUid, window)`:

| Step | What happens |
|---|---|
| Ticks | the interval's tick count bound `ceil((to − from + 1) / interval)`; over 50 000 is `tooManyTicks`, with no request |
| Chunks | requests of one length ([below](#one-level-per-backtest-814)); the client never needs the grid's offset. At most 3 of the page's backtest reads are in flight, whatever they are for (window, past, lead, comparison, two Re-sync cards): `inSlot` |
| Grid | a draft (`ruleUid` null) reads on the epoch grid; a saved rule on its evaluator's offset grid, which the server computes from the rule's id. A draft's grid can therefore shift once the rule is saved |
| Retries | a request is sent again once, in its slot: a 429 after min(Retry-After, 5 s); one that timed out at once, whether after 10 s in the browser (`inTime`, which cancels it) or at the server (504). The second failure, or any other error, fails the backtest and aborts the chunks in flight. `retry` asks only for what is missing: the answers of a failed read are held (`held`) until it is joined or its data key changes. The query's signal aborts every chunk when the key changes or the component unmounts |
| Zero-tick chunk | `{ticks: 0}` (the server's `X-Pulsus-Ticks: 0`) is a no-op in the join; when every chunk is one, the backtest is `noData` |
| Join | after the last chunk (nothing partial is ever given out): `startMs` is the first non-empty chunk's start and a point's index `(t − startMs) / interval`; series by key in first-seen order, at most 500 (more, or a server cut, is `truncated`); each a NaN-filled `Float64Array` of every tick, on a `SharedArrayBuffer` when the page is cross-origin isolated (`crossOriginIsolated`, the app's headers) so the shard workers read it in place, else on an `ArrayBuffer` |
| Past | a change condition fetches chunks of the same length again with `pastMs = over`; `past[i]` is the past series of the same key at index `i` (none: NaN). Until the past has arrived there is no data (no engine, no figures; `loading`), and while either read is in error (a failed background refetch that kept an earlier answer included) it is `error` with no data and no figures |
| Context | `useBacktestContext` posts every joined series' labels in order, then `{}` last (the placeholder, routed on the rule's labels alone), with the owner team, title, severity, rule labels and window; it needs a title |
| States | `status` is `idle`, `loading`, `tooManyTicks`, `noData`, `error` (the data's), then `contextLoading` or `contextError` while the context is not answered or has failed (a failed background refetch included, whose earlier answer is then not used; the failure in `error`), else `ready`. Until the context answers, and when it is not asked (no title), the figures that need it are null: `pagesPerMonth`, `matched`, `incidents`, `medianLeadMs`; `fired`, the markers and spans are shown from the simulation alone |

### One level per backtest (#814)

PulsusDB picks the rollup level from a request's length ([range
store](range-store.md#one-length-per-step-811)); the evaluator's instant queries read raw samples.
Averaged data changes the firings both ways: a short peak is flattened, and a 12 min block above
the line is 12 equal ticks at 1 min, so it always satisfies `for: 5m`. So `chunksOf(window,
interval, like?)` cuts a window into requests of one length:

| Window | Kept per request | Requests at 1 m (1 d / 7 d / 30 d) | Level by PulsusDB's defaults |
|---|---|---|---|
| up to 7 d | 6 h | 5 / 29 / – | 60 s |
| longer | 23 h | – / – / 32 | 60 s |

- **The pad.** Each request also asks for at least 12 min after what it keeps (one block of the
  next level): its end cuts the last block off, so those points are dropped in the join
  (`joinChunks`' `keep`).
- **Laid from the window's start.** The newest request reaches past the window's end; what it reads
  there is dropped. So a series that ended before the window is never read. `joinChunks` registers a
  series at its first value in the window, so none without one takes a place among the 500.
- **Long intervals.** When fewer than two ticks fit, a request asks for one tick. That is raw, as
  the evaluator's.
- **Past and lead** use the length of their window (`like`), so a 6 h lead before 30 d has the
  30 d's level.

`averaged` says whether the figures may differ from the rule's; `averagedNote` is its text, shown
under the chart's header and in the Re-sync cards:

| `averaged` | When |
|---|---|
| `always` | a window over 7 d, with no comparison |
| `differs` | up to 7 d: one more read of 50 min (`probeOf`, raw by the defaults), sent after the data and ending 20 min before the window's end, has another value than the join at some tick (over 1e-6 relatively) |
| null | they are equal, or the comparison failed, was refused (it is not sent again) or isn't in yet |

Limits:

- **Series that only the past or the lead has.** The server cuts each answer at 500 series, whatever
  the window shows. A change condition's past and a burn rule's lead are read apart from the window,
  and their newest request reaches past their end. So with many short-lived series, some that the
  window doesn't show can take places there. A series that is cut from the past never changes, so it
  doesn't fire; one cut from the lead starts its burn windows at the window's first tick. Either cut
  shows "The first 500 series are simulated".
- **The comparison** covers one short range, so it can miss a difference in older data. The past and
  the lead aren't compared.
- **60 s blocks.** By the defaults 6 h requests read them, so a rate can differ (the note says so).

A failed read that is asked again is `loading`, also when it was a refetch with an earlier answer;
so is a burn rule from the moment its longest window needs a longer lead.

`progress` counts the answered requests of the window, the past and the lead. It is its own store
(`ReadProgress`), so a count re-renders only the "12 of 29" beside "Running the backtest…".

Keys: the data `['backtest', binding, canonicalJson(previewDraft(draft)), ownerTeam, ruleUid,
window]`, the past the same plus `over`, the context `['backtestContext', binding, ownerTeam,
ruleUid, window, title, severity, sha256(canonicalJson(rule labels)), sha256(canonicalJson(every
series' labels, in order))]` (`contextKey`). `binding` is the draft's tenant (empty for the
default), so two bindings never share an entry. A change of the threshold, `for`, keep firing,
severity, routing or notify is not in a key: it runs the engine again, with no request. The query,
its interval and filters, the binding and the window are: a change reads again.

### Simulation

The inputs mirror the evaluator's tick (`eval.evalTick`): on a tick with no series present and no
instance yet, the placeholder instance is created with noSeries; with none present every instance
gets noSeries; otherwise each present series its value (its instance created at its first
presence), each known absent series noSeries, and the placeholder a NaN value. A change
condition's `past` is the past value, unknown when NaN (no series of the same labels at t − over).
Silences and maintenance are never active.

`simulateNaive` steps every instance on every tick. `simulate` steps an instance only on the ticks
where a step can do more than move `lastEval`: a presence change, every absent tick, a condition
edge between two present ticks, the first tick at or after each timer in the state it can change
(`activeAt + for` while Pending, `keepFiringSince + keepFiringFor` while Firing,
`resolvedAt + 15 min` while Resolved, `absentSince + over`, and while 6 or more flaps are in the
window the expiry, + 60 min, of the flap that brings the count below 6), and the next tick while
outbox damping holds. The next data event is kept until it is reached, so a timer event in between
does not search again. Before such a step `lastEval` is set to
the previous tick, as stepping every tick would leave it, so a skipped tick shifts the timers by one
interval. Edges are found over 64-tick blocks: a block with every point present whose minimum and
maximum lie on one side of the condition is passed with one comparison, and the ticks of other
blocks are compared inline; a change condition uses
its difference (Go's `holds` arithmetic) and a mask of where it is defined (a past that is unknown,
or 0 in percent mode, is false for any `by`), built once per operator and mode. The work is
O(blocks + events); `prop:backtest-sim-equivalence` holds `simulate` equal to `simulateNaive`.

### SLO burn data (#684)

A burn rule's condition does not read the fetched values: it reads their burn scores. `BacktestData`
has an optional `lead`, the ticks before the window that only burn windows read (absent is 0).
`burnData(d, cond)` scores each series over its whole length with `burnScores` (the lead fills the
windows, T16-041), keeps the window's ticks only and returns them as values with no past and lead
0; a tick whose raw value is NaN or ±Inf scores NaN, so it is no data as on the evaluator.
`simulate(prepare(burnData(d, cond)), rule)` then steps the scores, which hold above 1 (`seriesTrack`
reads a burn rule as `above 1`), and `simulateNaive` gives the same records
(`sim equivalence: burn`, 400 seeded cases with leads of 0 to 150 ticks). `windowOf(d)` is the
window without the lead, as subarray views, for the chart and the figures. `burnData(d, cond,
range, into)` scores only the series of `range` (the others get no values) and writes series k's
scores into `into[k]` when it has the series' length: a shard's reused score buffers.
`live fixture backtest` (`burn.test.ts`) holds the backtest of `wire/fixtures/alert-burn/live.json`
to the evaluator's transitions in `itest:alerting-slo-burn`; `live fixture through the lead`
(`backtest.test.ts`) does the same through the hook's lead read and the engine, and the pool test
through the main thread and the shard workers.

### The SLO burn lead (#684 §4.4)

`useBacktestData` reads an SLO burn rule's lead besides its window. The data key is unchanged (a
burn draft previews as a threshold on its ref, so a window edit is no key change); the lead is the
query `[...dataKey, 'lead', leadMs]` over `[from − leadMs, from − 1]` through `fetchBacktest`, in
requests of the window's length (at most `MAX_LEAD_TICKS` = 10 000 ticks, outside `MAX_TICKS`).

| Piece | What it does |
|---|---|
| `leadNeedMs(longestMs, intervalMs)` | the smallest rung of `LEAD_RUNGS_MS` (1 h, 6 h, 1 d, 3 d, 7 d) ≥ the longest window and of at most `MAX_LEAD_TICKS` ticks, else the longest window exactly |
| `useLeadMs(key, need, active)` (internal) | per data key the greatest need so far: a shorter window keeps the held lead (no read); the key's first need is taken at once, a greater one after `LEAD_DEBOUNCE_MS` (400 ms); while the windows build no rule (one being typed) the held lead stays, so the data does not change per keystroke; 0 when the draft is not an SLO burn |
| `joinLead(d, lead, from, leadMs)` | the window's join with the lead in front: `lead` = the grid ticks from the first at or after from − leadMs to the window's first; each window series' lead from the lead read's series of the same key (NaN where none); lead-only series dropped; SharedArrayBuffers when isolated; `truncated` when either read was |
| `leadCovers(rule, d)` | `d.lead` ≥ the rule's longest window in ticks (`longestTicks`); true for any other rule |

While the lead does not cover the rule (not read yet, failed or too short, the debounce included)
`rule` is null and `problem` is `unsupported`, so nothing runs a burn rule over too little history;
while the lead is being read the drawer says "Running the backtest…". A failed lead read is the backtest's
error instead (`status` `error`, no problem). A new lead is new data, so a new engine; a window edit within the held lead is only
`engine.run` with the new rule (the #673 §4.1a freshness: the figures show as updating until the
new rule's result arrives).

The engine (`createSimEngine`) takes the data with its lead. Each shard holds a `ShardSource`
(`src/alerts/sim/source.ts`): the window (`windowOf`) prepared once for every non-burn rule, and
for a burn rule its `burnData` scores, computed once per policy (objective and windows) into one
score buffer per series that every later policy overwrites, then prepared. The figures and the
chart's decimated series read the window. The placeholder's presence differs for burn: a tick is
present when some raw value is finite (a ±Inf ratio scores no data), so each worker answers
`loaded` with both presences and shard 0 gets the OR of both (`presence`). `shard burn parity`
holds 1–4 shards (leads of 0 to 500 ticks, ±Inf included) equal to one whole
`simulate(prepare(burnData(d)))`, and a second policy to reuse the score buffers.

### Figures

| Figure | Definition |
|---|---|
| `fired`, `markers` | the history records entering Firing |
| `spans` | per instance, [enter Firing, leave Firing); one still open ends at the window's end (the window is `[startMs, startMs + n × step)`) |
| `matched` / `incidents` | null when the history is unavailable (or the context not answered). Otherwise an incident (open: ending at the window's end) is matched when a span overlaps [start − 30 min, end] and the span's instance has no `entity_id` or one in the incident's; 0 / 0 when there are none. The instance's labels are the rule's over its series' (the placeholder's the rule's), as the context route reads the entities: a rule-level `entity_id` adds one or overrides the series' |
| `unmatchedFirings` | the spans that match no incident (all of them when unavailable) |
| `medianLeadMs` | the median over matched incidents of start − the first matching span's start (the mean of the middle two for an even count); null when unavailable or none matched |
| `pagesPerMonth` | pages × 30 d / window, to 0.1; 0 when the rule does not notify; null while the routing is unknown |

Pages are counted per routing group from the outbox records of its members (series `s`'s groups
are `seriesGroups[s]`, the placeholder's the last entry). A member is active while its last outbox
state is firing, nodata or error. A group opens when its active set becomes non-empty and flushes
after its wait, then every interval: a flush pages when the active set changed since the last
flush, or when the repeat interval has passed since the last page; a flush with nobody active
closes the group. Flushes after the window's end are not counted.

### Approximations and limits

- A NaN sample is a gap (noSeries), not a NaN value.
- Instances are never deleted (the evaluator deletes idle ones after 15 minutes).
- No silences, maintenance windows or incident grouping act on the pages.
- The history comes from the server's incidents ([incident grouping](../server/incidents.md), #678):
  alerts on one `entity_id` whose onsets chain within 10 minutes form one incident, which appears
  about 2 minutes after its onset; history starts when grouping started. While the grouper is
  recovering from a lost outbox, or for a window starting before its gap, the history is
  unavailable and `matched`, `incidents` and `medianLeadMs` are null.
- At most 50 000 ticks and 500 series: about 173 MB at 500 × 43 201 ticks, twice that with a
  change condition's past.
- The threshold, absence and SLO burn kinds have a core rule (`fromSpec`); anomaly and composite
  rules are `unsupported` and the hooks run nothing. An SLO burn rule is `unsupported` too while
  its lead does not cover its longest window ([the SLO burn lead](#the-slo-burn-lead-684-44)).
- An SLO burn lead holds at most 10 000 ticks per series on top of the window (about 40 MB more at
  500 series), and the shards hold one score buffer per series of the lead and window.

### The shard pool (#673)

`createSimEngine(data, env?)` (`src/alerts/sim/pool.ts`) returns the engine every backtest view
runs through:

| | |
|---|---|
| Main thread | at or below `MAIN_THREAD_SAMPLES` (500 000 series × ticks): one synchronous `simulateShard` per rule, no worker |
| Pool | above it, min(`MAX_WORKERS` = 4, series, max(1, ⌊`hardwareConcurrency` / 2⌋)) shard workers (`spawnAppWorker('backtest')`, `src/alerts/sim/backtest.worker.ts`); shard i holds the series [⌊i·S/k⌋, ⌊(i+1)·S/k⌋), shard 0 also the placeholder |
| Load | each shard gets its series once: the SharedArrayBuffer views (no copy) on a cross-origin-isolated page, else structured-clone copies (the memory twice: about 346 MB at 500 × 30 d). Each answers its presence; the OR of all goes to shard 0, which steps the placeholder on it (`withPresence`). Runs asked before that wait |
| Run | `run(rules)` posts the rules (`{id, rule}`: `draft`, or `step:<i>` per promote row) to every shard; each answers per rule its spans, markers and outbox records as flat `Float64Array`s (transferred); the main thread merges them (`mergeFigures`: spans and markers concatenated in shard order, the outbox merged by time then shard) into figures equal to one whole simulation's |
| Latest wins | while a run is in flight only the newest request waits (the others are dropped); a request equal to the last is a no-op. Every result (`SimResult`) carries per rule id the `ruleKey` (canonical JSON of the core rule) it was computed for |
| Reuse | a shard keeps each rule id's last rule and per-instance records (`ShardCache`). When only a threshold bound (`value`, `low`, `high`) moved, a series is re-stepped only if one of its 64-tick blocks has its least value ≤ the moved interval's top and its greatest ≥ its bottom; the placeholder is reused. Any other change re-steps everything |
| Context | `setContext(ctx)` re-merges the last parts (routing, history, notify): no simulation |
| Chart | `frame()` resolves the decimated series once (each shard decimates its own): per bucket of ⌈n / `DECIMATE_BUCKETS`⌉ ticks (2 000 buckets), each finite run's least and greatest value at their own ticks, and a NaN point at the first tick of every NaN run, so no line joins across missing data (≤ 4 000 points a series without gaps) |
| Failure | a worker that fails, answers `error` or cannot start puts the engine in `error`: no silent fallback to the main thread (T03-026); the view says "The backtest could not run" and Save still works |
| Lifetime | one engine per joined data; `dispose()` terminates its workers, and any later message (or one of another generation) is dropped |

The worker reads no text catalogue: it returns numbers only (`ci:worker-allowlist`'s
`worker-catalogue`).

**Freshness (§4.1a).** `LiveSim` (`src/pages/board/backtestLive.ts`) holds the committed rules and a
handle's live override per rule id over one engine. A move runs the rules with the live rule and
renders nothing; the shown result is swapped in the animation frame after the engine publishes one,
and renders only the lanes, their table and the figures (each subscribes on its own; the chart and
its edit layer do not re-render).
Per rule id the shown result is **current** when its rule key is the wanted one (the live rule's,
else the committed rule's), else **updating**: the figures, lanes and lane table are drawn at
`opacity-updating` (0.45) from that moment, with no transition into it (a drag stays dim and does
not strobe; current again fades back in over `motion-fast`), with `aria-busy` and
`data-fresh="updating"`, so one value's figures never
show as another's. One polite announcement ("Would have fired · n") follows 500 ms after the last
change once current; none during a drag.

**Tests.** `unit:shard parity` (`src/alerts/sim/shard.test.ts`): the 400 cases of
`prop:backtest-sim-equivalence` over 1–4 shards with incident history, routing and notify on and
off deep-equal one simulation's figures; a 30-step drag with one cache equals uncached shards.
`src/alerts/sim/pool.test.ts`: latest-wins over fake workers that answer when told, the limit, the
shard ranges and a failed spawn. `e2e:backtest-pool-isolation` (`e2e/backtest-pool.spec.ts`): the
harness's pool on real workers, isolated and with COOP/COEP stripped, equals the main thread for 20
thresholds.

`bench:backtest-drag` (`e2e/bench-backtest-drag.spec.ts`, Chromium, the Vite dev server) drags the
alert line of the harness `/t/demo/dev/backtest-drag` (the backtest chart and figures over
`synthBacktest(578, 500, n, noise)` in SharedArrayBuffers, the real pool) one mouse move a frame for
2 s in three workloads: clean 30 d (43 201 ticks), clean 7 d (10 081) and noisy 30 d (noise 1, every
crossing chatters). The harness's probe (`window.backtestProbe`) records each change's rule key,
input time and the frame its handle drew it in, and each result painted as current with its frame
and the handle's key then. It writes the lag (frames and ms), the coalesced changes and the rAF gaps
to `test-results/bench/bench-backtest-drag.json`. Every run fails if a frame paints as current a
key other than the handle's, on fewer than 60 changes, or if nothing fires. With
`BACKTEST_BENCH_GATE=enforce` (the reference lab's machine (b), T05-006) the clean workloads must
paint every change current within one frame of its handle frame (p100), coalesce none, and keep the
rAF gap's p99 ≤ 22.2 ms; the noisy one's lag and coalesced count are report-only, its rAF gap
enforced.

## Saving, links and conflicts

| Action | Request | Then |
|---|---|---|
| Save (new) | `createAlertRule(spec, key)` | the rule is cached; if the editor is still open (not left, not discarded, no navigation away under way, read when the answer arrives) the URL becomes `alerts/rules/{uid}` (replace) and "Rule saved as version 1" is announced; a 400 fills the summary; 403 "Your data scope does not cover these queries"; a lost answer (`network`, `unavailable`, `unknown`, any other failure but 400, 403, 404, 429) is **outcome unknown** |
| Save (edit) | `saveAlertRule(uid, etag, spec)` | a new head; `changed: false` is "No changes to save"; a `RuleConflictError` opens the conflict dialog |
| Save paused (new, #627) | `createAlertRule(spec, key, {paused: true})` | as Save (new), with "Saved version 1 · paused"; the rule is created paused in one write. An outcome-unknown create remembers the flag, so Create anyway posts the same key with the same flag |
| Pause rule, Resume rule (#627) | `pauseAlertRule(uid, etag)`, `resumeAlertRule(uid, etag)` | the answer's rule is the head (its ETag moved, no new version); the draft and its base are kept, so unsaved edits stay unsaved; "Rule paused" or "Rule resumed"; a 409 opens the conflict dialog, a managed refusal locks the editor |
| Pin (#627) | `pinAlertRuleLink(uid, etag, pinBody(head.spec, target))` | the answer's rule is the head and the draft; "Pinned to ‹board›", or "Pinned to ‹board› as a new chart" (the board's queries are invalidated); a 409 makes the current rule the head and pins again on its etag, at most three more rounds; a refusal says why ([below](#the-editor-backtest-save-paused-and-pin-627)); a lost answer is never retried |
| Detach, Detach all | `saveAlertRule(uid, etag, applyIntent(head.spec, intent))` | only `links` change (Detach all removes the key in one save); a 409 makes the current rule the head and the draft, then the intent is applied to it again and saved on its etag, at most three more rounds; after the last, "The link change was not saved" with Pin again or Detach again |
| Delete | `deleteAlertRule(uid, etag)` | the rule leaves the cache; back to Rules if the editor is still open and no navigation away is under way (`isLeaving`, read when the answer arrives); a 409 is "This rule was changed; reload to delete it" |

**Outcome unknown.** The draft is kept and nothing is retried: Save rule and Mod+S are disabled
until the page is left or the rule is created, and the title is read-only ("The title is locked until
we know whether the rule was created") so every retry posts the title searched for; a Create
anyway that is refused or loses its answer
keeps the first attempt and its search. Each new attempt clears the last search's answer (it says nothing of the new attempt); the first
attempt's time stays the search's cutoff. While a create is in flight, Check, Continue and Create anyway are disabled. **Check Rules list** lists with `q` = the title's
first 100 code points (the route's limit), follows `nextCursor` until it is exhausted or the items
predate the attempt by more than 60 s, and lists the rules whose title is exactly the draft's with
**Open**. One check reads at most 50 pages: past that it says "Search incomplete" and **Continue**
reads on from the cursor. **Create anyway** is the only way to post again; it runs the draft's
checks first and waits while a search is running or incomplete.

**While a save replaces the draft.** A create, pin, detach or detach all answers with a new draft
(or a new page), so while one is in flight the cards are `inert`, edits are refused and the footer
says "Saving… the rule cannot be edited until the save finishes".

**Idempotency-Key (#629).** The editor makes one key per draft (`newCreateKey`, 128 random bits
from `crypto.getRandomValues`, so it also works outside a secure context) at the draft's first
create and sends it with every create of it (`createAlertRule(spec, key)`). Create anyway of the
unchanged draft therefore answers the lost attempt's answer (`replayed: true`, read from
`Idempotent-Replayed`); the editor opens its uid without seeding the cache with that old answer,
so the page reads the rule as it is now (a deleted one shows the page's not-found). A 422
(`conflict` with `hint.reason` `idempotency_key_reused`: the draft changed after the lost attempt)
keeps the outcome-unknown panel, says "This draft was sent before with other content and may have
been created…", and drops the key, so the next Create anyway is a new create. A 403
`idempotency_replay_forbidden` (`ReplayForbiddenError`: the lost attempt was saved, but the rule can
no longer be read, #527) says "Saved, but you no longer have access to view it". The stub keeps keys
like the server, without expiry.

**Conflict.** "Version ‹n› was saved by ‹who›. Your changes are kept." **Load their version** makes
the current rule the base and the draft; **Save mine as version ‹n + 1›** saves the draft on the
current etag (a new conflict reopens the dialog).

**Links.** `pinCandidate(spec, board, panel)` reads a panel: another language (`otherLanguage`),
no closure of the condition ref (`missingRef`), linked already (`alreadyPinned`), else the source
`{boardVersion, queryHash(panel queries, [condition.ref])}` and `same` when that equals the rule's
own hash. A pin goes through the pin route ([#627](#the-editor-backtest-save-paused-and-pin-627)).
`applyIntent` changes only `links`: a detach removes its link, detach all removes the key, and
`done` means nothing is left to change. Pin to a board lists the organisation's boards; when that list is cut at 1 000, a
**Find a board** search asks the server (`listBoards` with `q`). Pin and Detach need a saved, clean rule ("Save
your changes first"). The Boards card compares each linked panel's query hash with the rule's:
"= Same query", "≠ Different query", or "Not yet checked" while the board cannot be read; the
server's link states are in the [rule link lifecycle](../server/rule-link-lifecycle.md) (#579).

**Sessions.** A create, save, pin, detach or delete answer updates the query cache even after the
author has left the editor. Sign-in, sessions and sign-out are deferred to #60 (one fixed local
principal, no sign-out); when they land, these cache writes must be tied to the session that sent
the request and dropped once it has ended.

## The editor backtest, Save paused and Pin (#627)

The standalone editor's backtest row, Save paused with Pause and Resume, and pin through the pin
route, to an existing chart or a new one (ALR-011, ALR-099, ALR-100, ALR-101, VIZ-059;
[T16](../../designs/technical/T16-alert-evaluator.md) §4.17 and §5.3, T16-030, T16-032, T16-036).
How to use them is in [Alerting](../user/alerting.md#the-backtest-in-the-editor).

**`useRuleBacktest`** (`src/alerts/useRuleBacktest.ts`) is #673's drawer backtest made a hook, used
by the drawer and the editor alike: the window (`spanWindow`: the span ending when the caller
mounted, floored to the rule's interval; 7 d until one is chosen, never 30 d, the least exact), `useBacktestData`, `useBacktestSim`, `useLiveSim`, the
edited rule (`edits`: the draft's core rule with its bounds, `boundsOf`, its chip and its commit
into `condition`), the Fired spans and the notice. Its inputs:

| Input | Drawer | Editor |
|---|---|---|
| `fired` | `{board: panel's board}` | `{board: links[0].board}` of the saved rule, else null (no Fired row, no overlay read) |
| `preview` | absent (`previewDraft(draft)`) | `previewDraft(draft, runTexts)` once every query has run, else null (nothing read) |
| `fetchUnsupported` | true: the data of a condition the core cannot simulate is still read, as #673 did | false: nothing is read |
| `unit` | the panel's unit | none |

`unsupported` is a saved rule whose kind or condition the core cannot simulate (anomaly,
composite). An SLO burn rule is simulated over its lead (#684 part 2) in the editor as in the
drawer. The notice, first match wins: unsupported ("No backtest for this condition yet"),
then a draft whose queries have not run ("Run the queries to see the backtest"), then no owner
team ("Choose an owner team to run the backtest"), then the run's state as in the drawer. A failed
read names a timeout or a busy data source and has **Retry** (`onRetry`).

**The backtest row.** `RuleBacktest` replaces the preview: the card "Backtest", the four figures
(`BacktestFigures`) and `BacktestChart` with `rulePanel(title)` (`id: 'rule'`, `vis {kind: 'line'}`,
12 × 8, no query), the window, the span switcher, the alert line and its handle, Would fire and
(for a linked rule) Fired. The handle commits the value into the Condition field (no read);
`for`, keep firing, severity and notify re-simulate only; a run of a query, the interval, the
filters, the binding or the span read again. `readOnly` (a managed rule, or a pin or create in
flight) draws each bound's line and chip with no `ValueHandle` (`StaticValueLine`: no slider,
nothing focusable). For an unsupported condition the card says so and `RulePreview` shows below it
on the page's window. A refusal of the backtest's draft (`invalid` with `/draft/…` fields) targets
the fields as the preview's did.

**Save paused, Pause and Resume.** Save paused (a new rule only, left of Save rule) is the create
with `{paused: true}` (`?paused=true`, one write: no second request can be lost between the
create and a pause); the rule page then announces "Saved version 1 · paused". The header shows a
**Paused** chip (`StateEncoding.unknown`, as the Rules list shows a paused rule) while the head is
paused, and the ⋯ menu holds Pause rule or Resume rule, disabled when managed, saving or locked.

**Pin.** `PinDialog` lists, once a board is chosen, **New chart on this board** first ("A line
chart of the rule's queries, in the board's first section"; disabled with "Needs the condition on
query A or on an expression" when `newPanelRefusal(spec)`: the closure of the condition's ref is
one query whose ref is not A), then the board's charts as before; Pin hands the page a `PinTarget`.
`runLinkIntent` (`src/pages/alerts/linkIntents.ts`) pins with `pinAlertRuleLink(uid, etag,
pinBody(spec, target))`: `{board, panel, refs: [condition.ref]}` or `{board, newPanel: true}`. The
link's state is the answer's `linkStatus`, so a chart that shows another query reads "≠ This chart
shows a different query" from the pin's own answer, and a new chart "In sync". A new chart
invalidates `['board', tenant, board]` and `['boards']`. `pinRefusal` reads the route's refusals:

| Answer | Notice |
|---|---|
| `rule.pin.duplicate` | Already pinned |
| `rule.pin.lang.mismatch`, `.panel.refMissing`, `.links.tooMany` | the chart queries another language; the chart lacks a query the condition reads; at most 8 panels |
| `rule.pin.panel.unknown`, `.panel.notData` | the chart is no longer on the board |
| `rule.pin.board.unknown`, `.board.full`, `.newPanel.ref` | the board no longer exists; the board holds the most charts it can; a new chart needs the condition on query A or on an expression |
| `ForbiddenError` (no `board.read`, or no `board.write` for a new chart) | you cannot change this board |

After a 409 round the notice is wrapped ("The rule changed: …") with Pin again. A pin with no
answer (network, 5xx) is never sent again: the rule is read again and that read becomes the head,
so the Boards card shows the link if it was made ("The pin may not have been saved. The rule was
read again"); a new chart's board queries are invalidated as for a pin that answered. If that read
fails too, the pin is unresolved (`LinkNotice.checking`): the card says "Checking the pin…" with
**Read the rule again** (a read only, never the pin), Pin, Detach and Detach all are disabled with
the same reason, and the first read that answers, the button's or a refetch of the rule's query
after the pin (`dataUpdatedAt` past its time), becomes the head and resolves it. Editing stays
open meanwhile, so the read is reconciled against the draft as it is when the read answers: a
clean draft takes the whole head; a dirty one keeps its edits and takes the head's links (into the
draft and its base). If nothing but the links changed on the server (the lost pin), it also takes
the head's version and ETag; if anything else changed (`sameButLinks` false: someone else saved),
it keeps its own version and ETag and only shows the new links, so Save meets their change as a
409 and opens the conflict dialog instead of overwriting it.

**Stub.** `StubApi` keeps `paused` on the rule (the ETag moves on a pause or resume, the version
does not; a paused rule's list state is `paused`), binds the paused flag into a create key's hash,
and answers the pin route in the server's order of checks: the target's shape, an unknown ref,
`links.tooMany`, `duplicate`, `newPanel.ref`, then `board.unknown`, an existing chart's
`panel.unknown`, `panel.notData`, `lang.mismatch` and `panel.refMissing`, a new chart's
`board.full`. A new chart is `al-` and 8 characters, titled as the rule, a line of the closure's
queries, 12 × 8 below the last panel of the first section (else of the top-level panels), saved as
the board's next version; its link is sourced from that version.

**Tests.** `src/alerts/useRuleBacktest.test.tsx` (the notice's order and the fetch gate, the
drawer still reading an unsupported condition, the default span), `rulePanel.test.ts`,
`links/pin.test.ts` (bodies and refusals); `src/pages/alerts/RuleEditorBacktest.test.tsx` (the row
replaces the preview, the handle commits with no read, each condition's spans, the fall-back, the
Fired row, read-only when managed, Save paused, its lost answer, Pause and Resume);
`PinDialog.test.tsx` (the route, drift from the pin's answer, the new chart, a lost answer);
`src/pages/board/PanelAlertEditor.test.tsx` (the drawer through the shared hook);
`src/api/StubApiLinks.test.ts`; `e2e:standalone-rule-editor`; `golden:rule-editor`.

## Finding rules (#529)

Over the list is the row of the [boards and query pages](query-frame.md#other-pages-of-these-parts) (`Bar`). At its left, the search
(`FilterField`, as on the Boards page) and the link facets (**All**, **Linked**, **Standalone**, each with its count over every other
filter), and under them the filters as chips, with the name in the field ("Board All"). At its right, **Import**, **Export** and
**New rule**:

| Control | URL key | Values |
|---|---|---|
| **Board**, **Team**, **Folder** (`FilterCombo`) | `board`, `team`, `folder` | one uid of `^[a-z0-9-]{1,40}$`; a value off the pattern reads as none |
| **Kind** (`kit/Select`) | `kind` | All, Threshold, Absence (the v1 kinds) |
| **Severity** (`kit/Select`) | `severity` | All, SEV1 to SEV4, each with its severity glyph |
| **State** (`kit/Select`) | `state` | as [below](#rule-state-in-the-list-576-part-a) |
| **Clear filters** (a button, shown while any of the first five is set) | removes `board`, `team`, `folder`, `kind` and `severity` | |

`readRuleListParams` and `writeRuleListParams` read and write the eight keys; only non-default
keys are written, and the search is sorted by key so one filter set has one URL. A filter change
pushes a history entry (Back undoes it). The list request sends `board`, `team` and `folder` as
given and `kind`, `severity` and `state` as one-element lists. Opening a rule keeps the time
Context and drops every list key. With no rules at all the room shows **No rules yet**; with
filters that match none, **No rule matches**.

**`FilterCombo`** (`src/pages/alerts/FilterCombo.tsx`) is the Board, Team and Folder filter. It
follows `MetricPicker`: React Aria's `ComboBox` in the kit `Popover`, open on focus, with the rest
of the page `inert` while the list is open (`inertOutside`). Focusing empties the input and shows
the current choice as its placeholder. Typing searches the server 150 ms after it stops
(`FILTER_DEBOUNCE_MS`) through React Query (`['ruleFilterOption', field, q]`, one
`useInfiniteQuery` over the route's `next`); nothing is filtered in the browser. Each option shows
its label and its detail in mono (a folder's uid; a board's folder title and uid, which tells
same-titled boards apart); its accessible name is "label · detail". While `next` is set the last row
is **Show more**: choosing it, or scrolling it into view (`IntersectionObserver`), loads the next
page and keeps the list open. Choosing an option writes its value to the URL and closes the list;
Escape on an empty input removes the filter. A value that arrives in the URL is shown by its
option: `ruleFilterOptions(field, value)` is paged until the option with that value is found or
the pages end (`['ruleFilterOptionValue', field, value]`; the lookup is aborted when the value
changes or the room is left); a team needs no lookup. A value that no page holds (unknown, or only
on rules or boards the caller cannot read) is shown as it is, and the list then says **No rule
matches**; while the lookup runs, the raw value shows too. An error in the options
read shows **No matches**.

**Columns.** Each row gains **Owner team** (`data-owner-team`, the item's `ownerTeam`; `—` from a
previous release) after Severity, and the **Links** cell is `LinkCell` (`data-link`):
**Standalone** (`standalone`) when the rule has no link, **1 board** or **‹n› boards** (`linked`)
from `links.boards`, and **Linked** when a previous release sends no `boards`. A link state comes
first (#579): **≠ Drifted** (`drifted`) when `links.drifted` > 0, else **Unlinked · ‹reason›**
(`unlinked`) when `links.unlinked` > 0, each in its state's colour through `StateEncoding`. The
**Unlinked** and **Drifted** facets beside the link facets set `link=` and show `facets.unlinked`
and `facets.drifted` (blank from a previous release).

A column is there only as long as it has room (`ROOM` in `RulesPage.tsx`, by the width of the page): with less of it first **Kind** and
**Version** go, then **Updated**, **Last evaluated**, **Links**, **Owner team** and, on a phone, **Silence**. The rule's page has all of it:
its head says when the rule was changed and last evaluated (`data-rule-times`). **Last evaluated**, **Owner team**, **Links** and **Updated**
grow with the page, and a text that is cut all the same is whole in its tooltip. Where a rule has the badge of its source, the columns go
earlier (`BADGE`), and the badge stands under the title when it has no room beside it. Under 320 px, as on a small phone or beside the open menu, **Severity** is under the state and a title wraps, whole. The page keeps the set of columns and not its width
(`useWidth` with `atLimit`), so a resize renders the list only when a limit is crossed. The dialog of **Silence** belongs to the page
(`SilenceDialog`), not to the row: it stays with what is typed when the column or the row goes. If its button is gone as it
closes, the focus goes to the rule in the list, to the first one, or to the search (`returnTo`).

**The stub** (`src/api/stub/rules.ts`) filters as the server does (every stub rule is in the root
folder; a board filter needs a live board of the stub), evaluates each link against its board's head
on every answer ([below](#drift-compare-and-re-sync-674)) and answers `options(field, q, cursor, limit)`
in keyset pages by label then value. `localStorage['pulsus-dash.stub.rules']`, a JSON array of rule
specs, creates those rules when the stub's rule store first loads (the INP scenario below); a spec
a save would refuse is skipped, and HTTP builds compile the hook out. `pulsus-dash.stub.ruleStates`, an array beside it, says what
each was found in (`StubRuleState`) and what manages it (`managedBy`).

**INP.** `bench:inp-rooms` (`e2e/perf-inp-rooms.spec.ts`, Chromium, report-only, T05 §7.1) has a
sixth document, the Rules room over 85 stub rules: search and Escape, Linked and All, each of
Board, Team and Folder (open and choose), Kind and Severity (open and choose), and Clear filters,
17 interactions against the 200 ms budget (PRF-033).

## Rule state in the list (#576 part A)

Each row of the Rules room shows the rule's **State** and **Last evaluated** columns from the list
item (`AlertRuleListItem`, [alert rules API](../server/alert-rules-api.md)): `RuleStateTag` draws
the state's glyph and name, with the count of instances in that state when there are any (`■
firing · 3`), in the state's colour from `theme/stateEncoding` (normal and resolved ok, pending
watch, error degraded, firing failing, no data and paused unknown), never colour alone, and, in a line below the rule (`dataNote`), **Data stopped since …** when that goes for alerts that fire (`alerts/dataStopped.ts`, `dataStopped` of the API; `openOutside`, what is open outside after the hour, is a line below the rule and on its page, `outsideText`; also on the rule's page, in the panel's rows and, as ⊘, on its badge), **no data now** when the last evaluation found none and the
state isn't `nodata` itself; the cell
carries `data-rule-state`. **Last evaluated** is the age, with the exact date and time in its
tooltip, or **Never** (`data-last-eval`). It and **Updated** count from the moment the list was read
(`readAt` on each page of the answer), not from the time bar's anchor, which can be of another day (#820).
**As of** in the head of the list says when that was, with both ends when the pages were read a minute or more
apart. The ages do not count on by themselves: a rule may have been evaluated since. Every loaded page
is read again on **Refresh now**, on each auto-refresh tick, on a new time range and on a return to
the tab. The list shown stays meanwhile, and also when the read fails or doesn't
answer within 60 s, with a notice and **Retry**. The **State** select
(`kit/Select`) in the filter row writes `state` to the URL (one of the seven states; **All**
removes it) and the list request sends it as `state`. A list item of a previous release's
replica (no `state` or `counts`, during a rolling upgrade) shows `—` in both columns; the client
types these fields as optional (`AlertRuleListItem`), and `RulesPage.test.tsx` renders a recorded
previous-release answer (`src/api/testdata/rule-list-schema15.json`). The stub keeps a rule's state with
`StubApi.setStubRuleState` (tests and the demo); a rule it never set is `normal`.

## Linked rules on board panels (#526 part A)

A board shows, on each panel, the rules linked to it: a badge in the header, the panel menu's
**Alerts (n)**, a list of the rules and the same rows in the Inspector. How to use them is in
[Alerting](../user/alerting.md#alerts-on-panels); the route is the
[board overlay read](../server/alert-history-api.md#board-overlay-read). The chart layer (the
alert line, lanes, glyphs and problem series) is [part B](#the-chart-layer-526-part-b). Designs: ALR-040 (board panels), ALR-091,
ALR-092 and ALR-094 in [07 Alerting](../../designs/product/07-alerting.md); T16-035 in
[T16](../../designs/technical/T16-alert-evaluator.md); T27-009 (problem series) in
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md).

| Path | What it holds |
|---|---|
| `src/alerts/boardAlerts.ts` | `useBoardAlerts`, `BoardAlertsContext`, `usePanelAlerts`, `rulesByPanel`; `useOverlayRead` (the cache policy shared with Explore's read), `useAlertsList` (a list's open state, the rule it opens at and its opener), `useSessionTenant` |
| `src/alerts/states.ts` | `ruleStateText`, `orderRules`, `panelBadge`, `severityHealth` |
| `src/alerts/ruleChip.ts` | `ruleChip`: the condition chip; `overlayCondition`: a rule's condition as the wire carries it |
| `src/alerts/problemKeys.ts` | `problemSeriesKeys`: the displayed keys of a rule's problem series; `outcomeProblems(outcome)`: a board panel's `problemsOf` |
| `src/alerts/linkIntent.ts` | `detachFromPanel` |
| `src/boards/mergeRuns.ts` | `displayedSource`: a displayed series' source ref and raw key |
| `src/pages/board/PanelAlertBadge.tsx`, `PanelAlerts.tsx` | the badge; `PanelAlertsTool` (badge and list), `PanelAlertsList` (its `label` names the dialog), `AlertRuleRows`; with `BoardAlerts.explore` a row shows the matched refs and the note, and Open rule only (#647) |
| `src/inspector/AlertsSection.tsx` | the Inspector's Alerts section |
| `src/api/HttpApi.ts`, `StubApi.ts`, `stub/overlays.ts` | `getBoardAlertOverlays(uid, window, prior?, signal?)`; the stub answers its rules linked to the board (each link evaluated, unlinked ones left out; the state of `setStubRuleState`, no history) |

**The read.** `BoardPage` calls `useBoardAlerts(tenant, uid, enabled)` once for the board and
provides the result through `BoardAlertsContext`; it is enabled once the board's time is ready and
it has a panel. It reads through `useOverlayRead`, which Explore's read shares. The query key is `['data', 'alerts', tenant, scopeEpoch, uid, fromMs, toMs]`, so a
window or scope change is a new entry and a late answer of an old window fills only its own; Refresh
now, as every `['data']` query, reads it again; it polls every 15 s while the page is visible
(until the live feed, #640); an entry of a window no longer shown goes after 60 s. Each read passes
the entry's last answer as `prior`: `HttpApi` sends its ETag as `If-None-Match` and a `304` resolves
to `prior` itself, so the cache commits nothing and no panel renders. While a new window's first read runs, `useOverlayRead(…, keep)` gives the
last answer of the same tenant, scope and board where it covers the new window (#856): it begins no later and ends at most a minute (`KEPT_GAP_MS`) before it. So a
refresh or a zoom in doesn't take the lanes' band away and bring it back. The time since that answer's end is `unknown` on a rule's lane, unless its last state
runs on (`sinceRead`). Over any other window there is nothing until its own answer, as an empty lane says that nothing fired; nor is there after a failed read. Explore keeps nothing: there a pending run hides every rule.

**Fail closed.** The read has no retry. Its first failure that is not an abort sets `failed`: every
badge, menu entry and Inspector row goes at once (react-query keeps the last answer, which is not
shown), an open list says **Alerts unavailable**, and the board's notice
(`[data-board-alerts-notice]`) says **Alerts could not be loaded.** The next read that succeeds
brings them back.

**Order and badge.** A panel's rules are ordered by state (firing, error, nodata, pending,
silenced, maintenance, paused, normal), then SEV1 to SEV4, title and uid. The badge is the first
rule's glyph and name, with the rule count when there is more than one (`● Firing 2`). Firing takes
the worst firing severity's health from `theme/stateEncoding` (SEV1 failing, SEV2 and SEV3
degraded, SEV4 watch), Error and NoData unknown, others muted; Firing and Silenced are filled at
`opacity.tag`. `≠` shows when any link has drifted. The badge's name is "Alerts: ‹state›, ‹n›
rules[, query changed]".

**Rows.** Each row (`[data-alert-rule]`) shows the state, title, severity, the condition chip in
the panel's unit (`⚠ SEV2 > 1.5 s · 5m`; `inside 0.4k–1.6k`; `increase 10% over 15m`; `no data for
10m`; other types `⚠ ‹SEV› ‹type›`; ` · ‹for›` left out when it is 0) and the link state
(`linkStateTexts`: **In sync**, **Not checked**, or the drift messages with `≠`, in the degraded
tint). **Edit** opens the rule in the panel's alert window on a board
([below](#authoring-on-the-chart-527-part-a)); **Open rule** goes to
`/t/{tenant}/alerts/rules/{uid}`. A drifted row adds **Compare** and **Re-sync…**: on a board they
ask `authoring.open({kind: 'link', panelId, uid, view})`, which mounts the link's dialog over the
board ([below](#drift-compare-and-re-sync-674)); with no authoring (a bare Inspector) they go to the
rule's `#links`. **Detach** asks
first, then reads the rule and saves it with `detachFromPanel` (the link of this board panel
removed, every other kept), reading it again and retrying up to four times on a `409`; the board's
live region announces the outcome and the read is refreshed. **History** is a link to the history of the rule over the
page's range, and over the rows one of all the panel's rules (repeated `rule` keys); **Silence** is
disabled ("Not available yet").

**Problem series.** `problemSeriesKeys(outcome, ref, raw)` keeps a displayed series whose source
ref is the rule's ref and whose raw key is a problem key: a merged run's keys are turned back with
`refKey` (`displayedSource`), a single run's are raw. Without a ref (`condition.ref`, else the
rule's single query ref) there is none. Part B draws them.

## The chart layer (#526 part B)

A board panel whose chart has a time axis draws its linked rules on it (a bar chart its lines and chips, [below](#bars-646); a heatmap and a state timeline
no line, [below](#cells-856)): the alert lines and chips, the alert lanes
with their ⚠/✓ marks and 🔇/🛠 cues, the firing tint and range areas behind the series, and the
problem series stroked last. How to use it is in
[Alerting](../user/alerting.md#on-the-chart); the renderers' part is in
[the engine](engine.md#a-board-panels-alerts-526-part-b), the DOM layer's parts in
[charts](charts.md#a-board-panels-alert-layer-526-part-b). Designs: ALR-092, ALR-093, ALR-040
(board panels, line) in [07 Alerting](../../designs/product/07-alerting.md); T27-013 (a)–(c),
T27-009 (c) and T27-010 in [T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md).

| Path | What it holds |
|---|---|
| `src/alerts/overlays.ts` | `alertModel(rules, fmt, problemsOf, noteOf?)`, `foldLane`, `ruleRef`, `PanelAlertModel`, `LaneSpan.note`; `alertedSpec`, `sumsOf` ([kinds](#cells-856)) |
| `src/pages/board/AlertLayer.tsx` | `AlertLayer`, `useUnitFormat`, `useExploreAlertModel`, `PanelChartAlerts` |
| `src/pages/board/EventPicker.tsx` | the alerts of a pressed mark (#793), lazy |
| `src/pages/board/AlertShown.tsx` | the alert that a board was opened for (#793) |
| `src/pages/board/usePanelAlertModel.ts` | `usePanelAlertModel` (apart from the layer, so Explore does not load the board's merge) |
| `src/pages/board/PanelFrame.tsx` | the model per panel, the spec's `alerts`, the overlay, the legend's lead and ⚠, the list opened at a rule |
| `src/pages/board/PanelAlerts.tsx` | `PanelAlertsTool`'s `focusRule`: the row of that rule takes focus as the list opens |
| `src/explore/seriesRows.ts` | `sortRows(rows, sort, lead?)`: the lead rows first among ties |

**The model (`alertModel`).** Null without rules. The rules in part A's display order:

| Item | Rule |
|---|---|
| Lines | A `threshold` rule (op `above`, `below`; `[value]`) or a `range` rule (op `inside`, `outside`; `[low, high]`) with finite bounds draws; the first 8 in rule order, the rest counted in `moreLines`. Each has the condition chip in the panel's unit and its severity's health |
| Lanes | Rules 1–3 a lane each (no spans: an empty track). From 4 rules, lane 4 is `foldLane(rules[3…])`, `folded` = their count whatever their activity (4 rules: 3 lanes and "+1") |
| Fold | At each instant the worst span state (firing, error, nodata, pending, silenced, maintenance, unknown), ties to the worse severity, then the rule order. Each piece keeps its rule, title, health and its rule's own span (`src`); the marks are every folded rule's |
| Count `n` | An open span: the rule's latest step; a closed one: the latest step before its end (the count in effect at its start, or the last change before its end). `null` when that step's count is unknown |
| Tint | The union of every rule's `firing` spans (folded ones too): at each instant the worst severity's health; equal neighbours join; no cap (the renderers merge per pixel) |
| Areas | Per drawn range line: inside `{lo: low, hi: high}`; outside `{lo: null, hi: low}` and `{lo: high, hi: null}` |
| `laneRows` | The lane count (0–4) |
| Problem keys | For each `problem: 'exact'` rule, `problemsOf(rule)`, unioned in rule order; on a board `outcomeProblems(outcome)`: `problemSeriesKeys(outcome, ruleRef(rule), problemKeys)`; `ruleRef` is the condition's ref, else the rule's single query ref, else none |
| Notes | With `noteOf` (Explore, #647), a rule it gives a note draws no line, is not counted in `moreLines` and adds no problem key; its lane, marks and tint stay, and its `LaneSpan`s (a fold's pieces too) carry `note`. The layer ends such a span's option name and tooltip with ", threshold on query C". Without `noteOf` every `note` is null |
| `truncated` | Any rule hit a cap of the read |

**Where it is drawn.** `DataPanelFrame` computes the model with `usePanelAlertModel(rules, unit,
outcome, drawn)` (memoised on the rules object, so a `304` keeps the model, the spec and the layer)
and passes it to the board body and to full screen; the editor preview and the alert window get
none. `PanelChart` drops it in Edit mode and for every kind without a time axis (`marksTime`). With a model, the spec sent to
the renderer gains `alerts` (`alertedSpec`), the `overlay` adds an `AlertLayer` under the display
thresholds' handles, and the legend sorts with the problem keys as `lead` and prefixes those rows'
names with `⚠`.

**Fail closed.** The model is built from `usePanelAlerts`, which is `[]` after a failed read: no
model, so no `alerts` in the spec (no tint, areas or lane band; the plot takes its full height), no
layer, and the legend in its own order.

<a id="bars-646"></a>**Bars (#646).** `usePanelAlertModel` makes the model for `line`, `bars` and `barchart`. On **`bars`** (time buckets) the spec gets
the same `alerts`, without the problem series, and the layer is the line's. With more than one series drawn they are a stack, whose axis has the
sum: then `AlertLayer`'s `axis` is null (no line, the chips at the top) and the underlay has no areas. The same on a log volume, and while
the summary's `binned.by` is `sum`: the bars add up several steps, and the engine leaves the areas out itself. A bar that is the highest of several
steps (`highest`, #849) is a value of the series, so the line and the areas stay. On a **`barchart`** the layer is
`CategoryChart`'s `overlay`: only lines and chips, as there is no time axis (`summary.kind`). `axis` is `x` for bars that lie: `StaticValueLine`
turns the line upright and off the axis its chip has → or ←. `chipRoom` places the chips by `FrameSummary.bars`, how far each bar
and its value reach and how thick they are: at the top of upright bars, in the rows of lying ones, where they hide nothing, between two bars too; as many as have room, else none.
A model that isn't `single` (a reducer other than `last`, `first`, `min` and `max` over a range) has `axis` null. Over both kinds the line has an edge in the surface's colour (`cased`), to be seen on a filled bar.

<a id="cells-856"></a>**Heatmap and state timeline (#856).** Their whole plot is cells, so nothing stands over it: the marks have a 12 px row of
their own under the plot (`markRowOf`), and the lanes hang from its foot. `AlertLayer` draws no line and no chip there, and nothing without
`FrameSummary.alertBand` ([charts](charts.md#a-board-panels-alert-layer-526-part-b)). Which kind takes part is said in two places:

- `marksTime(kind)` (`engine/canvas2d/layout.ts`): line, bars, heatmap, state timeline. The board, the frame's `overlay`, `AlertShown` and Explore ask it.
- `alertedSpec(spec, paint, sums)`: what the kind's renderer gets. Line: everything. Bars: no problem series, and no areas when `sumsOf` says that the axis
  has sums (a stack, counts of log lines). Heatmap: the tint and the lanes' band. State timeline: the band alone, as a tint would be in its
  rows' colours. Any other kind, and a panel without rules, keeps the very same object.

A further kind joins with a linear time axis from the summary's `fromMs` to `toMs`, drawn by Canvas 2D in 2D: give its spec `alerts`, its name to both
functions, and pass the band to its layout. A kind without a time axis (stat, gauge, pie, histogram) has the badge only.

**From a mark to its alert (#793).** The marks are drawn from the overlay read alone, one a board, whatever the number of its panels:
nothing else is read until a mark is pressed. `ChartFrame` hands its `overlay` a `PressClaim`. When a pointer goes up
where it went down (never farther than 4 px in between, no key held, not on a button), the frame asks it at that point, and `true` keeps the
engine's `select` of the same press from inspecting. So no DOM target lies over the plot and a drag from a mark is
the chart's. `AlertLayer`'s `hit` finds a group of marks (16 px box) or the spans of a lane (± 3 px, and 7 px under
the lanes); a touch reaches 12 px further, over all lanes, and above that the plot is the chart's. A grouped cue stands for all its spans. A span wide enough to be meant stands alone, else all under the
pointer count together. `askOf` makes the question, and `EventPicker.tsx`, a chunk of its own, reads the event list
once: at most 50 events, of the spans' rules, range and states, of which it keeps those that ran in one of the spans, or that begin or
end at one of the marks. What the card says is only what the overlay proves: an onset has its rule's end (`untilMs`: the next ✓, or the step
to no firing instance; null while the last span is open and fires; absent when not known). Spans of one rule never read as several alerts,
as one alert has several when it was silenced twice or a fold cut it. One navigates; several, none and a failure open a popover. `ChartFrame` holds it (`PressClaim.open`), so it stays while a refresh
reads the next overlays and the lanes are gone; a new press on the chart closes it. The page of one alert passes no claim, so
there the marks are a picture.

**From an alert to its chart (#793).** `boardAt` writes the board's address with `alert=<rule>.<instance>.<at>` and `panel=<id>`.
`AlertShown.tsx` reads the event, expands the panel's section (an `expand` override), scrolls to the panel, or to its placeholder far from the view (#652), and focuses it once it has mounted, once for an
address, reads an alert that runs again every 15 s and with Refresh, and gives `AlertShownContext` to the layer, which draws a bracket (`[data-alert-focus]`) round the time in the rule's
lane. Its line over the board leads back; × removes both keys. An event that can't be read marks nothing; a panel that is gone is said, and so is a kind of chart that marks no alerts.

**Opening the list at a rule.** A chip, Enter on a pending or unknown span, or **+n more** calls `onOpenRule(uid |
null)`. On the board the panel remembers the focused element and opens the header's list with
`focusRule` set; at full screen the same list opens over the dialog (`PanelFullScreen`'s `over`),
anchored at the chip or timeline that opened it, and full screen stays open. `AlertRuleRows`
focuses that rule's row (`tabIndex=-1`) a frame after the dialog's own first focus. Closing the
list puts focus back on the opener; the timeline keeps its active option.

## Alerts in Query (#647)

Explore shows the rules covering the query on screen (ALR-040): the badge and list in the Result
toolbar, and on a chart with a time axis (`marksTime`) the board panel's alert layer and underlay. How to use it is in
[Alerting](../user/alerting.md#alerts-in-query); the route is the
[Explore overlay read](../server/alert-history-api.md#explore-overlay-read). Designs: ALR-040 in
[07 Alerting](../../designs/product/07-alerting.md); T16-032 and T16-035 in
[T16](../../designs/technical/T16-alert-evaluator.md); T27-013 and T27-009 (c) in
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md).

| Path | What it holds |
|---|---|
| `src/alerts/exploreAlerts.ts` | `EXPLORE_REFS`, `exploreHashes(lang, text)`, `useExploreAlerts(tenant, lang, shown, current, timed)`, `exploreNote(rule)` |
| `src/pages/board/AlertLayer.tsx` | `useExploreAlertModel(rules, unit, result, timed)` |
| `src/pages/explore/ExploreAlerts.tsx` | `ExploreAlertsTool` (badge, list, unavailable chip), `useChartAlerts` (the spec's underlay, the layer as `overlay`, the list state) |
| `src/pages/explore/ResultCard.tsx`, `LogsMetricCard.tsx` | the tool, the spec's `alerts`, the `overlay` with `AlertLayer` (panel id `explore`) |
| `src/pages/explore/prom/PromPage.tsx`, `LogsPage.tsx` | the shown query, the read, the table's lead and ⚠ (Metrics) |
| `src/explore/useExploreRun.ts` | `ExploreRun.current`: the shown outcome is the current key's own settled answer |
| `src/api/HttpApi.ts`, `StubApi.ts`, `stub/rules.ts` | `getExploreAlertOverlays(tenant, hashes, window, prior?, signal?)`; the stub's `StubRules.explore(hashes, tenant)` matches its rules by hash and answers them through `stubOverlays` |

**The hashes.** `exploreHashes` is `queryHash([{ref, lang, text}], [ref])` (the link hash of
T16-032, [above](#linked-rules-on-board-panels-526-part-a)) for each ref A–D, since a rule may hold
the query as any ref. A query that is not an expression is its own closure, so the four canonical
forms differ in one ASCII byte: the text is escaped and encoded once and only the ref byte changes
(≤ 0.2 ms for a 4 KB query, about 0.1 ms measured). The server compares hashes only; no query text
travels.

**The read.** `useExploreAlerts` is enabled only while `shown` (the query of the displayed result)
equals `current` (the URL's `q`) and the chart has a time axis (`marksTime`, #856) and shows its 2D view (`useFlat`, from the
chart's `onView3d`: the 3D view and its morph read and show nothing). A bar chart and a pie are planned as a line, so they have the badge; a stat reads nothing. The pages pass `shown` only
for the run's own settled answer: on Metrics while `run.current` (the shown outcome is the current
key's data, not a kept or placeholder one, with no fetch in flight, no error, and the range store's
view not behind: a same-key rerun or refresh reads nothing before its refetch begins), on Logs while the
pager's state is a `series` answer and the kept series is that answer. So a rerun of the same text,
a new window or another text hides every rule at once while pending and after a failure, with no
request, and no rule is read or drawn for a window the chart does not show. Typing writes the
draft only, so no keystroke reads. The key is `['data', 'alerts', 'explore', tenant, scopeEpoch, lang, hashes[0],
fromMs, toMs]` (the other hashes follow from the first); as the board's, it polls every 15 s while
visible, sends the key's own last answer as `prior` (a `304` is that same object, so the model, the
spec and the layer are kept), drops entries after 60 s and does not retry: the first failure that
is not an abort sets `failed` and the rules go (fail closed).

**The model.** `useExploreAlertModel` is `alertModel(rules, unit format, problemsOf,
exploreNote)`. `problemsOf` is the keys of the result's series among the rule's `problemKeys`
(one query: a displayed key is its raw key). `exploreNote` is null when `ruleRef(rule)` is one of
the matched refs (`panel.refs`); else "Threshold on query C", or "Threshold on another query of this
rule" when the rule names none: such a rule draws no line, since its threshold is not on this
query's scale.

**The tool.** `ExploreAlertsTool` renders `PanelAlertBadge` and, when open, the board's
`PanelAlertsList` named "Alerts on this query", under a `BoardAlertsContext` of its own with
`explore: true`: each row shows state, title, severity, the chip in the chart's unit, "Matches ref B"
when the matched refs are not exactly `[A]`, the note, and **Open rule**
(`/t/{tenant}/alerts/rules/{uid}`). Explore holds no link, so there is no Edit, Detach or Re-sync. A
failed read renders the `role="status"` chip **Alerts unavailable** (its `title` the hint) instead,
and an open list closes when the rules go. `useChartAlerts` gives the card the spec with the
underlay (`alertedSpec`), the `AlertLayer` overlay and `useAlertsList`'s state: the layer's `onOpenRule` remembers
the focused element and opens the list at the rule, whose row takes focus a frame later; closing
returns focus there and forgets it, so a later opening from the badge returns to the badge. On Logs the tool sits in a row above the chart, shown with rules, after a
failure, or while its list is open.

## Authoring on the chart (#527 part A)

Alerts are made and edited on a board panel, and from the Inspector on a board or in Explore. How
to use them is in [Alerting](../user/alerting.md#alerts-on-panels); the routes are the create, the
save and the [batch create](../server/alert-rules-api.md#batch-create). The backtest drawn on the
chart, the threshold handle, the lanes, the rule switcher and drag-to-create are
[below](#the-backtest-on-the-chart-673); drift, Compare and Re-sync are
[below](#drift-compare-and-re-sync-674). Designs: ALR-010, ALR-089, ALR-090,
ALR-095 (the drawer, Save and Esc) in [07 Alerting](../../designs/product/07-alerting.md); T16-031
and §4.17 (promotion, the inline editor) in [T16](../../designs/technical/T16-alert-evaluator.md);
T25-015 in [T25](../../designs/technical/T25-inspector-and-pivots.md).

| Path | What it holds |
|---|---|
| `src/alerts/seed.ts` | `AlertSeed` (the inspected series' key, labels and source ref, its `entity_id`, the window, a threshold), `seedFromInspect`, `withSeriesFilters`, `seriesValuesOf`, `prefillWithSeed` |
| `src/alerts/fromPanel.ts` | `PanelSource`, `addAlertBlock`, `defaultConditionRef`, `suggestThreshold`, `visibleValues`, `ruleVarsOf`, `draftFromPanel`, `linkedSpec`, `promoteRows`, `promoteTitle`, `promoteSpecs` |
| `src/alerts/submission.ts` | `useSubmission`, `RETRY_WINDOW_MS`, `CLOCK_MARGIN_MS`, `withinWindow` |
| `src/alerts/authoring.ts` | `AuthoringRequest`, `AlertAuthoring`, `AlertAuthoringContext`, `AlertWindowPanelContext` |
| `src/boards/editorState.ts` | `savedPanel(state, id)`: the head's data panel when the draft holds it unchanged |
| `src/pages/board/PanelAlertAuthoring.tsx` | `PanelAlertMenuItems` (the menu's items), `PanelAlertMount` (the window or dialog of the open request) |
| `src/pages/board/PanelAlertEditor.tsx`, `PromoteThresholdsDialog.tsx`, `SubmissionNotice.tsx`, `AlertAuthoring.module.css` | the alert window, the promote dialog and their pending and unresolved notices |
| `src/pages/alerts/SeriesMatcher.tsx` | the Entity chip and **Only this series** (the window and the rule editor) |
| `src/api/HttpApi.ts`, `StubApi.ts`, `stub/rules.ts` | `createAlertRules(specs, key)` (`POST …/rules/batch`); `ReplayForbiddenError` (403 `idempotency_replay_forbidden`); the stub's batch keys (replayed, cross-checked with the create's) |

**Entries.** `BoardPage` holds the request (`{create, panelId, inspect?}`, `{edit, panelId, uid}`
or `{promote, panelId}`) and provides `AlertAuthoringContext`; the panel frame reads only
`AlertWindowPanelContext` (the open panel's id), so a draft edit renders no panel. The value's
`savedPanel` reads the board when asked. The panel menu's **Add alert…** and, on a panel with
display thresholds, **Promote thresholds to alerts…** are refused while `addAlertBlock` says so,
with the reason as a muted second line: `unsaved` (the panel differs from the saved board; an alert
links to a saved panel, ALR-089), `logs` (a LogQL log list), `variables` (a variable it uses is
not ready), `tooMany` or `noValues` ([a listed All](#a-listed-all-888)). The Inspector's **Create alert** on a board asks the same, shows a refusal under the
chip for 4 s, else opens the window with the inspect; in Explore it builds the widened prefill and
navigates. A row's **Edit** (the badge's list, the menu's list, the Inspector's Alerts) opens the
window on the rule; outside a board it links to the rule page.

**The seed and the draft.** The window opens from a seed fixed at open: a board inspect's series, of a line, a single number or a tile
(its displayed key and source ref, `displayedSource`), its `entity_id`, the window, and
`suggestThreshold` over the series' visible values (above: the largest rounded up to two
significant digits; 1.437 → 1.5), else over the default ref's (the first expression, else the
first query). `draftFromPanel` copies every panel ref at `planStepMs = max(1000, the run's step)`
(no step before a run: the rule plans at its interval), a threshold above the value on the seed's
ref, the variables as the panel sends them (`ruleVarsOf`: a value `[v]`, values, All as `[]` with
its regex in `varAll`, T16-034) and the board's filters; the title is the panel's. The save is
`linkedSpec`: the queries pruned to the closure of the condition's ref, and one link `{board,
panel, refs: that closure, origin: true, source: {boardVersion: the version seen, queryHash: the
panel's hash over the ref}}`.

<a id="a-listed-all-888"></a>

**A listed All** (#888, ALR-098, T16-034). For a variable whose All is [the values it lists](boards.md#all-as-the-listed-values-888)
`listedAll` (`alerts/listedAll.ts`) says what the rule watches, once, as the window opens (`PanelSource.listed`):

| Uses in the panel's queries | The rule | The window says |
|---|---|---|
| each the whole value of a `=~` matcher | `[]` with `varAll` `.+`: every value of the label | "Watches every value of ‹label›, new ones too. Its number can differ from the panel's.", with **Only today's n values** (`bindListed`) |
| the same, over 200 values | the same | the same, without the choice: a rule holds at most 200 values |
| any other use | the listed values | "Watches the n values of ‹label› there are now. New ones aren't watched." |
| any other use, over 200 values | refused: `tooMany` | the reason, in the menu |

All of the panel's queries count, whatever the condition names, so the choice doesn't change with the condition. A list without a value
is refused (`noValues`). Promoted thresholds take the same choice. A re-sync that would bring such a use to a rule on `.+` is
[refused](#drift-compare-and-re-sync-674). `ListedAllChoice` draws it in both windows.

<a id="a-typed-text-888"></a>

**A typed text** (#888, ALR-098, T16-034). A rule binds the text of a [text variable](boards.md#text-variables-888) as the panel sends it: `[text]`, or `[]` with `varAll`
`(?:text)` for a pattern. `alerts/typedText.ts` has the words: `typedTexts` (`PanelSource.texts`, once, as the window opens) and `typedSentence`, which `TypedTexts` draws in
both windows; and `boundRows`, each variable of a rule in words, in the drawer's Variables and over the queries of the rule editor. A rule doesn't store that a pattern was typed:
`readPattern` knows it by its group, so a typed `.+` is `matches “.+”` and never "every value". `[]` without a marker is "no value", or "one alert per value" for the
fan-out's variable. A text that isn't sent refuses the rule (`pattern`).

**The window.** `ModalDialog size="workspace" icon="bell"`: the panel's own `PanelBody` on the left
(the run kept going while it is open), a 400 px drawer on the right on `surface-2` (8 px radius,
elevation 2, a hairline separator, a 3 px top edge in the severity's colour): the link chip
(`board › panel · refs · vversion`, and for an edit ` · ‹link state›` with Compare and Re-sync…
when it drifted, [below](#drift-compare-and-re-sync-674)), the Entity chip, the condition, the
Variables (read only), **Only this series** (the series' labels but `__name__` added after the
board's filters, each once, 20 at most), Details, Notifications, Labels & annotations, then Cancel
and **Save rule** (Mod+S). A new rule is one `createAlertRule(linkedSpec, key)`; an edit is
`saveAlertRule(uid, etag, specFromDraft)` with the links unchanged. A 409 whose `current.spec`
equals the spec sent (canonical JSON) is that save's own success after a lost answer; another opens
**This rule changed**; a managed rule says so. Done fills `['alertRule', uid]`, refreshes the board's
overlays and the rules list, announces "Alert created: ‹title›" or "Saved version ‹n›" in the
board's live region and closes. Esc or Cancel while idle closes with no prompt (ALR-095).

**Lost answers (`useSubmission`).** `submit(body)` (from idle only) freezes the body with a new
128-bit key and both clocks' times (`performance.now()` and `Date.now()`). A first attempt's 201 is
`done`; a 403 `idempotency_replay_forbidden` is `savedHidden` (no result, nothing cached: "Saved,
but you no longer have access to view it"); any other 4xx is `idle` with `error` (a 413 too: `HttpApi` maps it to `invalid` without fields, and the window shows its message; answered, so not
created; the next submit takes a new key); a network error, a 5xx or an abort is `pending`.
`pending` shows "No answer yet. Your changes are held until it is known." in the watch tint with
**Retry** (the same body and key) and **Stop retrying**. A retry is sent only while `0 ≤ wall`, both
elapsed times are under 23 hours (`RETRY_WINDOW_MS`, the server's 24 h less a margin) and they
differ by at most an hour (`CLOCK_MARGIN_MS`); otherwise, or when a minute's check finds the window
closed, the phase is `unresolved` and nothing is sent. A retry's 4xx is `unresolved` too: it never
proves the first attempt was not created. `unresolved` says "We couldn't confirm whether this alert
was saved." with **Check alerts** (the rules list filtered by the title, in a new tab, the draft
kept) and **Discard and start over** (the opening draft, a new key next time). While the phase is
`sending`, `retrying`, `pending` or `unresolved` every field, Save, Esc and Cancel are inert. All
of it lives in memory: a reload forgets a pending save.

**Promote.** `PromoteThresholdsDialog` (kit `ModalDialog`, `icon="bell"`) lists the panel's
threshold steps (`promoteRows`: every step but Watch checked) with the state glyph, the title
("‹panel› · ‹label, else state› ‹above|below› ‹value in the panel's unit›") and the severity (SEV1
failing, SEV2 degraded, SEV4 watch); the Query select (only with more than one ref), For (`5m`)
and the owner team. **Create alerts (n)** (**Choose at least one threshold** with none) sends
`promoteSpecs` through `createAlertRules(specs, key)` under the same `useSubmission`; done
announces "‹n› alerts created"; a 400's `/rules/<i>/spec…` message shows under the i-th checked
row.

## The backtest on the chart (#673)

The alert window's chart is the rule's backtest, edited in place (ALR-095, ALR-011, ALR-090,
VIZ-059; [T16](../../designs/technical/T16-alert-evaluator.md) §4.17 and §4.5.1,
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) T27-013 (d)). How to use it
is in [Alerting](../user/alerting.md#the-backtest-on-the-chart).

| Path | What it holds |
|---|---|
| `src/alerts/sim/{types,shard,pool,decimate}.ts`, `backtest.worker.ts` | the shard part, `ruleKey`, `simulateShard`, `ShardCache`, `mergeFigures`, the engine and its worker protocol, the decimation ([the shard pool](#the-shard-pool-673)) |
| `src/charts/valueY.ts`, `ValueHandle.tsx` | the value axis both ways and the handle ([charts](charts.md#the-value-handle-and-the-overlay-layer-673)) |
| `src/pages/board/backtestLive.ts` | `LiveSim` and `useLiveSim`: committed rules, live overrides, the shown result and its freshness |
| `src/pages/board/backtestView.ts` | `backtestKind`, `backtestFrame`: the panel's kind, or a captioned line |
| `src/pages/board/BacktestChart.tsx`, `BacktestFigures.tsx`, `Backtest.module.css` | the chart with its edit layer, lanes and text table; the four figures (`FigureCells`, shared with the Re-sync cards) |
| `src/pages/board/BacktestNotice.tsx` | the notice with its count or Retry, in the chart and the Re-sync cards (`noticeOf`) |
| `src/pages/board/RuleSwitcher.tsx`, `ThresholdDragLayer.tsx` | the drawer's rule switcher; drag-to-create on board panels |
| `src/dev/BacktestDragHarness.tsx` | the harness of `bench:backtest-drag` and `e2e:backtest-pool-isolation` (the Vite dev server only, never in a build) |

**The chart.** The drawer's backtest is `useRuleBacktest` with `fetchUnsupported: true` ([#627](#the-editor-backtest-save-paused-and-pin-627)).
`BacktestChart` draws the engine's decimated series through `ChartFrame` over 1, 7
or 30 days (7 by default) ending when the window opened, floored to the rule's interval (the chart's
own `window`, not the board's range; the updating dim applies at once, with no transition into
it, and the results fade back in over `motion-fast` when current); a span over
50 000 ticks at the interval is disabled. Line and bars panels (an `auto` panel: its resolved kind,
read from the panel's run) keep their kind and their style, unit, axes, field formats and display
thresholds (`seriesFrameView`); any other kind is drawn as a line in the panel's unit and colours
with the caption "Backtest shown over time". While the data loads the panel's own chart shows,
`aria-busy`. More than 500 series says "The first 500 series are simulated".

**The edit layer.** `ChartFrame`'s `overlay` places a DOM layer over the line's or bars' plot in 2D
(`data-backtest-layer` is the plot's box): per rule its 1.5 px solid alert line in the severity's
health colour with a `ValueHandle` per bound and a chip ("⚠ SEV2 > 1.8 s · 5m", `ruleChip`); a
range rule two lines and the band between at `opacity-alert-band`; a change or no-data rule none.
A move runs the rules live; the release (or each key) commits the value to the draft
(`condition.value` as text), so `dirty`, Save and Esc behave as for any edit.

**Lanes.** Under the plot, 12 px labelled rows: **Fired** (an edited rule: its spans of the window
from `getBoardAlertOverlays`, firing solid and unknown hatched; a failed read hides the row and says
"The rule's firing history could not be read") and one **Would fire** row per rule (its spans over
every series unioned and merged per pixel, hatched, a ⚠ notch at most once a pixel at the onsets),
the paths written through refs. A hidden table "Alert lane" lists each row's spans in the board's
zone, at most 50 a row then "and n more", only while current.

**The drawer.** Above the fields: `RuleSwitcher` (a kit `Select` of `usePanelAlerts(panelId)` and
New alert; a clean draft `open`s the other rule's window, a dirty one asks "Discard changes to
‹title›?" with Keep editing and Discard and switch; disabled while a save is frozen), then
`BacktestFigures`: "Would have fired · 12" (in the health colour), "Matched incidents · 2/2", "Pages
/ month · 3.4", "Median lead · 4m"; a figure not known says "—", with "No incident history to match
against" while the incident history is unavailable ([incident grouping](../server/incidents.md#the-incident-history-backtest)), and pages are busy while the context loads. The states: "Running the
backtest…", "The query answered no series in this window", "The backtest could not run", "No
backtest for this condition yet" (a saved anomaly, SLO-burn or composite rule), and the tick limit.

**Promote.** `PromoteThresholdsDialog` draws one `BacktestChart` of the chosen ref (one read, one
engine) with one rule per checked row (`step:<i>`, the dialog's For): its alert line and handle (a
drag moves that row's value, and its title, only), its own lane "‹label or state› ‹op› ‹value›" in
step order (no merging; the host grows 12 px a lane), and "would fire n×" on the row.

**Re-sync cards.** Each of `LinkDriftDialog`'s before and after cards shows `FigureCells` of
`useBacktest(draftFromSpec(spec), ownerTeam, uid, 7 d, {preview: specPreviewDraft(spec)})`: the
head's spec and `resyncedSpec` (each query in its own language), on the rule's grid.

**Drag-to-create.** On a board's line or bars panel with display thresholds, alerting on and the
board not in Edit mode, `ThresholdDragLayer` (through the panel chart's `overlay`) puts a
`ValueHandle kind="display"` on each step, in the tab order after the crosshair target and shown on
hover and focus. Keys or a drag move a dashed ghost and its chip; the release or Enter opens a
popover "Create alert at 1.7 s" / Cancel. Create calls `open({kind: 'create', panelId, threshold:
{value, op: direction}})`, which seeds the window at that value and comparison (`AlertSeed.op`); Esc
drops the ghost. The board spec never changes. Where `addAlertBlock` refuses, Create is disabled with
the reason.

**Tests.** `src/charts/valueY.test.ts`, `ValueHandle.test.tsx` (exact key steps, clamping, a drag's
live values and one commit, Esc); `src/pages/board/BacktestChart.test.tsx` (freshness, the lane
table, the kinds and caption, the Fired row); `PanelAlertEditor.test.tsx` (drag to 1.8 with no new
read and Save, `for` with no read, the window and the states); `PromoteThresholdsDialog.test.tsx`,
`ThresholdDragLayer.test.tsx`, `RuleSwitcher.test.tsx`, `LinkDriftDialog.test.tsx` (the cards'
figures and their chunk drafts); `e2e:alert-drawer-backtest`.

## Drift, Compare and Re-sync (#674)

A linked rule keeps its own queries (ADR-0069): when the panel's query changes, the link drifts and
the rule is not touched. How to use it is in [Alerting](../user/alerting.md#drift-compare-and-re-sync);
the routes are the drift and the conditional re-sync
([rule link lifecycle](../server/rule-link-lifecycle.md#re-sync)). Designs: ALR-094, ALR-096 and
ALR-097 in [07 Alerting](../../designs/product/07-alerting.md); T16-031, T16-032, Table 4.17a,
§4.17 and §5.3 in [T16](../../designs/technical/T16-alert-evaluator.md); T16-036 (the refusals).

| Where | What shows | Actions when drifted | Read from |
|---|---|---|---|
| Panel badge | `≠` when any link on the panel drifted | opens the list | the overlays |
| Rows (list, menu "Alerts (n)", Inspector) | `linkStateTexts(panel.link)` | Compare, Re-sync… (the dialog over the board; the rule's `#links` without authoring) | the overlays |
| Drawer link chip (edit) | ` · ‹state›` after the chip; nothing for a new rule | Compare, Re-sync… (the dialog over the drawer) | the drawer's head |
| Rule page, Boards card | the server's state; while `unverified`, the client's hash comparison | Compare, Re-sync… | the page's head |

Unlinked links show only in the drawer chip, the rule page and the rule list (the overlays leave
them out).

**The pair.** `readLinkPair(api, uid, board, panel)` reads the drift
(`getAlertRuleLinkDrift`, the rule's ETag from the `ETag` header) and the rule head
(`getAlertRule`) in parallel and reads both again while their ETags differ, three times at most,
then `ApiError('unavailable')`. The dialog keeps the pair under `['alertRuleLinkPair', uid, board,
panel]` (no retry, `gcTime` and `staleTime` 0): the head it previews is never `['alertRule', uid]`,
which may be older.

**`LinkDriftDialog`** (`src/pages/board/LinkDriftDialog.tsx`; `ModalDialog size="editor"
icon="link"`). Props: `uid`, `board`, `panel`, `where`, `view` (`compare` or `resync`),
`resyncBlocked` (why Confirm is unavailable, or null), `onResynced(rule, message)` (the caller
updates its own state and announces `message`) and `onClose`.

| Pair | Shown | Footer |
|---|---|---|
| Reading | "Reading…" (`aria-busy`) | Close |
| drifted | the drift line; the diff; in Re-sync, what it does and the two previews | Compare: Re-sync… (switches the view); Re-sync: **Re-sync to v‹n+1›** |
| inSync | the diff, "Already in sync" (the overlays refreshed) | Close |
| unlinked, unverified | "Unlinked · ‹reason›", "Saved by a newer version. Try later." | Close |
| 404, 403, other | "No longer available", "You need read access to this board", "Couldn’t re-sync." with Try again | Close |

The diff is a table `ref | Rule · v‹n› (from board v‹source›) | Panel · board v‹m›`: per ref,
`textDiff` (a token LCS; tokens split on whitespace and PromQL/LogQL punctuation; past 4 M token
pairs the whole text is one deletion and one addition) as `<del>` and `<ins>`; a ref on one side
only says "Not in rule" or "Not on panel"; an equal ref is shown once, "Unchanged"; the languages
show when they differ.

The previews are of the exact spec the server would save: `resyncedSpec(head.spec, drift)` (each
panel side's language and text over the rule's query of its ref, `rate` and `planStepMs` kept, the data
interval raised as the drift names it, missing refs appended in ref order, the link's source moved to the drift's board version and panel
hash). It is checked by `checkRuleSpec` first: a field error (for example
`rule.queries.lang.mixed` when the panel's query turned LogQL and another rule query is PromQL)
shows above the cards, Confirm is disabled and the after preview is not asked. Otherwise each card
is a `RulePreview` (`presets={false}`, 160 px) of `specPreviewDraft(spec)` (each query in its own
language) over the page's window, with the head's condition lines; a preview's error stays in its
card. The would-have-fired figures come with [#673](https://github.com/digitalis-io/pulsus-dash/issues/673).

**Confirm** runs `resyncLink(api, uid, board, panel, pair)`; every control is inert meanwhile. It
sends the pair's ETag and `expect = {drift.boardVersion, drift.panelHash}`, up to five requests:

| Answer | Next |
|---|---|
| 200 | `saved` |
| a stale ETag or `panelChanged` | read the pair again: in sync → `saved(head, changed false)`; unlinked → `unlinked`; the same panel hash and the same canonical spec → sent again with the new ETag and `expect` (a board save that left the panel's queries alone, a rule write that changed nothing); else `reconfirm` |
| `unlinked` | read the pair again: `unlinked`, or `saved(head, false)` in sync |
| anything else, a fifth conflict | thrown |

`saved` is the one acceptance path: `['alertRule', uid]` set to the rule, `['data', 'alerts']` and
`['alertRules']` invalidated, `onResynced(rule, "Re-synced: version ‹n›" or "Already re-synced:
version ‹n›")`, closed. `reconfirm` shows the new pair under "The panel or the rule changed. Check
again."; `unlinked` shows its state. Refusals: managed "Managed from its source"; a 403 on
`board.read` "You need read access to this board", on the rule "You need edit access to this
rule"; `scope_denied` the editor's scope text; a 400 its first field's message
(`rule.resync.var.unbound`: "The panel’s query uses a variable this rule doesn’t bind"). What the server
would refuse is said before, and Confirm is off (`resyncRefusals`, the server's `resyncedRule`): a query that it brings, without an interval of its own, whose data interval on the panel is a variable without a value in the
rule (ADR-0092), a variable of the board that the rule doesn't bind, and a variable on an All, which the board no longer sends (the drift's `boardVars`), used otherwise than as the whole
value of `=~` (`rule.resync.var.every`). What it brings (`broughtRefs`) has a new text, or is newly named by an expression with one. That is judged against the rule's queries, not by the drift's `same`: the drift has no
rule side of a query that the rule has outside its part of the link. The diff shows the data interval of a rule's query
and of a panel's query that the rule gets, and says when the rule's own is raised ("Data interval becomes 5m"), also of an expression that the link doesn't cover. Below the diff `resyncNotes` says
what refuses nothing, for a link in sync too: with All the panel can show series that the rule doesn't watch; a query that stays uses a variable that has changed or gone; the panel's data interval
of a query is longer than what the rule reads it with, or a variable without a value in the rule. Compare and Re-sync both say it. 503
"Saved by a newer version. Try later."; anything else "Couldn’t re-sync." with **Try again**, which
reads the pair again (the user confirms again). Esc or Cancel closes and sends nothing.

**The drawer** keeps its head in state: after a re-sync (also `changed: false`), the head, the
draft and the opening draft are the saved rule, so the chip reads In sync and a later Save sends its
ETag. Confirm is refused ("Save or discard your changes first") while the draft differs from the
opening draft or a save is under way. **The rule page** mounts the dialog with its Pin and Detach
reason (`blocked`) and accepts the rule with its draft reset.

**The stub** answers as the server: `StubRules` takes `boardHead(uid)` (live with its spec,
deleted with its last version, `StubApi.deleteBoard` records it, or missing); every rule answer's
`linkStatus`, the list's `unlinked` and `drifted` facets, filters and item counts (with the first
unlinked reason) and the overlays' links come from `evaluateLink`, the twin of
`linkstate.Evaluate`; `drift` and `resync(uid, etag, board, panel, expect)` answer as the routes
(404; a stale ETag `RuleConflictError`; unlinked and `panelChanged` conflicts; in sync unchanged;
else `resyncedSpec`, checked as a save, as version n+1), without the variable and scope checks.

**Look.** The drift line is the degraded tint with a 3 px left edge; the diff is a mono 12 px table
of 6 px cells on `surface-2` with an 8 px radius and elevation 1; deletions are in the failing tint
and struck, additions in the ok tint and underlined (`Mark` and `Highlight` in forced colours); the
re-confirm notice is the watch tint and a refusal the failing tint; the two preview cards sit side
by side at `--size-chart-compact` (160 px). Tokens only, both themes.

## Rules as code (#672)

**The canonical YAML.** `ruleYamlDocument(uid, folder, spec)` (`src/alerts/ruleYaml.ts`) writes one
`kind: AlertRule` document exactly as the server's `ruleyaml.Document` does: `---`, `apiVersion`,
`kind`, `metadata` (`uid`, `folder`), then the spec with keys sorted by UTF-16 code units at every
depth (it sorts; it never trusts insertion order), strings double-quoted with the server's escapes,
numbers as `String(n)`, and empty mappings and sequences inline. A `null` or a non-finite number
throws. Both encoders read `wire/fixtures/alert-rule-yaml/cases.json` (five cases: standalone,
linked, escapes, numbers, emptyList), whose expected texts are written by hand; the TS half is
`src/alerts/ruleYaml.test.ts`, the Go half `server/internal/alerting/ruleyaml/yaml_test.go`
(`unit:rule-yaml-canonical`). The full encoding table is in the
[alert rules API](../server/alert-rules-api.md#export-and-the-managed-lock).

**Export.** `exportAlertRules(req)` sends `GET …/alerting/rules/export` with the list's filter
parameters (the same names and encoding as `listAlertRules`, through `ruleFilterQuery`) and reads
the body as text; a 200 with no body is `''`. A 422 `too_broad` is an `ExportTooBroadError`
(`reason` `export.tooMany` or `export.tooLarge`, `count`, and `max` from `hint.max` or
`hint.maxBytes`); every other answer maps as `callRule` maps the rule routes. The stub answers the
rules its list would show, by uid, through `ruleYamlDocument` (over 500: `ExportTooBroadError`).
The Rules room's **Export** calls it with the page's current `q`, `link`,
`board`, `team`, `folder`, `kind`, `severity` and `state`, saves the text as `alert-rules.yaml`
through a Blob's object URL (revoked after the click), and is disabled while it runs. A too-broad
answer shows "‹count› rules match; export takes up to ‹max›. Narrow the filters." or "The export
would exceed 16 MiB; narrow the filters." in a `role="alert"` paragraph; another error shows the
list's error text.

**Managed rules.** `managedLabel(managedBy)` (`src/alerts/managed.ts`) is null for a rule with no
`managedBy`; `git:*` reads **Managed by Git** with Propose change, `terraform` and `terraform:*`
**Managed by Terraform**, anything else **Managed by its source**. `ManagedBadge {label}` shows the
text on an accent chip (a branch glyph for Git, a lock otherwise) and, for Git, ` · ` and
**Propose change**: a native `<button aria-disabled="true">` (never `disabled`, so it stays in the
Tab order) whose click and Enter or Space key events are stopped and do nothing, described by a
`role="tooltip"` "Propose change arrives with Git sync" (`aria-describedby`), shown while the
button is hovered or focused. In the Rules room the badge follows the title (`data-managed`, outside
the title's link, so pressing it never opens the row).

**The editor's lock.** `managed = managedLabel(head.managedBy)`, from the rule as last read (the
editor observes the `['alertRule', uid]` query). When it is set: the badge is a banner under the
head (`data-managed-banner`, never inert); the main column and the Details, Labels & annotations
and Notifications cards are `inert` (`data-managed`, two containers: the Boards and YAML cards share
the side column); **Save rule** and Mod+S do nothing, **Delete rule…** is disabled; the Boards card
gets the label as its `blocked` reason (Pin, Detach, Detach all off and described by it) and
`managed` (Re-sync… off); Compare stays. A `RuleManagedError` from a save, pin, detach or delete
locks the editor at once from the refusal itself (the 409 names no source, so the lock reads
"Managed by its source" until the rule is read again), puts that text first in the error summary
(`ErrorSummary`'s `notes`) and invalidates the rule's query, so the banner then names the source.
Only a failed first load is the page's error: a later read that fails keeps the editor mounted with
its draft and its lock, and says "The rule could not be read again; your changes are kept." The pin dialog takes `managedBy`: when managed it shows the banner and Pin is off.

**Rule as YAML.** `RuleYamlCard {head}` (after the Boards card) shows
`ruleYamlDocument(head.uid, head.folder ?? 'root', head.spec)` in a `<pre>` on the code surface,
the saved head and never the draft, so it equals that rule's document in an export; **Copy** writes
it with `navigator.clipboard.writeText` and reads **Copied** for 2 s (without a clipboard nothing
happens; the text stays selectable). A new rule shows "Save the rule to see it as YAML". `folder` is
absent only from a create replayed from an earlier release (`root` then).

**Look.** The managed chip is the accent wash with the accent sheen, a hairline and elevation 1;
Propose change is muted text with a dotted underline and a not-allowed cursor; its tooltip is the
tooltip surface with elevation 2. The banner is a strip on `--surface-1` with the accent sheen and
the card elevation; the YAML block is mono 11 px on `--code-surface` with a hairline, scrolling past
twelve control heights. Tokens only, both themes.

## Import (#682)

**The call.** `importAlertRules(yaml, opts, signal?)` sends `POST …/alerting/rules/import` with the
file's text as the raw body (`Content-Type: application/yaml`, `bodySerializer` passing the string
through) and the mode in the query: `{dryRun: true}` is `?dryRun=true`, `{dryRun: false, digest}`
is `?digest=…&dryRun=false`. A 200 is the `RuleImportReport` (`types.ts`, mirroring the OpenAPI
`AlertRuleImportReport`: `dryRun`, `committable`, `digest`, `counts`, and `items` of
`RuleImportItem` with `index`, `line`, `action` and, when set, `uid`, `title`, `reason`, `errors`,
`forbidden`, `boardMissing`, `version`). The refusals map to their own classes: 409 `importChanged`
→ `ImportChangedError`; 422 `import.refused` → `ImportRefusedError` with `report`; 422
`import.tooMany` → `ImportTooBroadError('import.tooMany', count, max)`; 413 →
`ImportTooBroadError('import.tooLarge', 0, maxBytes)`; 400 `import.yaml.syntax` →
`ImportSyntaxError` with the 0-based `document` and `line`; every other answer as `callRule`. The
stub keeps no YAML reader: each `  uid: "…"` line of a known rule is `unchanged`, any other
`create`; the digest is zeros and a commit writes nothing.

**The dialog.** The Rules room's **Import** (before **Export**) mounts a fresh `ImportDialog` (its
`key` moves on every opening, so no state carries over) in a `ModalDialog` of the size `list`, as high as what it says, titled "Import
rules". **Choose YAML file** is a `FileTrigger` (`.yaml`, `.yml`, `application/yaml`); a file over
16 MiB (`IMPORT_MAX_BYTES`) says "Over 16 MiB." and sends nothing, else its text is previewed by a
dry run. Selections are sequenced: each takes a token before its file is read, and a read that
finishes after a later selection (or after a commit started) is dropped, so an earlier file never
replaces a later one; closing the dialog or its going away invalidates a read still pending
(it starts no dry run), and a new dry run, a close or the dialog going away aborts the dry run in
flight. While a
commit is in flight no file is read and no dry run starts (**Choose YAML file** is disabled), and
the commit request itself is never aborted once sent.
The preview is the summary ("‹create› new · ‹update› updated · ‹restore› restored · ‹unchanged›
unchanged · ‹refused› refused"), "New and restored rules start paused.", and one row per document:
the action chip (New green, Update blue, Restore violet, Unchanged muted, Refused in the failing
state colour; the chip always names it), the title (or "(no title)") and uid, the refusal's reason
text, its errors (pointer and key) and "Unlinked · board missing" with each `board/panel`.
**Import** is enabled when the report is committable and would write something; it sends the
digest. Success invalidates `['alertRules']`, closes the dialog and shows "Imported ‹n› rules."
(`role="status"`) in the room. `ImportChangedError` previews again and keeps "The import could not
be applied as previewed; review again." above the new preview; `ImportRefusedError` shows its
report; too many documents, too large and a syntax error show "‹count› documents; the limit is
‹max›.", "Over 16 MiB." or "YAML error: document ‹n›, line ‹l›." (`role="alert"`, the document
counted from 1). The dialog cannot be dismissed while a commit runs.

**Look.** The rows sit in one hairline list on `--surface-1` with elevation 1, 8 px corners and
scrolling past 55 % of the viewport; chips are 4 px and uppercase at the list chip height: New and
Refused outlined in the ok and failing state colours (through `stateEncoding`), Update on the accent
wash, Restore outlined in `--series-4`, Unchanged muted; a message carries the failing state's edge
at the focus-ring width. Tokens only, both themes.

## Contact points (#763)

The list and the editor of [contact points](../server/contact-points.md). How to use them is in the
[user guide](../user/alerting.md#setting-up-a-contact-point). Designs: ALR-060 to ALR-063 in
[07 Alerting](../../designs/product/07-alerting.md) and T16-028 in
[T16](../../designs/technical/T16-alert-evaluator.md) §4.9.

| Path | What it holds |
|---|---|
| `src/alerts/contacts/kinds.ts` | the kind registry: one `KindDef` per integration kind |
| `src/alerts/contacts/form.ts` | what every kind shares: `readForm`, `writeForm`, `checkForm` over a list of `FieldDef`, header names, `rebaseSecrets` |
| `src/alerts/contacts/secret.ts` | `SecretDraft` (none, set, keep, clear) and `wireSecret` |
| `src/alerts/contacts/draft.ts` | `ContactDraft`, `draftOf`, `toBody`, `checkDraft`, `rebase`, `changesOf`, `removedBy` |
| `src/alerts/contacts/errors.ts`, `testResult.ts` | server keys to fields and words; a test's answer in words |
| `src/alerts/contacts/week.ts` | the [delivery record](#the-health-card-765) in words: `healthMark`, `hourText`, `weekText`, `failureText`, `markedNames` |
| `src/api/http/contacts.ts`, `src/api/stub/contacts.ts` | the routes and their errors (`ContactConflictError`, `ContactUsedByError`); the stub, with the server's secret, version and role rules |
| `src/pages/alerts/contacts/` | the two pages, `IntegrationCard`, `FieldControl`, `SecretField`, the side cards, the conflict and delete dialogs |
| `src/pages/alerts/shared/` | `KindIcon`, `HealthTag`, `UsedByList`, `FormErrorSummary`, `useUnsavedGuard`, `useContactPoints`: for the routing pages too |
| `src/i18n/messages.contacts.ts`, `src/alerts/contacts/t.ts` | the `contacts.*` strings and `tc()`, in these routes' chunks only |

The list is a `listTable` in a section. Where it has less than 680 px, **Used by** and **Updated** go; the editor says both beside the
version.

### The Health card (#765)

`HealthCard` (`SideCards.tsx`) and the list's Health column show one tag, `HealthTag`, from
`healthMark(hour, marked)`: the first that applies of Last message failed (marked), Every try failed or
Some tries failed, No message was sent or Some messages not sent (each by whether anything was
delivered), Healthy, Nothing sent in the last hour. The first of each pair has the failing colour, as the
mark does, the second the degraded one. `hour` is GET's `health` or the alerting
status' `delivered1h`, `failed1h` and `unsent1h`; the tries are `failed − unsent`. `marked` is any
current, enabled integration with `lastFailed`: a save's answer has no health, so the card reads the
saved integrations for it. The list reads it from its own answer, so the mark stays when
the status cannot be read (then "—" for the others).

The tag names the marked kinds when an enabled integration is not marked (`markedNames`): "Last message
failed: Slack". The card names all of them, the list "Slack +1" with all of them in the tooltip and for a
screen reader. It may take two lines there.

The card's lines are the tag, `hourText` (left out when nothing was sent), `weekText`, the latest
failure's reason when any failed. Its times, and the list's Updated, are relative to when the answer
was read (`dataUpdatedAt`), not to the time bar's anchor, which can be of another day. Updated is
relative within a day and a short moment after it, with the full time in the tooltip. `429, 429, delivered` reads "Some tries
failed", "Last hour: 1 sent, 2 failed tries", "Last 7 d: 1 sent · 0 failed". `failureText` is the test
result's text, with its own where that one suits only a test just pressed ("Try again"). An answer of
an earlier release's replica has no `week`: the card then shows the tag and the last hour.

### The kind cards and icons

The editor offers each kind as a card lit in the kind's colour: a wash from the top left corner, a line
along the top edge and a large faint icon behind the text (`KindMark`, decoration only). Its icon is a lit key
(`KindIcon`; `large` on the cards, `small` in lists, dark when `off`) with the glyph in `text-on-tint`. A
card rises to the pointer and its colour strengthens. Forced colours drop the washes and the marks.

### Adding a kind

1. Add a `define({…})` to `kinds.ts` and to `KINDS`: `kind`, `label`, `what` (the Add menu's line),
   `help` (where the values come from, as text: the build refuses outside URLs), an `icon`, a `hue`
   (1 to 8, a colour in `KindIcon.module.css`, each kind its own: six series colours and the tokens `kind-indigo` and `kind-fuchsia`; `uiTokens.test.ts` checks
   that they differ and carry the icon at 4.5:1; it says which kind, never a state), the `fields` and a one-line `summary`.
2. Each field has the JSON `pointer` of its setting, a `type`, a `label` and a `rule`: what the
   field accepts, shown for the server's `contact.<pointer>.invalid`. `when` makes a field depend on
   the form (a field that no longer applies is removed from the settings), `binds` names the secret
   that must be typed again when the field changes, `advanced` puts it under Advanced,
   and `moved` is shown when a saved value is changed (PagerDuty, incident.io, Jira: what is open stays behind);
   a field that has both `binds` and `moved` shows both. The
   types `headers` and `details` are named rows; `rows` gives a `details` field its own words and rules, `test` checks a row's name, and
   a row then needs a value (Jira's extra fields). A required field with a `default` is filled in and saved. `incidents` on the kind says that only a resolve
   closes what it opens: the draft then always sends resolved notifications and refuses the heartbeat
   role (`sendsResolved`, `opensIncidents`), and the controls say why. The open card says that a group is
   one alert there, so another problem that joins it may not page again; that a test is real; and, when a
   saved one is disabled, removed or deleted, that what is open stays. These texts are
   `contacts.incidents.*`, and `{name}` in them is the kind's label, or all the labels
   (`incidentNames`). The server's keys `contact.isHeartbeat.<kind>` and `contact.delivery.sendResolved.<kind>`
   need no entry of their own in `errors.ts`.
3. Add the strings, and a new icon as an ISC line icon in `src/icons/` with its mask in
   `KindIcon.module.css`.
4. Add the kind's full read view to `src/test/contactsKit.ts` and its documented body to
   `kinds.test.ts`. `registry` fails while a kind of `api/openapi.yaml` has no entry, and `every
   server key` while one of its keys has no text.

### What a save sends

`toBody` clones the contact point as read, drops the read-only members and overwrites only what the
form owns; `writeForm` does the same inside each integration's settings, and only for values the
user changed. So message templates, a kind without an entry and any member this version does not know
go back as they came. **Save mine** after a conflict (`rebase`) does it over the current contact
point: the form's own values are the user's, the rest is theirs. A saved secret that is gone there
becomes an empty field that blocks the save, because the server would drop it without a word.

### Secret rules

- A typed secret is in the editor's component state and nowhere else. It leaves once, in the save's
  body. The save's answer rebuilds the draft from statuses, so the typed value is gone; a failed
  save keeps it in the form.
- No `useMutation`: its cache would keep the body. The query cache holds reads only. Nothing secret
  goes to history state, storage, a log, an error or the URL (`secrets` in
  `ContactPointEditorPage.test.tsx` looks in each of them).
- The inputs are `type="password"` with `autocomplete="new-password"`. Checked by hand
  in Chromium 158, headed: no prompt to save or generate one on a create, a replace or a webhook's
  basic sign-in, while a plain sign-in form in the same browser did prompt.

### While a save runs

The parts of the form are inert while a save runs; the test answers (`role="status"`) are not inside
them, because an inert one is not announced. A test starts once the save is accepted, with the form
free again. A save that stays on the page puts a lost focus back: on the element that had it, or on the
first control of the same `data-field`, since a typed secret's input is replaced by its saved state.
**Reload** goes through the conflict dialog when there are unsaved changes, and its answer is ignored
once a save has started; its button goes with the test's answer, so the focus then goes to **Send
test**. A test refused with field errors leaves the focus with someone who is typing.

### Moving a role

`MoveRole.tsx` (#764) names the holder it takes the role from and sends it as `from`; `holder_changed`
puts the new one in its place and waits for another press. A lost answer is looked up in the contact
point. The answer becomes the draft's base when it is the base with that role and nothing else changed
(`onlyMoved`; a version one higher proves nothing), with typed changes kept and the role on in the draft;
otherwise the base stays, so the next save is a conflict.
`rebase` takes `current`'s roles, but for those the user changed. The dialog's text comes from the
stored policy and the holder's used-by.

`DeleteContactPoint.tsx` tells a route of the stored version (point it elsewhere) from one that alerts
only still follow, and from open notifications, by the used-by lists or the refusal's `hint.refs`. For the
default contact point the used-by count also holds notifications sent by its role, which hold nothing
back, so it is not given as a cause; the refusal's own count is.

### Lost answers and tests

The client names a new contact point (12 random characters), so a create whose answer is lost is
looked for by that uid: found, it is the created one; not found, the next save uses the same uid, and
`uid_taken` then means the first one landed. The draft gets a new uid only when the lookup after
`uid_taken` says not found; after any other failure it keeps
its uid, so the next save finds the first one and never stores a second (#798). Found at version 1 it holds what this page sent; at any later
version someone else has changed it, so it goes to the conflict dialog. After a create answered 5xx,
which may have stored it, a later save that finds version 1 asks to save again and keeps the form. **Load theirs** goes to the contact
point's own address whenever the page is still at `/new`. A test's uid reaches the new page in navigation state,
which is cleared before the test is sent, so a reload or Back never sends it again. A test's answer
says when the form was changed meanwhile (`edited`) or when the point's version moved.

## Routing (#764)

`pages/alerts/routing/` over the pure modules of `alerts/routing/`; the strings are
`i18n/messages.routing.ts` (`tr`), loaded with the page. The client has no matcher: every "where does
it go" is the server's ([destinations](../server/alert-routing.md#destinations), `simulate`).

| File | What it holds |
|---|---|
| `change.ts` | one `Change` (add, edit, move, delete) with its `base`; `applyChange`, `landed`, `madeIn`, `since`, `sameTree` |
| `form.ts` | `RouteForm`, `formOf`, `membersOf`, the settings above a route |
| `errors.ts`, `text.ts` | refusals on fields; routes, contact points and destinations in words |
| `useAnswer.ts` | an answer about one version, below |
| `RoutingPage.tsx` | the policy shown, reading, taking effect, conflicts, focus |
| `Pending.tsx`, `RouteForm.tsx`, `Impact.tsx` | the change being made, its preview and its save |
| `RouteRow.tsx`, `LabelRows.tsx`, `TryIt.tsx`, `ConflictDialog.tsx` | the list, label rows, Try it, a conflict |

**On the page.** The version stands in the row over the routes (`Bar`), with Import, Export and **Add route**. The routes are panels
(`panelCard`) in a section, the muting between alerts and **Try it** sections of their own.

**One change.** The page holds one change, never a draft of the tree. `applyChange` clones the policy
and writes only the form's members; inhibition, `ownerOfOrigin`, nested routes and members this
client does not know pass through. A new route's form starts with one message per incident.

**One version on screen.** An answer has the `version` it is about. The policy and its counts are
read and shown as a pair. `useAnswer` (the preview, Try it) drops an answer for another version, has
the page read the policy again and asks once more; a second such answer is "Could not check" with
**Retry**. The last answer that fitted stays meanwhile, marked "Updating…".

**Conflicts.** On a 409, or when a newer version is read, the change is applied to it. `base` is what
the change was made on: an edited route's own members, a deleted route with all inside it, the parent
of a new one, all siblings of a moved one. If it is the same, the change goes on top, unsaved;
otherwise `ConflictDialog` asks, or says that the route is gone. Route ids come from the matchers, and
siblings with equal matchers get theirs by order, so `base` holds those twins too.

**A save without an answer.** The policy is read again. `landed` finds the change in it even under a
later version, so it is not sent twice; what was typed since goes on as an edit of the saved route, in
the same form, with the focus where it was. `madeIn` tells which route that is: by its place while its
siblings are as the save left them, else as the only one like it. Between equal routes that someone else
moved it does not guess: the saved policy is shown and what was typed since is dropped, which the page says.
While a save is on its way a newer version is left alone, as it may be the save's own. A **Save**
pressed on one version is not sent on another: the user sees that one first.

**Unknown is not empty.** `pointOf` says "deleted" or "no default contact point" only from the whole
list (`Known.complete`); while it loads, is cut, or its last refresh failed, the answer's own contact
points are used, or none is claimed. After a failure Try it and the preview draw no answer to an earlier
question; one to the same question stays, beside "Could not check" and **Retry**.

**Another tab.** When the user comes back to the browser tab, what the server said is asked for again:
the policy with its counts, the contact points, the preview, and in Try it the rules, the chosen rule and
the answer; also the contact point list with its health, what uses a contact point (in its editor) and
the rule editor's card (`refetchOnWindowFocus: 'always'`; the app's default is off). What the user typed,
chose, opened or focused stays. What cannot be read again stays on screen, with a notice and **Retry**.
A contact point's form never follows the list: whether a new one starts as the default is decided once,
by the first list read. Its stored version and health are not read again; a save over a newer version is
a conflict.

**YAML** (`ImportPolicy.tsx`). A chosen file is held as `file` while the server converts it (`useAnswer`
over `importPolicy`, always a dry run) and then becomes a change of the kind `import`, with the tree the
server answered. Preview, save, lost answers and leaving are those of any change; the list and Try it
show the tree as it would be. `savePolicy` stores that tree, so what is saved is what was shown. A newer
version turns the change back into its `file`, to be converted and shown again. A return to the tab
does not convert the file again. Export downloads the stored policy (`download.ts`).

**A rule in Try it.** The rule, its labels and those it depends on are asked for with the open change, and
again as the change goes on: a label that only the change routes on gets its row. While the server refuses
the change as unfinished they are asked for without it, and Try it says so. A new answer is merged into the
rows in place: what the user typed, added or removed stays, an untouched label follows the rule, one no
longer needed goes, and only one that is new since the last answer is added, at the end. A rule that was
deleted meanwhile is said to be gone: Try it goes on with its labels, and typing leaves the rule behind.

**The rule editor's card** (`RuleDestination.tsx`, in the panel's alert editor too) asks for the
unsaved title, severity and labels 400 ms after they change. In the drawer its links open a new tab, as
the unsaved alert is there.

## Silences

ALR-077, ALR-078, [ADR-0098](../../designs/adr/0098-silences-are-decided-at-the-deadline.md); how to use them is in [the guide](../user/alerting.md#silences), and what the server does in
[Silences](../server/silences.md). A silence holds alerts back, so these screens keep to three rules:

- **Nothing is saved that wasn't seen.** Save waits while the numbers in sight are those of an earlier question (`Counted.fresh`), and every save carries the preview's `confirmRules`, so the server refuses it when it covers more
  rules by then.
- **What isn't known is said**: rules that can't be judged (`unsure`), alerts of rules that the person can't read, a count or a list that couldn't be read. When `onTheirWay` is `null`, nothing is said of messages.
- **What wasn't touched goes back as it was read**, in a change: also a scope with a part that is gone or masked, which the server takes only whole.

| Path | What it holds |
|---|---|
| `api/silences.ts`, `api/http/silences.ts`, `api/stub/silences.ts` | `SilencesApi`, loaded with the first page that needs it (`Api.silences`). The stub starts empty; `pulsus-dash.stub.silences` seeds it |
| `alerts/silences/zoned.ts`, `when.ts` | local times of a zone, clock changes as the server has them; `When`, its windows, every change of it, and the wire form. Pure |
| `alerts/silences/scope.ts`, `words.ts`, `label.ts`, `wrong.ts` | the scope as chosen and as tokens, `scopeOfTicks`; times, repeats and refusals in words. Pure |
| `alerts/silences/reads.ts`, `saving.ts`, `acts.ts` | the reads and `useCounted`; `useSaving`; ending and extending |
| `alerts/silences/serverClock.ts` | what the browser's clock is ahead of the server's |
| `alerts/silences/said.ts`, `drag.ts` | the message after a press; dragging and the arrows for both pictures of time |
| `pages/alerts/silences/SilencesPage.tsx` | the list |
| `SilenceFormPage.tsx`, `WhatFields.tsx`, `WhenFields.tsx`, `WeekCalendar.tsx`, `MutedNow.tsx`, `WhyFields.tsx` | the page that makes and changes one |
| `SilenceButton.tsx`, `QuickSilence.tsx`, `TimeStrip.tsx` | **Silence** beside an alert or a rule, and the dialog it opens, loaded with the first press |
| `SilenceMark.tsx` | the mark in the header and the message after a save |

The strings are `i18n/messages.silences.ts` (`ts`, and `tn` with a count).

**From an alert.** `linesOf` are the rule and the labels of the alert. All ticked, the scope is the alert itself (`alerts`); fewer, the rule and an `is` for each label that is left; none, `everything`, which the server has confirmed. An
alert without labels, such as the NoData alert of a rule, has a line of its own (`SELF_LINE`): while that is ticked it never becomes its rule.

**Saving.** `useSaving` sends a new silence with a uid of its own, so one whose answer was lost is made once. `silence.uid.taken` then means that an earlier try is there: when it isn't what the form says now, it is changed to
that (`PUT` with its etag, confirmed like any other). Likewise a change that is refused as stale, while what is stored is what this form sent before, goes over it. A press while the numbers are on their way is
remembered until they come, and forgotten when they can't be read. An answer to the same question from before counts only once it has been asked again. A wide one (`broad`), and one refused with `silence.confirm`, is asked about with
its counts; the way back has the focus, so that a second Enter agrees to nothing, and Enter in the reason agrees to nothing either. Any change of the scope or the time takes the question away. A stale change shows the present silence on request; one that is over can only be made
again.

**Time.** All that the forms draw is worked out in the zone of the form: the person's (the header's), or that of the repeat being changed, which the page then says. `when.test.ts` holds the windows against the cases of the server's own
test. "Now" and lengths go out as `minutes`, so the server's clock counts. A time that repeats is moved from the one that was taken hold of, or the next one, never from the first of the series, which can be long over (`heldStart`, `moved`); all its weekdays move with
A block of the week is drawn as high as its time is, and is taken hold of in no less than 24 px around it, within the day (`--hold`). The grip of its end counts in the lower third alone, also where a finger only comes near it (`edgeAt`).
it, also by a press on a free place (`placed`). After every change its next time is in sight, which can be earlier than the one that was moved, and the form says above Save when it would hold at once
(`atOnceText`), and until when: over all times that follow within a quarter of an hour, which the server joins (`holdsUntil`). Nothing is said, and nothing drawn, before the end that a time would have had which somebody ended:
the server starts no other before it.

**"Now" is the server's.** Every list of silences brings the `Date` of its answer; when the browser's clock is off by 5 s or more, `useNow` and `serverNow` correct it, so times left are right on a computer whose clock is wrong.
What holds is what the server's `state` says; the time only decides when to read again.

**The mark** is a chunk of its own, loaded after the header, and reads the silences in effect every 30 s and when the next one begins or ends. It counts silences, not alerts: one alert can be covered twice, and the API has no
total. While they can't be read it says **Silences unknown**, or beside what was known since when that is (**as of**);
when its chunk doesn't load, the header shows a button that loads it again (`shell/silenceMark.ts`). So a page never looks as if nothing were silenced when nobody knows. The forms say the same above the week and above the alerts
(`Doubtful`, over `doubtOf`). The mark isn't on the pages of silences, which say more.
The page's name, the star and the folder button have the first claim on the header, so the mark goes by the width of the part they share (`useRoom`, `data-room`): all of it from 640 px; from 460 px (`time`) without **+1 hour** and
the words, so the number and the time left; below that (`bell`) the bell and its number. What it leaves out stays in the page for a screen reader, but for the button, which is in the list too; its tooltip has the reason and the time left at any width.

**Not there yet**: an alert's own mark that it is silenced, in the history, on its page and on charts; the ways in from a panel, a board, a folder, a message and selected rows.

## History (#792)

`pages/alerts/history/` over `GET /alerting/events`
([alert events](../server/alert-history-api.md#alert-events), ALR-105, T16-043). The rule for this
page: it never says what the stored data doesn't prove.

| Path | What it holds |
|---|---|
| `alerts/history/eventList.ts` | `EventList` and what an answer changes in it: `takeFirst`, `takeMore`, `takeAgain`, `showHeld`. Pure |
| `alerts/history/useEventList.ts` | the reads: the poll, what runs further down, the search, and what is kept for Back |
| `alerts/history/address.ts` | `eventPath` and `readEventPath`, `eventUrl` (what Share copies), `eventWindow` (an event's range), `ruleOf` |
| `alerts/history/eventText.ts` | what an event says: its state in a word, how long, its condition, its log, what became of a message, and `overlayOf` for its chart. Pure |
| `alerts/history/useEvent.ts` | the page of one alert: its three reads and the ack |
| `state/useRangeOf.ts` | the range of a page about one thing with a time of its own |
| `state/useHistoryParams.ts` | the URL keys; a value that isn't one reads as none |
| `EventPage.tsx`, `EventChart.tsx`, `EventLog.tsx` | the page of one alert |
| `ShareButton.tsx` | Share (#794): `shell/useCopyLink.ts` copies, `shell/CopyResult.tsx` shows the link where the browser refuses; both are the board's Share too |
| `HistoryPage.tsx`, `EventRow.tsx`, `Filters.tsx` | the list; the strings are `i18n/messages.history.ts` (`th`) |

**The question** is the filters and the range. `from` is resolved when the question is made and stays;
`to` is left out while the range ends now. Another question, a new range or Refresh starts afresh; the
rows before stay, dimmed, until the first answer.

**Reading.** The first page every 5 s while the tab is in front, with `If-None-Match`, and at once on
a return. Every third time the pages below are read too (200 at a time, from the first page's own
cursor), down to the last row that still runs, so a row that new alerts pushed down is told its end.
Each request has a number: an answer to another question, or older than what a row was last told by,
changes nothing.

| In an answer | Effect |
|---|---|
| A known event | told anew where it is; no row ever moves |
| An event below the part that was loaded | not news: **Show more** brings it |
| A new event | put in by its start; held behind **n new alerts · Show** while the page is scrolled, a row has the focus or something is open over it |
| Anything, while the list has no row | the list starts afresh with it, and a search under way is given up |
| A page that ends after what is known (the time of the last first page, less a minute), or a full one above the rows | **50+ new alerts · Show**, or **Newer alerts may match · Show** when it holds none, starts afresh with it |
| A shown event missing where the answer covers its place (`reaches`: its last item, `searchedTo`, or everything without a cursor) | kept, muted: **No longer matches these filters**, and without a length, as that isn't known |
| A shown event below that place | unchanged |

**The head of the list** (`Section`) stays in sight while the page scrolls: what fires now with
**Show them**, else *As of 13:03*, and on its right the new alerts that wait (`news`). So nothing it says
covers a row or moves one: on a phone the new alerts take the place of the title and of **Show them** until they are shown.
Without a row to list, the same is a line above what is said instead, and *As of 13:03* is among its reasons.
A filter that is set says its name and its value, and wraps where it is long.

A row whose event is no longer told as running says **Was firing**, as it isn't known to be so now. A
range that ends later than now (today, picked in the calendar) is sent without its end and is live
until then.

**Unknowns.** `✓ Resolved` is only for `endedBy` `resolved`; a firing event with `normal` is **Data stopped** (`endText`). *No alerts* needs `unknowns()`
to be empty; else the reasons are listed, and a range under 24 h offers **Last 24 hours**. Beside rows, overdue rules and no running rule are said above the list, and what isn't known of the time before at
its end. A failed first read is an error with Retry; a failed refresh
keeps the rows, says since when, and the firing count then says *when last checked*. What runs has
lasted until the last evaluation, not until now, once alerting has stopped.

**Searching.** A page without a match is followed by up to five more by itself; **Keep searching** (and
**Show more**) goes on until a match, the end or **Stop**, and shows how far it is. When the pressed
button goes, the focus moves to the one in its place or the list; after **Show**, to the first row.

**Back.** The view, the scroll and the row in use are kept in memory per history entry (20 of them, 30
min), and read again at once.

The rows lead to the page of their alert, those of a deleted rule too.

**Share (#794).** A row's Share and the one in the head of an alert's page copy `eventUrl`: ids and a time, no range, title or
label. **Share view** copies the list's filters with the times that it was read for: `from` as it was resolved,
`to` the time of the last answer. The answer is a green *Link copied* beside a row's button for 2.5 s, *Copied* in the
others', and is announced; a refused clipboard opens a popover with the link selected. The time range dialog has
no Copy link on these pages.

**From a message's link (#795).** `alertLink=missing` or `alertLink=several` in the address is a notice above the list
([links in alert messages](../server/alert-links.md#the-alert-that-a-link-opens)). Any filter and any new range drops it.

Under 720 px the filters are in one popover. A row has columns while the list is 1,000 px wide or more, and is three lines below that;
as the list's own width decides (a container query), it goes by the menu being open or folded too. Both by the style sheet alone.

### The page of one alert

`/t/{tenant}/alerts/history/{rule}/{instance}/{at}`, over
[one event](../server/alert-history-api.md#one-event). The path names the event and holds no range: the
router adds no default time, and the page puts the range of the whole alert in the address, in place
(`useRangeOf`, `eventWindow`). One with a range keeps it, and **Whole alert** goes back.

Three reads, each with its own loading, error and Retry (`useEvent.ts`):

| Read | When |
|---|---|
| The event | at once; every 5 s while it runs, with `If-None-Match` |
| Its messages, the newest 20 | at once; every 5 s while it runs, for 10 min after its end and once more; then every 30 s while one of them is still being sent |
| Its series | once the range is known; the time goes on every 30 s while it runs and the range ends now. A failed refresh of the same range leaves the chart, with the failure and Retry beside it; another range that fails says so in its place |

The row over the page has **Back to the list**, **Older** and **Newer** at the left, and Share, Silence and Acknowledge at the right.

The header's Refresh reads all three again, and the list of messages starts afresh with the newest 20. **Older**, **Newer** and the other steps from one alert to another put the
focus on the head of the next. **Back to the list** goes past the ranges picked since (`list` in the entry's state).

- **The state** is lit by the health of its severity while it runs, and in green only after a recovery. After
  any other end it is named by its cause and keeps a trace of its health. *See what followed* leads to the
  next event when that began as this one ended; one that began later is said in a strip above all else, *It alerted
  again at 12:43*, with a link, as whoever comes from a message must not take the alert for over.
- **Stale** only by the server's `stale`: *Firing when last checked, 12:03*, and it has lasted until then.
- **The messages are bounded** (`eventMessages.ts`): the newest 20, then 50 more by **Show older**. Only the first page
  is polled; below it, messages that are still being sent are read again every 30 s, by at most 5 pages of 200.
  One that this didn't reach says *Was being sent when last read*. When 20 new ones no longer reach the known
  list, it starts afresh. **One hole is possible:** a message is listed by when it was queued, but recorded only
  when its body is made. One that is recorded late, below 20 newer ones, joins the list when that part is read
  again, else with Refresh.
- **An empty list of messages** is worded by the time of its own read, by the first that holds: *Last told at …*
  (`toldBefore`), *No notification yet* (it runs, or began under 10 min ago), *No notification names this
  alert. A message can leave alerts out.* A message has a ✖ only when it is known to have
  failed: *It isn't known whether it arrived*, *Waiting: the rule is paused*.
- **Acknowledge** sends `since`, the start of this run. A 409 says *The alert has changed* and the event is
  read again. One button changes its word, so the focus stays. No button without `canAck`.
- **The runbook** is a link only for `http(s)`, and when the redaction left it as it was; else text.
- **The chart** is `framePlan` and `ChartFrame` with an `alertModel` of this event alone: its pending and its
  own span in the lane, its line, its series set off, and marks for the ack and for delivered messages when they
  got through: the newest 19 and the first, and it says so when there are more. Its own series is always among
  the 500 that are drawn. A partial answer has the boards' **Partial data** badge. For a deleted rule nothing on it
  is a control. The data
  told anew every 5 s draws it again only when something changed.

Under 720 px it is one column, with the rule's name in the head, as the header has no room for it.

## Keyboard and accessibility

The history's list is a `grid` with one tab stop: ↑ ↓ Home End move between its rows, Enter opens,
→ goes to the row's Share and ← back, Space shows the labels behind **2 more**. **Back to the list** on an alert's page, or the browser's Back,
puts the focus on its row again.

Mod+S saves (inert while saving); Mod+Enter and Shift+Enter run the focused query; the condition
type's arrows skip Anomaly, which is disabled and described by why; `/` focuses the
Rules search. A rule's state is a glyph and a name, never colour alone. Fields are labelled as they read ("Query B", "Threshold value", "Label name 2");
outcomes are announced in a polite live region; severity is a glyph and a name, never colour alone.

## Look

All pages under Alerts are built of the parts of a board ([which](query-frame.md#other-pages-of-these-parts)): the row over the page (`Bar`),
with what it is about at the left and what can be done at the right, and every box a `Section` in the hue of its kind of thing
(`alerts/hues.ts`). No style sheet of theirs draws a box of its own (`kit-surface`).

- A section of a form is a `FormSection` (`alerts/shared`), its fields one below the other. The alert drawer on a board has the same.
- The rule editor: **Condition** has the severity in its head (`SeverityTag`), in the state's colour through `theme/stateEncoding`
  (`severityState`: SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch), as the preview's threshold lines have. The footer is sticky on
  `--surface-float` with `--elevation-2`; the summary of errors floats on it with `--elevation-state`.
- The contact point editor: each integration is a section that folds. What must be seen of a folded one, such as the answer of a test or
  an error, is its `always`. The row over the page is sticky, and the heads of the sections stop below it: the page measures it
  (`--bar-px`), as it has more lines in a narrow window.
- The page of one alert: its head is a panel lit by its state (`panelCard` with `litCard`).
- What lies over the whole page doesn't stand in a section, which is a layer of its own: the preview of a notification is put at the
  end of the editor (`createPortal`).
- Standalone is a muted chip, Linked (and "‹n› boards") the accent; a filter option's detail is mono and muted, and Show more is accent
  text over a hairline. Tokens only, in both themes.

## Tests

History (#792): `alerts/history/*.test.ts`, `useHistoryParams.test.ts`, `HistoryPage.test.tsx`,
`HttpApiEvents.test.ts`, `ShareButton.test.tsx`; `e2e:alert-history`, `e2e:alert-share`, `e2e:a11y-rooms`, `e2e:keyboard-only-rooms`.

Routing (#764): `alerts/routing/*.test.ts`, `RoutingPage.test.tsx`, `ImportPolicy.test.tsx`, `TryIt.test.tsx`,
`RuleSideCards.test.tsx`, `HttpApiContacts.test.ts`; `e2e:routing`, `e2e:a11y-rooms`,
`e2e:keyboard-only-rooms`.

Unit (`npm test`): `src/alerts/{draft,condition,fieldErrors}.test.ts`, `preview.test.tsx`; the
backtest (#578): `src/alerts/core/{corpus,parity,rule,simulate,figures}.test.ts`, the burn windows
(#684): `src/alerts/core/burn.test.ts` (`burn corpus`, `burn boundary`, `burn random corpus`,
`live fixture backtest`) and `spec sloBurn` in `src/alerts/spec.test.ts`, and
`src/alerts/backtest.test.ts`, and the zero-tick answer in `src/api/HttpApi.test.ts`;
`links/{pin,state,text,diff,resync}.test.ts`; `src/api/HttpApiRules.test.ts`, `StubApiRules.test.ts`,
`StubApiLinks.test.ts` (#674);
`src/pages/alerts/{RuleEditorPage,RuleEditorBacktest,ConditionBuilder,PinDialog,RuleSideCards,RulesPage,ManagedBadge}.test.tsx`,
`src/alerts/{useRuleBacktest,rulePanel}.test.ts(x)` (#627)
(#672: the export, the managed row, badge, editor lock and pin dialog, the YAML card),
`src/pages/alerts/ImportDialog.test.tsx` (#682: preview and commit, refused items, a changed
import, a file over 16 MiB) and the import call in `src/api/HttpApiRules.test.ts`,
`src/alerts/{ruleYaml,managed}.test.ts` (#672, `unit:rule-yaml-canonical`)
(#529: filters beyond the first page, URL values resolving, the link and owner team cells);
`src/state/useRuleListParams.test.ts` and `src/api/stub/rules.test.ts` (#529);
contact points (#763): `src/alerts/contacts/{secret,kinds,draft,errors,testResult}.test.ts`,
`src/api/HttpApiContacts.test.ts`,
`src/pages/alerts/contacts/{ContactPointEditorPage,MoveRole,DeleteContactPoint,ContactPointsPage}.test.tsx`;
`src/shell/Sidebar.test.tsx`; `src/pages/explore/prom/PromPage.createAlert.test.tsx`; the board's
linked rules: `src/alerts/{boardAlerts,states,ruleChip,problemKeys,linkIntent}.test.ts(x)`,
`src/api/HttpApiOverlays.test.ts`, `src/pages/board/PanelAlerts.test.tsx`,
`src/inspector/AlertsSection.test.tsx`; authoring on the chart:
`src/alerts/{fromPanel,seed,submission}.test.ts`,
`src/pages/board/{PanelAlertEditor,PromoteThresholdsDialog,BoardPanelsAlertMenu}.test.tsx`; drift,
Compare and Re-sync: `src/pages/board/LinkDriftDialog.test.tsx`, the drifted rows in
`PanelAlerts.test.tsx`, the drawer chip in `PanelAlertEditor.test.tsx` and the Boards card in
`RuleSideCards.test.tsx`; the
Explore prefill in `RuleEditorPage.test.tsx` and the Create alert action in
`src/inspector/Inspector.test.tsx`. End to end, Chromium only: `e2e:standalone-rule-editor`
(`e2e/standalone-rule-editor.spec.ts`), `golden:rule-editor` (`e2e/golden-rule-editor.spec.ts`),
`e2e:panel-alert-overlays` (`e2e/panel-alert-overlays.spec.ts`, part A), and `e2e:panel-add-alert`,
`e2e:promote-thresholds`, `e2e:create-alert-from-inspector` and `e2e:alert-drawer-backtest` (part
A) (`e2e/{panel-add-alert,promote-thresholds,create-alert-from-inspector,alert-drawer-backtest}.spec.ts`),
`e2e:rule-drift-resync` (`e2e/rule-drift-resync.spec.ts`, #674); `e2e:alert-links`
(`e2e/alert-links.spec.ts`, #795: [links in alert messages](../server/alert-links.md)); `e2e:contact-point-send` and
`e2e:contact-points` (`e2e/{contact-point-send,contact-points}.spec.ts`, #763); the Rules room's INP document of
`bench:inp-rooms` (#529); `bench:backtest-drag` (#578). Silences: `src/alerts/silences/{when,scope,words}.test.ts`, `src/api/http/silences.test.ts`,
`src/pages/alerts/silences/{QuickSilence,SilencesPage}.test.tsx`, `e2e:silence` (`e2e/silences.spec.ts`), `golden:silences`
(`e2e/golden-silences.spec.ts`), `e2e:alert-lists-room` (`e2e/alert-lists-room.spec.ts`), `golden:alert-rules`
(`e2e/golden-alert-rules.spec.ts`), `golden:alert-pages`
(`e2e/golden-alert-pages.spec.ts`) and L36 of the [keyboard script](README.md#keyboard-coverage).
