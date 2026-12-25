# Notification templates

This page covers the template engine of alert notifications (#573 part A): the in-house executor
`internal/gotmpl`, the data model and the default templates of `internal/notify/templates`, how
the delivery worker renders a notification once into its stored body, a contact point's title and
text overrides, the organisation's [template library](#the-template-library) (#628 part 1) and
the preview route. The rule and past-firing preview is #628 part 2. The push default and its compact
link are #630 part A ([the push](#the-push), [push links](alert-links.md)); the push transport is
the [push integration](push.md) (#662).

The user's view is [Alerting](../user/alerting.md#notification-templates). The overview of all
alerting pages is [Alerting in the server](alerting.md).

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.11, T16-019, T16-020, T16-027 and
T16-028; [07](../../designs/product/07-alerting.md) ALR-064, ALR-065 and ALR-067;
[T11](../../designs/technical/T11-postgres-schema.md) §4.6 (`notification_templates`), T11-003,
T11-005 and T11-017;
[T18](../../designs/technical/T18-security.md) T18-024;
[ADR-0015](../../designs/adr/0015-go-bff.md) (Go's parser, an in-house executor) and
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md) (one render, a stored
body sent verbatim).

## The language

A template is Go template syntax: actions, pipelines, variables (`:=` and `=`; assigning to a
variable never declared is an exec error), `if`/`else if`,
`range` (lists, sorted maps, integers; `break`, `continue`, `else`), `with` and `else with`,
`define`, `template` and `block`. The trees come from the standard library's
`text/template/parse`, so syntax and error positions are Go's own. The executor is in-house: its
semantics are the standard executor's with `missingkey=zero` (a missing label is `""`), node by
node, and the differential corpus holds it to that byte for byte.

### Functions

| Group | Functions |
|---|---|
| Standard | `and or not len index slice eq ne lt le gt ge print printf println html js urlquery` |
| Strings | `toUpper toLower title trimSpace contains hasPrefix hasSuffix join truncate` |
| Collections | `stringSlice list append dict toJson` |
| Times | `date tz toDate humanizeDuration` |
| Numbers | `add sub` |
| Patterns | `match reReplaceAll` (RE2: at most 1 KiB, 32 per execution, and a program of at most 2 000 instructions. A count from the parsed pattern (each node, literal rune, capture and optional copy once, counted repetitions multiplied out) refuses what would explode, past twice the cap, before anything is compiled; then the simplified pattern is compiled with `regexp/syntax` and its exact instruction count decides. Matching charges input bytes × instructions / 1024 steps) |
| Web | `safeUrl urlUnescape safeHtml` |
| Notifications | `lensLink causalSentence chartImage` |

Argument order puts the subject last, so pipelines read naturally: `contains sub s`, `hasPrefix p s`,
`join sep list`, `date layout time`, `tz zone time`, `toDate layout text`, `truncate n s`,
`reReplaceAll pattern replacement text`.

- `truncate n s` keeps at most `n` runes; a cut keeps `n − 1` and adds `…`.
- `lensLink a` is `""` without a generator URL, else the URL with `fp=<fingerprint>`,
  `from=<start − 1 h, ms>` and `to=<end + 15 min, ms>` (or `to=now` while firing).
- `causalSentence d` is `.RCA.Sentence`; `chartImage` is `""` until chart images (ALR-066).
- `title` is English title case. `toDate` parses in UTC whatever the server's zone, and `tz` reads
  only the zone database embedded in the binary, so a render is the same on every host.
- `add` and `sub` keep integers integers (overflow is an error) and make a float from any float
  (an infinite result is an error).
- `slice` takes up to three indexes with the standard bounds: every index at most the capacity,
  `i ≤ j ≤ k`, the result's capacity `k − i`, so a slice can be resliced up to the capacity it was
  given; the model's lists start with capacity equal to length. A string takes at most two.
- `eq` and `ne` compare the comparable model values (`.Incident`, a label pair) field by field; an
  alert, a label set or the RCA card cannot be compared, nor can values of different kinds (a list
  and a struct, in either order): an error, as in Go. The root `$` is a pointer: `eq $ $` compares
  identity, and `$` against a struct is an error. An action prints the root as `{…}`; `print` and
  `printf "%v"` print it as `&{…}`, as Go does.
- `humanizeDuration` takes seconds: `1d 2h 3m 4s` (leading zero units dropped), `1.5s` under a
  minute (four significant digits), and `ms`, `µs` or `ns` under a second.
- The only methods on a time are `Format`, `Unix`, `UnixMilli`, `UTC` and `IsZero`.

**Forbidden.** `now`, `since` and `call` parse but fail the parse with `forbidden`: no clock and no
reflection reach a template. `printf` is narrowed: its format must be a string literal (not data, a
variable or the pipeline); the verbs are `s d f v q x`, the flags `-` and `0`, and a width or
precision is a literal of at most 4096. Anything else, and an imaginary constant, is `forbidden`;
so is, at run time, a verb that does not fit its operand or a missing or extra operand (where
the standard formatter would print a `%!` marker).
A template that defines a name already defined (a default's, say) is `forbidden` too.

### The data model

| Field | Type | Notes |
|---|---|---|
| `.Receiver` | string | the contact point's name |
| `.Status` | string | `firing` or `resolved` |
| `.NotificationReason` | string | `first`, `escalated`, `repeat`, `resolved`, … |
| `.ExternalURL` | string | `server.public_url` |
| `.Alerts` | list of alerts | the alerts sent; methods `.Firing`, `.Resolved` |
| `.FiringCount`, `.ResolvedCount` | int | counted once, so a title never copies the list |
| `.NewCount` | int | how many of the firing alerts are `.New` (#783) |
| `.GroupLabels`, `.CommonLabels`, `.CommonAnnotations`, `.RouteLabels` | label sets | methods `.SortedPairs`, `.Names`, `.Values`, `.Remove (stringSlice …)`; a missing name is `""` |
| `.Incident` | `ID`, `Title` | an incident group's notification only (#694): `ID` its number (`INC-42`), `Title` the routed alerts' common `alertname` (the payload's `commonLabels.alertname`, `""` when they differ); both `""` for any other notification. Nothing else of the incident is read: its title, its other alerts and entities may be outside the receiver's scope |
| `.RCA` | `Sentence`, `Impact`, `Origin`, `Change`, `Confidence`, `Evidence` | empty until the RCA engine (T15) |
| `.Test` | bool | a test send |
| `.AlertName` | string | what the notification is named after (#776): a rule's name, or `name + 2 more`; [the rule](#the-name-in-the-title). `.GroupLabels.alertname` is set only for a group by `alertname` |

An alert has `.Status`, `.Labels`, `.Annotations`, `.StartsAt`, `.EndsAt` (zero while firing),
`.GeneratorURL`, `.Fingerprint` and `.New`: true on a firing alert that no delivered message to this
integration has carried as firing since it began ([when](alert-delivery.md#new-alerts)), false
otherwise and when that is not known (a preview of the templates, a test send). A label `pulsus_state` carries the evaluator's state
(`firing`, `nodata`, `error`, …).

### The Markdown mode

incident.io renders the text as Markdown (#756). In that mode (`gotmpl.ModeMarkdown`) the value of each action gets a `\`
before what could start markup or hide where a link goes, and nothing else, so an ordinary alert reads the same even
where a receiver shows the source. The template's own markup is kept, in an override too.

| In a value | Escaped when |
|---|---|
| `[` `]` | always: no link and no image |
| `` ` `` | always |
| `*` | always, but in a bare URL |
| `<` | a letter, `/`, `!` or `?` follows, or it ends the value (the next value could complete a tag). `p99 < 300 ms` stays |
| `_` | not between two ASCII letters or digits, and not in a bare URL. `node_cpu_seconds_total` stays |
| `\` | ASCII punctuation follows, or it ends the value. `C:\data` stays |
| `#` or `~~~` | it starts the value, after any white space: a heading, or a code fence that would take in the text after it |
| a line break or a tab | becomes a space, so a value stays on its line |

A bare URL (`http://` or `https://`, up to white space, `<`, `>` or a quote) keeps its `_` and `*`, because a `\` would
become part of the address where bare URLs turn into links. The other rows hold inside it, so it cannot hide where a
link goes; a URL with a `[` in it gets a `\` and may not open. A value that the template puts first on a line can still start
a list, a quote or a rule: that ends with its line and changes only the look. The redaction policy runs before the
escape. `TestMarkdownMode`, `TestMarkdownURL` and `TestMarkdownValueStart` have the cases.

### The wiki mode

Jira renders the text as its own markup (#757). In that mode (`gotmpl.ModeWiki`) the value of each action cannot make a
link, a mention, an image or a macro, nor change the target of a link that the template writes around it, and nothing else
changes; the template's own markup is kept, in an override too.

| In a value | Becomes | In a bare URL |
|---|---|---|
| `[`, `{` | `\[`, `\{` | `%5B`, `%7B` |
| `]`, `\|` | `&#93;`, `&#124;` | `%5D`, `%7C` |
| `!` | `\!` | `%21` |
| `\` before ASCII punctuation or at the end of the value | `&#92;`. `C:\data` stays | `%5C` |
| a line break or a tab | a space | ends the URL |

A percent-encoded URL leads to the same place, but for a page address behind `#!`, which few sites still use, and an address
whose host is an IPv6 number (`http://[2001:db8::1]:9090/`): its brackets cannot be told from a link's, so it does not open. Use a
host name there, in `server.public_url` too. A `!`, `]` or `|` at the end of an address, before any `.`, `,`, `;`, `:`, `)` or `}`, is
text and not part of it; but a `]` whose `[` is in the address belongs to it, as in `…?g0.expr=rate(x[5m])`.

Emphasis and lists stay as they are: they change only the look. `TestWikiMode` has the cases.

## Budgets (T16-020)

Every execution has one budget, and each failure is its own code:

| Code | Default | What counts |
|---|---|---|
| `steps` | 100 000 | one per node, command, argument, field in a chain, loop iteration and visited element, plus ⌈len/1024⌉ per write and the work of a regex match |
| `output` | 256 KiB | bytes of the result |
| `memory` | 4 MiB | every allocation a function, field, escaper or collection method makes, and every argument list (16 bytes per argument), charged before it is made; also any one value over 256 KiB, more than 10 000 visited elements, and a regex over its limits |
| `depth` | 64 template calls, 32 levels of a walked value | nesting |
| `deadline` | 1 s | a wall-clock backstop, also checked at entry, after every hook and regex call, and before a result is returned (a done context fails it) |

**The total charging rule.** Nothing in a built-in, a data-model field, an escaper or a collection
method allocates except through the budget. Copies (`list`, `dict`, `append`, `.SortedPairs`,
`.Firing`, …) charge a visit and the element's deep size per element, so a list that shares itself
costs what it would cost unshared. `printf` formats once against a counter, charges the exact
count, then formats for real (its 9 KiB number scratch is charged once, at the first `printf`).
Case mappers charge three bytes per input byte, `reReplaceAll` its worst case before it runs.
`TestBuiltinsAllocOnlyViaBudget` reads the source of every such function and probes each one with
no memory left.

**Sandbox.** A depguard rule (`gotmpl-sandbox`) keeps `os`, `net` (but `net/url`), `syscall`,
`io/fs`, `plugin`, `unsafe`, `reflect`, `text/template`, `html/template` and `time/tzdata` out of
the executor.

## Errors

A failure is a `*gotmpl.Error`: its code, its location `name:line:col` (a syntax error has its line
only), and at most 80 bytes of the template source at the failing node. The message is fixed per
code: no data value is ever in an error, a log or a preview. An execution that fails returns no
output at all.

## Defaults (T16-027, ALR-065)

The defaults are embedded (`internal/notify/templates/defaults/`):

| Kind | Title | Text | HTML |
|---|---|---|---|
| `webhook` | `pulsus.title` | `pulsus.text` (the body's `message`) | — |
| `slack` | `pulsus.title` | `slack.text`, escaped for chat markup, with bold names and `<url\|Open in Alert Lens>` | — |
| `email` | `pulsus.title` | `pulsus.text` | `email.html`: the RCA card and the alerts as tables |
| `teams` | `pulsus.title` | `pulsus.teams`: `pulsus.text` without the link lines (the card has buttons) | — |
| `incidentio` | `pulsus.title` | `pulsus.text`, in the [Markdown mode](#the-markdown-mode) | — |
| `jira` | `pulsus.ticket_title`: `<.AlertName> · <severity>`, or `Alert` without a name. A ticket keeps its summary, so it has no state and no count | `pulsus.text`, in the [wiki mode](#the-wiki-mode) | — |
| SMS (preview only) | — | `pulsus.text`, cut at 160 characters | — |

The title is `● Firing (N): <.AlertName> · <severity>` or `✓ Resolved: …`
([the name](#the-name-in-the-title)). The text starts with the
RCA card when it is present (the causal sentence, impact, `⊕` origin and the change), then at most
ten alerts (the loop stops at the tenth, so a group of any size renders within the budget), each
with its glyph (`●` firing, `⊘` NoData, `✖` Error, `✓` resolved), summary, start
and end, and its Alert Lens link, then `… and N more`. The Slack and email defaults are used by
the [Slack](slack.md) and [email](email.md) integrations (#574): Slack escapes the title and cuts
the text into sections; email writes the title as the Subject and the HTML as the document's body.
The [Teams](teams.md) default (#755) is shown as a card, a block per line.

### The name in the title

Every kind's default title takes its name from `.AlertName`, whatever the group is by (#776). It is
worked out once per notification, over the alerts selected for sending
(`internal/notify/templates/alertname.go`):

| Notification | Group | Default title |
|---|---|---|
| one rule firing, two alerts | by `alertname`, by another label, by incident | `● Firing (2): High latency · SEV3` |
| three rules firing | by another label or by incident | `● Firing (3): High latency + 2 more · SEV3` |
| two rules known to the receiver, a third joins | the same | `● Firing (3): API errors (new) + 2 more · SEV3` |
| the repeat of that message | the same | `● Firing (3): High latency + 2 more · SEV3` |
| the first rule resolved, two still firing | the same | `● Firing (2): Disk full + 1 more · SEV3` |
| all resolved after that | the same | `✓ Resolved: Disk full + 1 more · SEV3` |

- **One name** when the alerts share one `alertname`; else the lead's and ` + N more`, where N counts
  the other names (not alerts). Blank names are not counted.
- **A firing notification names the rules that fire.** A rule listed only as resolved is in the text,
  not in the title. A resolved notification, which has no firing alert, names all of its rules.
- **A group by `alertname`** is always named by the group's label, so it keeps its name when the rule
  is renamed while it fires.
- **The lead** is one alert: of the firing ones (of all when none fires) a new one before those the
  receiver knows (#783), then the one that started first, ties by name, then by fingerprint. An alert of a paused rule, which stays listed as firing while its
  rule is paused, leads only when nothing else fires, and one without a name only after those with one. The order of
  the alerts in the payload does not matter. The [push link](alert-links.md) opens this alert, and
  the Slack, Teams, email, PagerDuty, incident.io and Jira lists show it first, then the other new alerts, then the rest,
  each in the payload's order, so `index .Alerts 0` in an override is the lead there. The webhook keeps its own order
  (by start, then fingerprint), and a pipeline notification the watchdog's (undelivered findings
  first).
- **` (new)`** follows the name when the lead is new and another firing alert is not, so a title whose
  name changed says why. It is not added when a known alert that fires has the same name, nor in a
  group by `alertname`: a second instance of a known rule keeps the title, and its line and the push
  show which one it is. When everything is new (the first message of a group) or nothing is (a repeat),
  the title and the lists are as without it. In a message with both, a new alert's line starts with
  `New · ` (bold in Slack; in the email table's state cell).
- **Firing and resolved agree.** The resolved title names the alert that started first, new or not: after
  `● Firing (2): API errors (new) + 1 more` comes `✓ Resolved: Disk full + 1 more`, the name of the
  first message and of every repeat; both messages list both rules. The dispatcher's resolved message carries the members its last
  message listed as firing, with the same starts, so it has the name of that message's repeat, also when others
  resolved in between. There are four exceptions. An alert that was inhibited meanwhile and
  ends with the rest is named again. One whose rule was disabled meanwhile is not. One whose rule was
  paused at the last firing message and is resumed before the end may lead again. And a rule
  renamed while it fires is resolved under its new name, unless the group is by `alertname`: alerts
  carry the rule's title as it is when the message is made.
- **Alerts not sent.** A rule whose alerts the webhook's `maxAlerts` left out is neither named nor
  counted, and when it leaves only new alerts the title has no ` (new)`. A body rendered again over fewer alerts (a size limit) keeps the name; only the firing
  count changes.
- **Redaction.** The name passes the policy under the label key `alertname`, as the label itself
  does, before it is cut and before ` (new)` and the count are added. Names that mask alike still count as
  different ones. `.Incident.Title` passes it under the same key.
- **Length.** The name is cut to 200 characters with `…` (as long as a rule's title may be), so the count, the severity and `[TEST] `
  still fit in the title's 250.
- **No name.** A name of only spaces counts as none. Without any name among the alerts it is taken
  from, the title leaves the name and its colon out; an alert's line, button or link says `alert`.

An override may use `.AlertName` too; it gets ` (new)` with it. One that wants its own words uses
`.New` and `.NewCount`:

```
{{ range .Alerts.Firing }}{{ if .New }}[NEW] {{ end }}{{ .Labels.alertname }}: {{ .Annotations.summary }}
{{ end }}{{ if .NewCount }}{{ .NewCount }} of {{ .FiringCount }} are new{{ end }}
```

`toJson` of an alert has the member `New` too. While an older server still runs during an upgrade, a
notification it renders falls back to that server's default for the part (`template_fallback`
`exec`).

Pipeline notifications are named `PipelineHealth`, heartbeats `Watchdog` and test sends `TEST`. A
digest is titled by its number of notifications, each of which keeps its own title inside.

## The push

The push body (#630, ALR-065, T16-027) is composed in Go, not by a template: there is no push
override. It is rendered with the other outputs when the render input has a `PushBase` (the
worker passes `server.public_url` from #662; the preview passes the sample's URL), into the stored
body, so a retry sends the same window.

**Parts, in display order:** the title, the RCA card's impact, `⊕ ` + origin, `Δ ` + change, and
the causal sentence, joined by ` · `, then one space and the [compact link](alert-links.md), which
is never cut. An empty part is absent (no separator). CR, LF and TAB become spaces and each part is
trimmed.

**The budget.** At most 178 characters; 171 on a test send, which then gets `[TEST] ` in front.

1. The link and its space are reserved.
2. Each present part reserves its separator, its decoration and `min(length, 8)`. If that does not
   fit, the render fails with `push link unavailable`.
3. The spare characters go to origin, then change, impact, sentence and title, each up to its full
   length.
4. A part given `n` characters fewer than it has keeps its first ⌈(n−1)/2⌉ and last ⌊(n−1)/2⌋
   characters around `…`, so both the head and the tail of a name survive.

The sample with the golden's RCA card (178 characters):

```text
● Fi…cal · 2.1%…est · ⊕ payments-api pod checkout-7f9 · Δ deploy 4512 (config: retry budget 0) · Chec…pi. https://dash.example.test/a/checkout-errors/00000000000000a1/hjamc.hjap9
```

On a test send the change part is cut to `deploy 4512 (c…etry budget 0)` and the push starts with
`[TEST] `. Without the RCA card the push is the title and the link:
`● Firing (2): Checkout error rate · critical https://dash.example.test/a/…/hjamc.hjap9` (117
characters).

**Redaction (T16-019).** The title (the title slot's raw output, so a title override applies) and each RCA part pass the policy
before they are measured, so the cut works on what is sent. The link must pass the policy
unchanged; after composition the push is finished like every output (the marker, the policy over
the whole, the oversize mask), and it must still end with the space and the link. Otherwise the
render fails with `push link could not be preserved`: a link is never altered, cut or replaced by
another.

**Failures.** Both are recorded the way a lost test marker is: the job fails with the error's own
message on its decision row, and nothing is stored or sent.

| Error | Message | Test reason | When |
|---|---|---|---|
| `model.ErrPushLink` | `push link unavailable` | `settings_invalid` | the link cannot be built (no alert, a uid or fingerprint outside its pattern, no render time, a window past the codec's range), or the parts' minimum does not fit |
| `model.ErrPushLinkRedacted` | `push link could not be preserved` | `redaction_failed` | the policy would alter the link, or the finished push no longer ends with it |

## Rendering a notification

```mermaid
flowchart LR
  N[job payload] --> S[integration's alert selection]
  S --> D[data: every tenant string redacted]
  D --> O{override?}
  O -- yes --> X[run override] -- template error --> F[run default, flag fallback]
  O -- no --> F2[run default]
  X -- ok --> Fin
  F --> Fin[finish each output]
  F2 --> Fin
  Fin --> B[integration body]
  B --> DB[(stored body, template_fallback)]
```

1. **Selection.** An integration that implements `AlertSelector` orders the alerts and applies its
   own cap first (the webhook: firing first, then start, then fingerprint, and `maxAlerts`,
   which drops the alerts of paused rules before others that fire). The
   templates render only the alerts that will be sent, so a dropped alert's values never reach a
   message.
2. **Data.** Label and annotation keys and values (`redact.Map`), the receiver, the external URL,
   the reason and each generator URL pass the organisation's policy. Statuses, fingerprints and
   times are service values, exempt. The data is redacted once per job (a render session) and
   reused when the body renders again over fewer alerts.
3. **Execution.** The override if the contact point has one, else the default, with the kind's
   escaping (plain text, chat markup, or HTML for the email body) and the policy as the output
   hook: every action's value passes the policy before it is escaped. An override that fails
   (`*gotmpl.Error`) falls back to the default and sets the job's flag; a policy failure is never a
   fallback; a default that fails fails the job (`notification could not be rendered`). Template
   executions of one render are bounded by 2 s.
4. **Finishing**, per output, in order. The limit `L` is 250 characters for the title, 160 for the
   SMS preview and 256 KiB for the text and HTML; `P` is `[TEST] `, for a test send only.
   1. The title's line breaks become spaces; it is trimmed.
   2. It is cut to `L` (less `P`'s seven characters on a test send) with `truncate`.
   3. On a test send, `P` is added.
   4. The whole output passes the policy (an error fails closed: `redaction policy failed`).
   5. If the result is longer than `L`, it is replaced by the policy's result for
      `P + [redacted-oversize]`; a failure, or a replacement still over `L`, fails closed.
   6. On a test send whose result lost the `P` prefix, `P` is added back; if that makes it longer
      than `L`, the job fails with `test marker could not be preserved` (test reason
      `redaction_failed`).

   Every stored byte is a policy result or the exempt marker. An output over 64 KiB is masked whole
   by the policy (`[redacted-oversize]`).
5. **Body.** The webhook writes `title` and `message` and encodes against 4 MiB: a body over it
   drops alerts from the end (counted in `truncatedAlerts`) and renders the title and message again
   over the alerts kept, up to seven rounds; the eighth takes the longest prefix that fits with the
   worst-case title and message and renders once more; every size is measured as the body encodes
   it (no HTML escaping). The job stores the body, its hash and the fallback code of the render that
   body encodes (`delivery_jobs.template_fallback`); a trigger copies it to every delivery row of
   the job, whichever binary inserts the row. The worker memoises the job's policy results, so the
   data and the body redact each value once.

A retry, a takeover and a schema-14 body are sent byte-identical: nothing is rendered again
(ADR-0074 §4).

**What the render reads.** A job without a body reads the contact point and, when it has
overrides, every [library](#the-template-library) entry in one statement (`ContactPointForRender`),
so the overrides, the settings and the library come from one snapshot. For a kind with secrets
(webhook, Slack, email, push) the worker first takes the secrets' REPEATABLE READ snapshot (the
secrets and the settings they are used with) and keeps its contact point version `V`; the render's
statement must read the contact point at `V` before the body is stored. A save in between rolls the
render back (nothing stored, nothing frozen), and the worker takes the snapshot again once; a
second save releases the claim with no attempt counted (`alerting_delivery_load_raced`), and the
job is claimed again. A body is therefore never sent with settings, secrets, overrides or a library
it was not rendered with. A kind without secrets renders from the one statement alone; a job that
has a body reads the contact point and then the secrets' snapshot, as before.

## Overrides and the save check

A contact point's `templates` member is `{"title"?, "text"?}`; an absent or null member renders the
default, and `{}` or `null` clears both. Each member is 1 to 16 384 bytes. At save the engine
parses each one, refuses a forbidden form, checks that every name it calls with `{{template}}`
resolves in the defaults, the organisation's stored [library](#the-template-library) or its own
defines (statically: a call in a branch the sample never runs counts too), and executes it, joined
to the library, on the sample notification for every kind the contact point has: a failure is
`contact.templates.<member>.invalid`, a budget's `contact.templates.<member>.budget`, all in one
422. The save reads the library under the library lock held shared until its commit, so a library
write cannot strand what it saves. The stored form is canonical JSON (NULL when
none), and a change counts as a change of the contact point (a new version and an audit diff). See
[Contact points API](contact-points.md#templates).

## The template library

An organisation's library (`notification_templates`, migration 32) holds named Go template
sources. An entry's name and every name it `define`s are templates that a contact point's
overrides, and other entries, call with `{{template "name" .}}`:

```gotemplate
{{/* entry "footer" */}}
{{ define "footer" }}— {{ .CommonLabels.team }} on-call · {{ .ExternalURL }}{{ end }}
{{ define "footer.short" }}— {{ .CommonLabels.team }}{{ end }}
```

A text override `{{ template "pulsus.text" . }}{{ "\n" }}{{ template "footer" . }}` then renders the
default text and the footer. The defaults and every entry compile into one immutable set and the
override joins it, so a library template runs in its caller's budget, output hook and escaping
mode: called from a Slack text it is chat markup, and every value passes the policy (T16-019,
T16-020).

**Limits.** 100 entries, each 1 to 65 536 bytes of UTF-8, 512 KiB per organisation.

**The save check** is static: nothing executes, since a fragment's dot may be one alert, not the
notification. In one 422, sorted by pointer:

| Pointer | Key | When |
|---|---|---|
| `/name` | `template.name.invalid` | the name does not match `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$` |
| `/name` | `template.name.reserved` | a default template's name, a name starting `pulsus.`, `override.` or `defaults/`, or `html` |
| `/name` | `template.name.taken` | another entry defines the name |
| `/name` | `template.limit.count` | the write makes more than 100 entries |
| `/body` | `template.body.invalid` | not 1 to 65 536 bytes of UTF-8, a syntax error, or a forbidden function or form |
| `/body` | `template.define.reserved` | a define with a reserved name |
| `/body` | `template.define.taken` | a define another entry provides |
| `/body` | `template.body.unresolved` | a call that neither the defaults, the library nor the entry itself provides |
| `/body` | `template.limit.size` | the write makes more than 512 KiB |

**In use.** A create, update or delete that would break a referrer is refused, 409 with
`hint.reason` `template_in_use` and `hint.refs` `{contactPoints, templates}` (sorted, at most 100
each), and writes nothing. A referrer is another entry whose calls resolve before the write and not
after it, or a saved override member that compiles before and not after. It compiles when it joins
the library (no non-empty template defined twice) and every name it calls resolves there or in its
own defines. So deleting `footer`, removing a define a contact point calls, or adding an entry
whose define collides with an override's own define are all refused.

**Locking.** A library write takes the transaction-scoped advisory lock `'pulsus.tpllib:' ‖ org`
exclusively, then reads the library and every saved override; a contact point save with overrides
takes it shared from its library read to its commit. Lock order: contact point row → library
(shared) → secrets → audit; a library write takes library → audit and locks no contact point row.

**Versions, ETags and audit.** An entry is one mutable row. Its ETag is the strong
`"<id>.<version>"` (lowercase UUID, decimal): the id is new on each create, so a tag is never
repeated after the entry is deleted and created again. The JSON `etag` member carries the same
strong tag, quotes included, so a client sends either back verbatim. PUT and DELETE need `If-Match` (428 without,
400 for anything but exactly one such tag) and match the name, id and version; a mismatch is 409
`stale` with `current`. Saving the stored body is `changed: false` and writes nothing. Each write
is audited `notification_template.create`, `.update` or `.delete` (resource kind
`notification_template`, id the name): the create's diff adds `{name, body}`, the update's
replaces `/body`, and the delete's tests the deleted `{name, body}` and replaces it with null, so
the body stays in the audit chain.

**The routes** (organisation-scoped; reads `alert.contact.read`, writes `alert.contact.write`;
bodies at most 160 KiB, strict: an unknown or wrong-case member, trailing data or a missing member
is 400 `template.schema.invalid`):

| Route | Answers |
|---|---|
| `GET /api/dash/v1/alerting/notification-templates` | 200 `{items: [{name, version, etag, bytes, defines, updatedAt}]}` by name |
| `POST /api/dash/v1/alerting/notification-templates` `{name, body}` | 201 the entry, `ETag`, `Location`; 409 `template_exists` or `template_in_use`; 422 |
| `GET …/notification-templates/{name}` | 200 the entry with `body`, `calls` and `usedBy` (what calls anything it provides), read in one snapshot, `ETag`; 404 |
| `PUT …/notification-templates/{name}` `{body}` | 200 `{changed, template}`, `ETag`; 404, 409, 422, 428 |
| `DELETE …/notification-templates/{name}` | 204; 404, 409, 428 |

```json
{"name": "footer", "version": 2, "etag": "\"0193f0a0-0000-7000-8000-00000000abcd.2\"", "bytes": 98,
 "defines": ["footer.short"], "updatedAt": "2026-12-14T12:00:00Z",
 "body": "{{ define \"footer\" }}…{{ end }}…", "calls": [],
 "usedBy": {"contactPoints": ["pager"], "templates": []}, "createdAt": "2026-12-14T11:00:00Z"}
```

**At send.** The worker resolves the library from the rows its render statement read, cached by
the organisation and the rows' (id, version): the key is hex SHA-256 of the organisation and the
pairs in id order, and a new version is a new key. The cache is LRU, at most 512 libraries or
32 MiB of their source. A library whose rows do not compile together (possible only under another
release, or after a direct database edit) is cached broken, logged
`alerting_template_library_unusable` with the organisation and the code, and renders the defaults
alone. A call to a template the set lacks (an entry deleted under an older binary, or a library
that is broken) fails the override with `exec`: the default renders, flagged on the job and its
rows.

## The preview route

This route previews templates over a fixed sample. To preview a rule's real firing, routed and sent
to each integration, use the [notification preview](alert-preview.md) (#709); it lists an
override that fell back by its member, code, position and fixed message only, never its source.

`POST /api/dash/v1/alerting/templates/preview` (`previewTemplates`, permission
`alert.contact.write`) renders the sample notification for `kind` (`email`, `slack`, `teams` or `webhook`)
with the given `templates`, under the organisation's saved policy, as the worker would (not a test
send). Each template runs once: the errors are those of the execution whose output is returned,
and a policy failure answers 503 with no preview. The SMS is always plain text: for Slack, the
same evaluation of the text override yields both its chat markup and its plain form (the plain
form has its own output budget and never changes the text's result), and without an override,
when it fell back, or when its plain form overflowed, the SMS is the plain default `pulsus.text`.
`outputs.push` is [the push](#the-push) of the sample, rendered at 2026-01-01T00:30Z with the
sample's URL as its base; a push link the policy would alter fails the preview with 503, as a
failed default does. Member names are exact (`Title` is a 400); a `null` member renders the
default. The overrides render with the organisation's stored library.

**A draft library entry.** `library: {name, body}` (or `null`) replaces the stored entry of that
name, or adds one, for this preview only. The draft is checked as a save is: each issue is an error
`{"template": "library", …}`, `parse` and `forbidden` positioned as an override's error, any other
issue `forbidden` at line 0; the outputs are then the stored library's and `ok` is false. A clean
draft renders with an uncached compile of the stored library and the draft. A `library` that is not
`{name, body}` is 400.

```json
{"kind": "email", "templates": {"title": "{{ .CommonLabels.team }} down", "text": "{{ .Foo"}}
```

```json
{"ok": false, "fallback": "parse",
 "outputs": {"title": "payments down", "text": "● Firing Checkout error rate: …", "html": "<!doctype html>…", "sms": "● Firing …",
             "push": "payments down https://dash.example.test/a/checkout-errors/00000000000000a1/hjamc.hjap9"},
 "errors": [{"template": "text", "code": "parse", "line": 1, "col": 0, "context": "{{ .Foo"}]}
```

The sample is the rule *Checkout error rate* (`checkout-errors`) with `team=payments`,
`severity=critical` and `owner=oncall@example.test`: one firing alert, one NoData and one resolved,
from 2026-01-01T00:00Z, each with a summary, and no RCA card. Answers: 200; 400 for a body that is
not the request schema; 413 over 160 KiB; 422 for an unknown kind or a member outside 1 to 16 384
bytes; 503 when the store is unavailable or the saved policy is unusable. The response is not cached.

## Logs and metrics

The worker logs `alerting_template_fallback` with the job, the kind and the code only, and
`alerting_delivery_load_raced` (organisation, job, contact point) when a second save between the
secrets' snapshot and the render released the claim. The engine logs
`alerting_template_library_unusable` with the organisation and the code once per broken library
it caches. No template, value or output is ever logged.

## Code layout

| Path | What |
|---|---|
| `internal/gotmpl/` | the executor: parse checks, walk, budgets, built-ins, `printf`, value walks, escapers, the embedded zones (`tzdata/`, refreshed by `go generate`) |
| `internal/notify/model/` | the payload and render types shared by the worker and the engine |
| `internal/notify/templates/` | the data model, the defaults, `Engine` (render, session, finishing, validate, preview), the sample, the push (`push.go`), the library (`library.go`: compile, cache, `CheckLibrary`, the draft preview) |
| `internal/notify/pushlink/` | the compact link's codec and budget ([push links](alert-links.md)) |
| `internal/notify/run.go`, `load.go` | the worker's render (selection, session, body, stored fallback) and its load (the secrets' snapshot, the one-statement render read and its version check) |
| `internal/alerting/contacts/library.go` | the library service (writes under the lock, in-use refusal, audit, reads) |
| `internal/gateway/notifytemplates.go` | the five library routes |
| `internal/notify/webhook/body.go` | `SelectAlerts` and the body's size rounds |
| `internal/gateway/templates.go` | the preview route |

## Tests

| Gate | Test |
|---|---|
| `golden:gotmpl-differential` | `TestDifferential`: 121 in-house cases (three with `-- library NAME --` sections, compiled as the library is) (`testdata/differential/*.txtar`) over every node, function, method and default, byte-equal to `text/template` or failing at the same `name:line:col`; `go test -run TestDifferential -update` rewrites them from `text/template` |
| `golden:default-templates-rca` | `TestDefaultsGolden` (`testdata/defaults/*.golden`, with the `-- push --` section), `TestDefaultsBounded` |
| push | `TestComposePushLongest`, `TestComposePushBound`, `TestComposePushOrder`, `TestComposePushNoRCA`, `TestComposePushShape`, `TestPushLinkChoice`, `TestPushRedaction`; `TestTestNotificationPush` and `TestOutcomeOfPushLink` in `internal/notify` |
| `fuzz:gotmpl-sandbox` | `FuzzExecute` (an output must equal `text/template`'s, and a failure must be matched by one, unless it is a budget or `forbidden`): seeds on every run; `go test -fuzz FuzzExecute -fuzztime 5m ./internal/notify/templates/` nightly |
| budgets | `TestBudgets`, `TestCommandBudget`, `TestRegexBudget`, `TestCancelledContext`, `TestArithmeticRange`, `TestKVRemoveBudget`, `TestDefaultsLargeGroup`, `TestWalkDepth`, `TestSharedNestedList`, `TestScalarExpansion`, `TestChargeBoundaries`, `TestRepeatedCollectionMethods`, `TestBuiltinsAllocOnlyViaBudget` |
| sandbox | `TestSandboxFuncs`, `TestTZEmbedded`, `TestToDateZoneIndependent`, the depguard fixture `os_in_gotmpl` |
| render | `TestRenderRedactionLayers`, `TestRenderFailClosed`, `TestRenderFinishOrder`, `TestRenderOverrideFallback`, `TestRenderDeterministic`, `TestValidate`, `TestValidateWithLibrary` |
| library | `TestSetInspect` (`internal/gotmpl`), `TestCheckLibrary`, `TestCheckLibraryReferrers`, `TestRenderWithLibrary`, `TestLibraryRedaction`, `TestLibraryBudgetShared`, `TestResolveLibraryCache`, `TestPreviewLibraryDraft`, `TestPushWithLibraryTitle`; `TestNotificationTemplateRoutes` (`internal/gateway`) |
| `itest:template-library` | `internal/alerting/contacts/library_itest_test.go` (`TestTemplateLibraryCRUD`, `…InUse`, `…ETagRecreate`, `…Tenancy`), `TestContactPointSaveResolvesLibrary`, `TestTemplateLibraryDeleteRace` |
| `itest:template-delivery` | `internal/notify/templates_itest_test.go`, `library_itest_test.go` (`TestDeliveryLibrarySnapshot`, `TestDeliveryRenderSettingsCoherent`, `TestDeliveryWithLibrary`, `TestDeliveryLibraryMissing`) |
| `itest:template-preview` | `TestTemplatePreview`, `TestTemplatePreviewPush` |
| `itest:redaction-all-payloads` | `TestDeliveryTenantRedaction` (its template part) |
| old binary | `TestTemplatesOldBinary` (`make itest-old-binary`) |
| `bench:template-render` | `BenchmarkTemplateRender` (report-only) |
