# Alerting

This page is for people who write alert rules in PulsusIX: what a rule is, how its state moves,
what a notification carries and what is masked in it. The operator's view is
[Operating alerting](../operations/alerting.md); the developer's is the
[alerting server overview](../server/alerting.md).

Alerting is being built in parts. Rules are stored and evaluated, and notifications go to the
default contact point. Rules are written in the app's rule editor
([Writing a rule in the app](#writing-a-rule-in-the-app)) or through the
[alert rules API](../server/alert-rules-api.md). [What is available now](#available-now-and-coming)
lists what works and which issue brings the rest.

Design: [07 Alerting](../../designs/product/07-alerting.md) §2 to §4 and §7;
[T16](../../designs/technical/T16-alert-evaluator.md).

## Concepts

| Term | Meaning |
|---|---|
| Rule | One versioned document: its own queries, a condition, its timing, a severity, labels and annotations, and optional links to board panels. Every save makes a new version |
| Query | Up to four refs, `A` to `D`. Each is PromQL, LogQL or an expression over the other refs (`A / B`). A rule uses one data language |
| Condition | What makes the rule true, tested on the query that `condition.ref` names (below) |
| Alert instance | One rule × one series label set, with its own state. A rule over `sum by (job) (…)` has one instance per `job` |
| Contact point | A named set of integrations (Slack, email, a webhook and others) that all receive a notification, with delivery settings |
| Notification | One message to one integration about a group of alerts |

### Rule kinds and conditions

Three kinds are evaluated today:

| Kind | Condition | True when |
|---|---|---|
| `threshold` | `threshold`, `op` `above` or `below`, `value` | the value is above (or below) `value` |
| `threshold` | `range`, `op` `inside` or `outside`, `low` < `high` | `low ≤ v ≤ high` (inside), or outside that range |
| `threshold` | `change`, `op` `increase` or `decrease`, `by` > 0, `byMode` `absolute` or `percent`, `over` | the value moved by more than `by` since `over` ago. Percent mode divides by the old value; an old value of 0, or none, doesn't meet the condition |
| `absence` | `noData`, `over` | the query returned no series for at least `over` |
| `sloBurn` | `sloBurn`, `objective`, 1 to 4 `windows` (`long`, `short`, `factor`) | both windows of some pair burn the error budget faster than its factor ([SLO burn conditions](#slo-burn-conditions)) |

A NaN value never makes a condition true, and never says that an alert which fired is fine: then it counts as [missing data](#missing-data). The other kinds of the design (entity-relative
templates, anomaly, journey, composite) are refused when a rule is saved
(`rule.kind.unsupported`); anomaly conditions are [#525](https://github.com/digitalis-io/pulsus-dash/issues/525).

Each tick runs the condition's query as an **instant query** at the tick's time, planned exactly as
a board panel plans the same text ([what a tick sends](../server/alert-query-source.md#what-a-tick-sends)).
`$__range` and its variants are refused, because a rule's instant query has no window. An SLO burn
rule reads its ratio as a range query on its tick grid instead ([below](#slo-burn-conditions)). A rule made from
a panel keeps the panel's step, so `$__rate_interval` means the same thing on both.

### SLO burn conditions

An SLO burn rule pages when an error budget is being spent too fast, the multi-window burn rate
alert of SRE practice. Its query (`condition.ref`) answers an **error ratio** per series, bad ÷
total, from 0 to 1: for example `C = A / B` with `A` the failed requests' rate and `B` all
requests' rate. The condition adds:

| Field | Meaning |
|---|---|
| `objective` | the SLO in per cent, above 0 and at most 99.9999. The error budget is 100 − objective: 99.9 leaves 0.1 % |
| `windows` | 1 to 4 pairs of a `long` and a `short` window (durations such as `1h`, `5m`, `3d`) and a `factor` from 0.001 to 1000 |

A window's **burn** is its mean error ratio divided by the budget: 1 spends the budget exactly
over the SLO period, 14.4 spends 2 % of a 30-day budget in an hour. A pair holds when both its
windows burn faster than its factor, the long one so a short blip does not page, the short one so
the alert resolves soon after the problem stops. The rule holds when any pair does.

Each tick the rule computes its **burn score**: the best pair's smaller burn ÷ its factor, above 1
exactly while a pair holds. History and notifications carry the score as the alert's value
(`$value`); there is no threshold.

| Preset | Pairs | Use |
|---|---|---|
| Page | 14.4× over 1h and 5m; 6× over 6h and 30m | wake someone: 2 % or 5 % of a 30-day budget gone in the long window |
| Ticket | 3× over 1d and 2h; 1× over 3d and 6h | a slow leak to fix in working hours |

Rules of the windows:

- Each window is a whole number of the rule's `interval`, and a long window holds at most
  10 000 intervals (`7d` at `1m` is too long; use `2m`). The short window is shorter than the long.
- The ratio is the unweighted mean of the per-tick ratios in the window, each clamped to 0–1;
  a tick with no point, NaN or ±Inf is no data and left out. A tick with no point at the tick's
  own time is no data for the instance ([missing data](#missing-data)).
- A factor that even a ratio of 1 cannot pass on the budget (`factor × budget ≥ 1`) is refused
  when the rule is saved (`rule.condition.windows.factor.unreachable`).
- Late samples: the evaluator re-reads the last 5 minutes every tick, and the whole longest window
  every 15 minutes. A sample written more than 5 minutes late counts from the next full re-read.

The evaluator holds each burn rule's ratio series in memory, so very high-cardinality ratios are
refused rather than slowed: a rule may hold at most `alerting.evaluator.burn_max_series` series
(1 000 by default) and fewer for long windows (1 000 000 samples ÷ the long window). Past it the
tick is an error with kind `burn_too_large`; aggregate the ratio, for example
`sum by (service) (…)`. The operator's limits are in
[Operating alerting](../operations/alerting.md#slo-burn-buffers).

Design: [07](../../designs/product/07-alerting.md) ALR-100, Table 4.3;
[T16](../../designs/technical/T16-alert-evaluator.md) §4.1 and T16-041.

### Timing

| Setting | Rule | Meaning |
|---|---|---|
| `interval` | `30s` or more (`1m`, `5m`, `1h`; a number and `s`, `m` or `h`) | how often the rule runs. Ticks sit on a fixed grid per rule, spread over the interval so rules do not all run at once |
| `for` | `0` or a duration | how long the condition must hold before the alert fires (the pending period) |
| `keepFiringFor` | optional, `0` or a duration | how long a firing alert keeps firing after the condition turns false |

`for` and `keepFiringFor` follow the reference rule semantics of the PromQL ecosystem: a rule with
`for: 5m` over a series that crosses for 4 minutes goes Pending and back to Normal without firing.

## States

Every instance is in exactly one state:

| State | Enters when | Leaves when |
|---|---|---|
| Normal | the rule is new; Resolved has been held for 15 minutes | the condition is true: Pending (or Firing at once when `for` is 0) |
| Pending | the condition is true | it held for `for`: Firing; it turned false: Normal |
| Firing | the condition held for `for` | it has been false for `keepFiringFor`: Resolved. A true tick restarts the keep-firing clock |
| Resolved | Firing ended | 15 minutes pass: Normal; the condition is true again: Pending |
| NoData | the rule [tells of missing data](#missing-data), and its data has been gone for long enough | data returns |
| Error | the query failed on two consecutive ticks and the rule's `error` policy is `alert` | a query succeeds: an alert that was firing is Firing again if the condition is still met, without a new `for` |
| Paused | the rule is paused: no query runs | the rule is resumed |

### Pausing a rule

Pause a rule to stop it for a while without deleting it (for planned work on what it watches, or
while you fix a noisy rule), then resume it. In the rule editor, the **⋯** menu has **Pause rule**
and **Resume rule**, and a new rule can be created paused with **Save paused**
([writing a rule in the app](#the-editor)). Through the API, both are `POST` routes with the rule's
current ETag in `If-Match`, like a save
([alert rules API](../server/alert-rules-api.md#routes)); a create with `?paused=true` makes the rule
paused in the same write:

```http
POST /api/dash/v1/alerting/rules/k3v9q2x7m1p0ab/pause
If-Match: "2"
```

The answer is `{rule, changed}` with the new ETag (`"3"`); the rule reads `"paused": true`. Pausing
or resuming writes no new version of the rule, but it moves the ETag, so read the rule again (or use
the ETag from the answer) before your next save. Pausing a paused rule changes nothing
(`changed: false`). Each pause and resume is in the audit log (`alert_rule.pause`,
`alert_rule.resume`).

While a rule is paused:

- its query does not run; at the next tick every alert of the rule goes to **Paused**;
- nothing is sent for it: no repeat, no resolved notification for an alert that was firing
  when you paused it, and a notification already queued or being retried waits (it is sent after
  the resume, unless a newer message of the group arrived meanwhile or its delivery lifetime ends first).

When you resume it, the next tick runs the query again, and every alert goes on from where it was:

- one that was firing and still meets the condition is Firing, without waiting for `for` again. It is the same alert to your receivers, and is **not** sent again;
- one that stopped firing is sent as resolved;
- while the query fails, or finds [no data](#missing-data), nobody knows, and the alert stays as it was before the pause;
- one that was Pending starts anew, and a new or changed alert is sent as usual ([when a notification is sent](#when-a-notification-is-sent)).

### Missing data

A rule tells you when its condition is met. Its data stopping is another matter, and the rule tells of that only if you ask for it:
**Also tell me when the data stops** in the editor, `noData: alert` in the YAML and the API. A rule that says nothing of it
(or `noData: ignore`) doesn't.

**When it is off**, which is how a rule starts, missing data makes no alert, no message, no incident and no line in the history.
The rule is never shown as healthy meanwhile: when no alert of it fires or failed, the list of rules, its page and the boards it is linked to say **No data** for as long as the
last check found none. What its alerts do:

| The alert is | While the data is missing |
|---|---|
| Normal or Resolved | nothing; Resolved becomes Normal after its 15 minutes |
| Pending | its time goes on, so a gap doesn't hold it up: it fires when a check finds the condition met and `for` has passed since the first. Once the data has been gone for `for` itself, and for three checks at least, it goes back to Normal |
| Firing | it goes on firing. If the data is back within the hour, the alert goes on as if nothing had been, or is resolved by what the data says. After **an hour** (longer if `for` is, and three checks at least) it ends here as **Data stopped** |
| Error, after it was firing | the same: it stays in Error for the hour |

While a firing alert has no data, the list of rules, the rule's page and the boards say **data stopped** and since when, from the third check on, also when that
goes for some of the rule's alerts only.

**An alert that fired is over only when a check found it fine.** So nothing tells you that one which ended as **Data stopped** is resolved, and nothing closes
what it opened.

**A value that says nothing counts as missing data for such an alert:** NaN, as of errors ÷ requests when the service died and gets no requests (0 ÷ 0), and a **Change** whose value of `over`
ago isn't known, as after an outage. An alert that didn't fire is only not met by it. A change by percent from 0 has no percentage, so no alert begins with it; one that fired goes on.

**A count of log lines is the exception:** a query such as `count_over_time({app="shop"} |= "error" [5m])` finds nothing when there are no lines, and that is 0, as its chart shows. So an alert that
fired on it is over when the lines stop, and its incident is closed; one on *too few* lines fires on. A log shipper that died looks just the same: switch on **Also tell me when the data stops**, and
no lines are missing data again, or add a [No data condition](#rule-kinds-and-conditions). This goes for `count_over_time`, `rate`, `bytes_over_time` and `bytes_rate` of lines, with `sum`, `max` and the like around them,
multiplied or divided by a number; not for `unwrap`, `topk` and `bottomk`, a ratio of two counts, or other arithmetic such as `100 - …`. A query that fails is never 0.
The list of rules and the rule's page then say **No lines** in place of **No data**, unless the switch is on; boards still say **No data**.

Know this of counts of log lines:

- A rule on *too few* lines never fires if the lines stop at once, from many to none: an alert begins only with a count that is there. Switch on **Also tell me when the data stops**, or add a
  No data condition.
- A rule on too few lines with an alert for each pod or host fires on when the pod of an alert that fires is taken away: its count stays 0. Where you can, count the lines of all pods together.
- Lines that arrive late can end an alert: the check finds none yet, and that is 0. **Keep firing for** helps: the alert ends only once the condition hasn't been met for that long.

A query that answers only while something is wrong, such as `rate(errors[5m]) > 5` or `absent(up)`, finds nothing when all is fine, and that looks like missing data: its alert ends as
**Data stopped**, and what it opened stays open. Write the query without the comparison and put the limit in the condition; for `absent`, take a [No data condition](#rule-kinds-and-conditions).

What happens:

| What happened | In chat and email | The incident in PagerDuty or incident.io, the Jira ticket | In the history |
|---|---|---|---|
| The data stopped; the hour isn't over | nothing | stays open | firing |
| The hour is over | nothing | stays open, and the rule says so (below) | **Data stopped**, under **Interrupted** |
| The data is back, and the condition is met | firing, as a new alert | the same one goes on. If a person closed it meanwhile, it is a new one | a new event |
| The data is back, and all is fine | resolved | closed | nothing more |
| It doesn't come back within 7 days | nothing | stays open, for a person to close: the alert is forgotten here. While others of its group fire, it is remembered for longer | nothing more |
| You pause or edit the rule, acknowledge or silence | nothing | stays open | as they are |
| You delete the rule, or switch its notifications off | resolved, when the rule is deleted | closed, as for an alert that fires | the deletion |
| Its group goes to another contact point, and no other alert of the group fires | nothing | stays open, and is closed when the data is back and fine. Should the alert fire again, the new contact point is told, and this one is closed | as they are |
| Its group goes to another contact point while another alert of it fires | nothing of this alert | stays open at the old one for a person to close, also when the data is back and fine: the new contact point has the other alerts | as they are |

After the hour the list of rules and the rule's page say what is open, for as long as it is known here: *Data stopped at 13:20. The incident at PagerDuty stays open until it is
fine again or somebody closes it.* If somebody closed it there, it still says so, since nobody tells us. The time is left out when the rule was paused or its query failed since.

An alert that fires with a query that fails, and then finds nothing, is no different: it is told as Error, and as nothing else until somebody knows more.

**When it is on**, an alert whose data is gone becomes **NoData** after the rule's own waiting time, `for`, and after three checks in a row at
least, and you are told like of any alert. One or two missed checks never do that. A single query that fails between them neither counts nor starts the count again; two in
a row do. NoData ends when the data is back. A series that is gone for good, such as that of a server you took away, keeps its NoData until you switch this off or take
the series out of the query.

When you switch it off, alerts that are open in NoData end at the next check without a message. What they opened outside is closed, unless the alert was firing before:
then it stays open as above.

A [No data condition](#rule-kinds-and-conditions) is the other way to hear of missing data: the whole rule is then about that, with a time of its own. This
setting doesn't apply to it.

### A window that is too short

A rate needs two samples, so `rate(…[1m])` of data that is recorded every 30 seconds often finds only one, and then the rule has no data at that check. By a query
with such a window the editor says so, and **Use 5m** makes the window hold at least four samples. Nothing is changed unless
you press it; with several such windows in a query the button is **Use longer windows**, and changes them all. A rule made on a panel gets the longer window alone: the chart keeps its own query, and the link then says that
the two [differ](#link-states).

How often the data is recorded is counted from its last ten minutes. Of series that began or went on the way nothing is said. Only windows written as a time, under ten minutes, in PromQL functions such as
`rate` and `increase` are looked at; for the built-in intervals there is the [data interval](#data-interval).

### When the query fails

`error` says what a query that fails does (**When the query fails** in the editor, folded away):

| Policy | In the editor | What happens |
|---|---|---|
| `alert` (the default) | Tell me after two failed checks | the first failure is skipped; the second in a row goes Error |
| `ignore` | Wait until it works again | the check is skipped: no state change, and the `for` and keep-firing clocks freeze |
| `keepLast` | Keep the state, marked as stale | the state is kept as it is and marked **stale** |
| `ok` | Take the condition as not met | treated as "condition false" |

Error is never shown as healthy unless the policy is `ok`. For an `absence` rule a failed query restarts its `over` clock, because absence must be observed without a gap. That never ends an alert that fires: it does so when the series is there again.

**Which alert gets the state.** When a query fails or returns no series, every instance the
rule already has gets that result. When only some of its series are missing, those are without data. A rule with no instance yet gets one rule-level instance (the
**placeholder**, carrying only the rule's labels) so that the error or the absence is visible. When
series come back, the placeholder returns to Normal and is removed after 15 minutes idle.

### Flags

Flags sit beside the state, so an alert can be Firing and flapping at once:

| Flag | Set when |
|---|---|
| flapping | 6 or more state changes fall in the last 60 minutes. It clears when the count drops below 6 |
| stale | the last tick kept the state since the query failed and `error` is `keepLast` |
| acked | someone acknowledged the alert in its current episode ([acknowledging](#acknowledging-an-alert)) |
| silenced, maintenance | never yet: a [silence](#silences) doesn't show here so far. Planned work is a silence too, so `maintenance` goes away |

**Damping.** With `damping: true`, a flapping instance still records every state change in its
history, but holds its notifications: the next notification goes out only when two consecutive
evaluations agree, and it goes from the last state it notified to the current one. A flip and back
sends nothing.

### Severity and health

| Severity | Health when firing |
|---|---|
| `SEV1` | Failing |
| `SEV2`, `SEV3` | Degraded |
| `SEV4` | Watch |

NoData and Error, and any state while the data is missing, read as Unknown health (a failing query under `error: ok` doesn't). Every other state is healthy.

### `notify`

`notify` (default `true`) says whether the rule's alerts notify at all. A rule with
`notify: false` is evaluated and keeps its states and history, but sends nothing. Switching it off
ends the rule's current notifications without a resolve; switching it back on while alerts fire
sends a fresh `first` notification ([when a notification is sent](#when-a-notification-is-sent)).

## Labels and annotations

**Labels** (at most 32; names like PromQL label names, values up to 1 024 bytes) are added to every
instance of the rule. An instance's labels are its series labels plus the rule's; where both have
the same name, the rule's value wins. Routing and grouping will match on them
([#575](https://github.com/digitalis-io/pulsus-dash/issues/575)).

An instance is identified by its **series** labels only. Changing the rule's labels in a new
version keeps every instance and its state; the new labels apply from the next tick.

**Annotations** (at most 16; values up to 16 KiB) are descriptive text such as a summary or a
runbook link. They do not change evaluation: a new version that changes only the title,
annotations or links keeps every instance as it is. Templating annotations with label values is
[#573](https://github.com/digitalis-io/pulsus-dash/issues/573).

A value in a message is the number that the rule compared. The words that a panel shows for it ([value mappings](boards.md#value-mappings)) are the
panel's own: where a tile says DOWN, the message says 0.

## Chart-bound and standalone rules

There is one kind of rule. A rule made on a board panel stores a **link** to that panel; a rule
written from a query has none. Both keep their own copy of the queries, so editing or deleting the
panel never changes, pauses or deletes the rule, and evaluation never reads the board.

| | Chart-bound | Standalone |
|---|---|---|
| Links | 1 to 8 (`board`, `panel`, `refs`, `origin`, the board version and query hash it came from) | none |
| Queries | copied from the panel, with the panel's step, so the rule plans the panel's text byte for byte | written by hand; the step is the rule's interval |
| Board variables | stored as the board sends them: bound values, or All with its regex; an All of listed values as every value of the label where that is possible, else as the values of then; a [text](boards.md#text-variables) as it was typed then | — |
| Fan-out | one variable can be fanned out over its values: one query covers every value, and each value's series is its own instance | — |

A fanned-out variable must be the whole value of a positive matcher, `{service="$service"}` or
`{service=~"$service"}`. Any other use is refused when the rule is saved
(`rule.fanout.partialUse`).

### Link states

Each link says whether it still matches its chart. The server checks it when the rule is saved and
whenever the board is saved or deleted:

| State | Means | What to do |
|---|---|---|
| **In sync** | The chart shows the rule's query | Nothing |
| **≠ Drifted** · panel | The chart's query was edited after the rule was made | Re-sync the rule from the chart, or keep the rule's own query |
| **≠ Drifted** · rule | The rule's query was edited, or it was pinned to a chart with another query | Re-sync from the chart, or detach |
| **≠ Drifted** · both | Both changed | As above |
| **Unlinked** · board deleted, panel removed, query removed or board missing | The board, the chart or one of the queries the link covers is gone, or the board is in **Personal**: alerts reach other people, so they link to shared boards only | Restore the chart, move the board to **Shared**, or detach the link |
| **Unverified** | Not checked yet (during an upgrade, or the board was saved by a newer version) | Nothing: it is checked again within minutes |

On a board in **Personal** the panel menu's **Add alert…** asks first: **Create without a link** makes a rule with the
panel's queries that no panel shows, **Move the board to Shared…** moves the board and then links the rule. **Pin to a
board…** lists personal boards apart, and they can't be chosen.

Only the query text and its language count: a legend, the visualisation or thresholds never make a
link drift. A drifted or unlinked rule keeps evaluating its own queries, keeps its alerts and its
state, and is never paused, deleted or changed by a board edit; an unlinked rule is simply not shown
on any board. Restoring the chart, or an earlier version of the board, puts the link back in sync.
Duplicating a board or a chart does not copy its links.

**Re-sync** copies the chart's current queries into the rule as its next version: each query the
link covers takes the chart's text and language, keeping its rate and step; a query that is new to
the rule brings the chart's data interval, one whose text changes takes the chart's if that is longer than its own, and an expression's own is raised if one of its queries now has a longer one (**Compare** says "Data interval becomes 5m"); the rule's variables,
filters and fan-out are kept, and evaluation starts using the new query at its next tick. It is
refused when:

- the link is unlinked (the chart is not on the board);
- the chart uses a board variable the rule does not bind (save the rule with that variable bound
  first) (`rule.resync.var.unbound`);
- the data interval of a query on the chart is a variable the rule has no value for, and the rule's query has no interval of its own
  (give that query a fixed one on the chart, such as `1m`) (`rule.resync.interval.unbound`). With one of its own the rule keeps it, and **Compare** says that it can miss data that arrives less often;
- the rule watches [All](boards.md#what-all-means) of a variable, the board's All has changed since or the variable is gone, and a query that is new or changed, or that a changed expression starts to use, has it otherwise than as
  `label=~"$pod"`, where the rule would watch the wrong series (`rule.resync.var.every`).
  Make the alert again from the chart: it then watches what the chart shows;
- the chart's queries would make the rule invalid, for example PromQL and LogQL in one rule
  (`rule.queries.lang.mixed`);
- your data scope does not cover the new query;
- someone saved the rule since you read it (reload and try again).

**Compare** says each of these before, but the last two. It also says, without refusing, when the chart can now show series that the rule doesn't
watch, since the board's All has become wider, and when a query of the rule that stays uses a variable that has changed on the board or is gone.

A rule already in sync is left unchanged. How to compare and re-sync is
[below](#drift-compare-and-re-sync); the server routes are in the
[rule link lifecycle](../server/rule-link-lifecycle.md).

### Drift, Compare and Re-sync

**Where you see it.** A drifted link shows **≠** on the panel's badge and its message in the
panel's alert list, its **Alerts (n)** menu and the Inspector ("≠ Panel query changed since this
alert was created", "≠ This chart shows a different query", or both), in the rule window's chip
when you edit the rule on the panel, and in the rule page's **Boards** card. An unlinked link is not
on any board: it shows in the rule window's chip, the rule page and the rules list
("Unlinked · panel removed").

**Compare.** Press **Compare** beside a drifted link. The window shows each query of the link side
by side: the rule's (with its version and the board version it came from) and the panel's (with
the board's current version). What changed is marked: struck through on the rule's side,
underlined on the panel's. A query on one side only says "Not in rule" or "Not on panel"; an
unchanged query is shown once.

**Re-sync…** (from the list, the chip, the rule page, or Compare) adds what will happen: "Copies
the panel's queries into rule version n; the link moves to board v m", and, when the rule's own
query was edited, "Replaces the rule's own query edits." Below, **Before** and **After** preview
the rule's condition query as it runs now and as it will run, over the page's time range, with the
threshold lines. **Re-sync to vn** saves the new version; the board's ≠ goes and the link reads
**In sync**.

- If the board or the rule was saved by someone else while you looked, the window says "The panel
  or the rule changed. Check again." and shows the new comparison and previews; confirm again to
  re-sync what you now see. A board save that left the panel's queries alone is followed
  automatically.
- If someone re-synced it first, the window says "Already re-synced: version n" and shows that
  version.
- Confirm is unavailable while you have unsaved changes to the rule ("Save or discard your
  changes first"), and when the new queries would make the rule invalid (the reason is shown, for
  example "Use one query language for every query").
- It is refused, and says why, when you cannot read the board ("You need read access to this
  board"), cannot edit the rule ("You need edit access to this rule"), your data scope does not
  cover the query, the rule is managed from its source, or the chart uses a variable the rule does
  not bind. A failure with no answer says "Couldn't re-sync." with **Try again**.

Under each preview, the rule's backtest over the last 7 days on its own schedule says what it would
have done before and after: **Would have fired**, **Matched incidents**, **Pages / month** and
**Median lead** ([the backtest on the chart](#the-backtest-on-the-chart)).

**Esc** or **Cancel** closes the window without changing anything. The panel badges, alert lines
and alert lanes are described in [alerts on panels](#alerts-on-panels), as is making and editing a
rule on the chart. A rule written in the
[rule editor](#writing-a-rule-in-the-app) is pinned to a chart, or detached from one, by saving it
with its links changed.

## Writing a rule in the app

**Alerts › Rules** in the sidebar lists the organisation's rules, newest first: the title, its
**state**, when it was **last evaluated**, the condition kind, the severity (its glyph and name),
the **owner team**, whether the rule is **Standalone** or linked to how many boards, its version
and when it was saved. `/` focuses the search. **New rule** opens the editor. How to narrow the
list is in [finding rules](#finding-rules).

A rule's state is **paused** when it is paused, otherwise the worst state of its alerts, in the
order **firing**, **error**, **no data**, **pending**, **resolved**, otherwise **normal**. It is also **no data**, instead of
pending, resolved or normal, when the last evaluation found none, whether or not the rule [tells of that](#missing-data); a firing rule then
says **No data now** below it. A rule that counts log lines is **no lines** instead. A rule that looks for missing data is not marked. Below a rule stands what its alerts have [open outside](#missing-data) since their data stopped. The state is
shown as a glyph and its name, with the number of alerts in that state (`■ firing · 3`): never by
colour alone. **Last evaluated** is the age of the rule's last evaluation (the exact time in its
tooltip), or **Never**. During an upgrade a server of the previous version shows the state as
**—**. Rule titles in the list are masked by the organisation's redaction policy, like the
history.

From Query › PromQL or LogQL, **Create alert** (beside Run) opens a new rule with the query you ran as query A,
with the rate chip's choice (rate off is kept) and the page's label filters. **Create alert** in the
Inspector of such a chart does the same and also carries the point you inspected: the
threshold (just above the largest value that series shows), its `entity_id` as an **Entity** chip
and **Only this series**, unchecked, which adds the series' labels to the filters. The window is
the one you were looking at. Nothing of the query goes into the address: it is handed over once,
and a reload or a shared link starts from an empty rule.

### Finding rules

The first row of **Alerts › Rules** holds the search and the link facets; the second holds the
filters. Every filter is in the page address, so a filtered list can be bookmarked or shared, and
Back undoes the last change.

- **Search** matches a title, a query text (`http_requests_total`), a label name or a label value,
  without regard to case.
- **All**, **Linked** and **Standalone** keep the rules with at least one link to a chart, or
  none; **Unlinked** and **Drifted** keep the rules with a link in that
  [state](#link-states). Each shows how many rules it would list with the other filters as they
  are.
- **Board** keeps the rules linked to one board. Type part of its title or uid; boards with the same
  title show their folder and uid beneath (`Checkout`, `Root · co-60`). **Team** keeps the rules of
  one owner team, and **Folder** those in one folder. The lists show only boards, teams and
  folders of rules you can read, and only boards you can open. A rule's folder is its own: moving
  a board, or deleting a folder of boards, leaves the rules where they are. Only moving a folder to **Personal** takes the
  rules in it to the top level of **Shared** ([boards in Personal](boards.md#shared-and-personal)). When a list is long, **Show more**
  at its end (or scrolling to it) loads the rest. Escape in an empty box removes that filter.
- **Kind** keeps **Threshold** or **Absence** rules; **Severity** keeps one of SEV1 to SEV4;
  **State** keeps the rules in one state ([states](#states)).
- **Clear filters** removes the board, team, folder, kind and severity filters at once.
- In a narrow window the list leaves out what matters least, such as the kind and the version. The rule's own page has it, and says behind its version and state when the rule was changed and last evaluated.

The **Links** column reads **≠ Drifted** when one of the rule's links drifted, else
**Unlinked · ‹reason›** when one is unlinked (the first by board and chart), else **Standalone**,
**1 board** or **‹n› boards**: how many different boards the rule's links point at
([link states](#link-states)). **Unlinked** and **Drifted** beside the link facets keep the rules
with at least one link in that state, with their counts. A filter that matches nothing, or names a
board, team or folder you cannot see, shows **No rule matches**.

**Export**, at the right over the list, downloads every rule the search, facets and filters keep as
one file, `alert-rules.yaml` ([rules as code](#rules-as-code)). It takes up to 500 rules and
16 MiB; past either it says so ("812 rules match; export takes up to 500. Narrow the filters.") and
nothing is downloaded. **Import**, after it, reads such a file back ([importing rules](#importing-rules)).

### The editor

| Card | What it holds |
|---|---|
| Queries | The tenant the rule queries (the default is the organisation's first; a rule without one stays portable), the data language (PromQL or LogQL) and refs A to D: queries in the same editors as under Query, and expressions over them such as `A / B`. A query runs on Run, Mod+Enter, Shift+Enter or when you leave it; an expression on Enter or when you leave it. **Rate off** sends a bare counter as written. A query with a **Data interval** shows it with **Remove**: how often its data arrives, so its rates span at least four of it ([data interval](#data-interval)) |
| Condition | **Threshold**, **Range**, **Change**, **No data** or **SLO burn** (Anomaly is shown, disabled, with why). When ‹query› ‹comparison› ‹value› (the query is A until you choose another; removing it falls back to the first query), then **For**, **Keep firing for** and **Interval** (at least 30 s). **Also tell me when the data stops**, off by default, with after how long ([missing data](#missing-data); not for a No data condition), **Hold while flapping** and, folded away, **When the query fails**. The strip across the top is the severity's colour |
| Details | Title, owner team (remembered in this browser) and severity SEV1 to SEV4 |
| Labels & annotations | Labels route and group notifications; the Summary, Description and Runbook URL annotations, and any of your own. Empty rows are not saved |
| Notifications | **Send notifications**, and where they go: the default contact point by name, or that there is none ("these alerts will not notify"), that it could not be determined or that contact points could not be read |
| Boards | The charts the rule is pinned to, each with its [link state](#link-states) (**In sync**, **≠ This chart shows a different query**…), or **= Same query** / **≠ Different query** / **Not yet checked** while the server has not checked it; **Pin to a board…**, **Detach** and **Detach all** |
| Rule as YAML | The saved rule as its document in an export ([rules as code](#rules-as-code)), with **Copy**. It shows the saved version, not your unsaved changes; a new rule shows "Save the rule to see it as YAML" |
| Backtest | What the rule would have done over the last 7 days (1 or 30 beside it), with its alert line, lanes and four figures ([the backtest in the editor](#the-backtest-in-the-editor)). For a condition it cannot simulate yet, the **Preview** below it: the condition's query, planned exactly as the evaluator plans a tick (rate, variables, filters and step), run over the page's window on the rule's own step ("Step 1m (the rule's)"); 1h, 6h, 24h and 7d set that window; **Partial data** or **Warnings** beside the title says that PulsusDB cut the answer or warned about it (press it for its messages) |

**SLO burn** reads an error-ratio query with no comparison: **Objective** in per cent, then the
window pairs under a **Preset**: Page, Ticket, or Custom when you edit a row. Each row is a
**Long window**, a **Short window** and a **Factor**, with a remove button; **Add window** adds a
row while there are fewer than four. Switching to SLO burn starts at 99.9 % with the Page pairs;
switching to another type keeps the pairs in the editor until you save. The rule's chip reads
`⚠ SEV1 burn 14.4× 1h/5m, 6× 6h/30m · 2m`. The backtest of a burn rule also reads the history
before its window that its longest window needs
([SLO burn in the backtest](#slo-burn-in-the-backtest)).

### The backtest in the editor

Once every query has run (and the rule has an owner team, which it reads as), the **Backtest** card
shows the rule's condition query over the last 7 days, ending when you opened the editor, and what
the rule would have done: the same chart, alert line, lanes and figures as
[the backtest on the chart](#the-backtest-on-the-chart), drawn as a line.

- **The window.** 7 d by default; 1 d and 30 d beside it. 30 d takes longer and is the least exact,
  so you choose it. A window of more than 50 000 steps at the rule's interval cannot be chosen (30 d
  at 30 s).
- **How exact it is.** The rule itself reads raw samples; a backtest reads a longer history, which
  the data source may answer from averages. That can hide a short peak, and it can also add a
  firing. 1 d and 7 d are read in short pieces, and one recent hour is checked against raw data: if
  it differs, the chart says "Simulated on averaged data: the rule itself can fire more or less often
  than shown." No note is no proof: that hour can be quiet, or its check can fail. 30 d is the least
  exact, and always says "Over 30 days this may use averaged data…".
- **The alert line.** A threshold (or a range's two bounds) has its line and handle. Drag the notch,
  or focus it (Tab) and press ↑ or ↓ (1 % of the axis's range, Shift 10 %): the value goes into the
  Condition's field, so **Save rule** saves it. Change and No data have no line; their lane still
  shows when they would have fired.
- **No new read while you edit the rule.** The threshold, For, Keep firing for, severity and
  notifications are simulated in the browser. Running a query, or changing the interval, the
  filters, the tenant or the window, reads again.
- **The lanes.** **Would fire** for every rule; **Fired**, for a rule pinned to a chart, from its
  first board's history.
- **When it does not run.** "Run the queries to see the backtest" until every query has run;
  "Choose an owner team to run the backtest"; for anomaly and composite rules "No
  backtest for this condition yet", with the preview below it; and the drawer's states ([when it cannot run](#the-backtest-on-the-chart)).
- **A managed rule** ([rules as code](#rules-as-code)) shows its line and chip with no handle.

**Save rule** (Mod+S) saves the rule as version 1, then each change as the next version; a save
that changes nothing says so. Problems are listed at the top, focused: each one that belongs to a
field is a button that takes you there, and the field shows the message. Numbers are checked before
anything is sent (a blank threshold is a problem, `0` a value), then the rule as the server checks
it; the server's own answers (an unknown tenant, a link to a query the rule lacks) are listed the
same way. Leaving with unsaved changes asks **Discard unsaved changes?** first.

**Save paused** (beside Save rule, for a new rule) creates the rule paused in one step: it runs no
query and sends nothing until you resume it ([pausing a rule](#pausing-a-rule)). The page says
"Saved version 1 · paused" and the header shows **Paused**. A saved rule's **⋯** menu has **Pause
rule** or **Resume rule**: either keeps your unsaved changes as they are (pausing is not a new
version of the rule) and says "Rule paused" or "Rule resumed". If someone saved the rule since you
opened it, **This rule changed** opens first. A managed rule cannot be paused or resumed here.

### Preview a notification

**Preview notification**, in the editor's Notifications card, opens a drawer on the right that shows
what a firing of this rule would send. It shows one card for each contact point and integration,
rendered by the same code that sends notifications. It uses your organisation's templates and
redaction policy as they are now. The preview sends nothing and changes nothing.

- **Firing: Backtest** offers the firings of the backtest above, newest first (at most 50). Each
  one shows its start and its series' labels; "still firing" means it had not ended in the window.
  Unsaved edits of the rule apply: its query draft, title, owner team, severity, labels,
  annotations and notify.
- **Firing: Past** (saved rules only) offers the rule's notifications of the last 7 days. "Uses
  this notification's alerts as they were sent, rendered with the current templates. Unsaved rule
  edits apply to backtested firings." A past notification is shown for the contact point it was
  sent to, and the integration that sent it says **Matches what was sent** or **Differs from what
  was sent**. A notification whose job is no longer kept says "No longer kept".
- **Send to** is **Routed (vN)** (where the routed notification policy sends it) or one contact
  point. It is not offered for a past notification.

Each card shows the integration's kind, its uid, its status, and a fallback when an override failed
and its default was used. **Preview** draws it as it would arrive: Slack's message, the email's
Subject, From, To and HTML (drawn safely: no script, image or style sheet runs), the webhook's or the
Teams card's JSON, or the push text with its length out of 178. **Raw** shows the exact bytes.

A template that failed is listed as, for example, "text · exec · 1:12 · template execution failed"
(the template, the error code, the line and column, and the message). Other notes on a card:

- "Re-render unavailable for this split digest" is a digest whose members cannot be told apart
  again, or the short form of a refused digest that did not name each alert.
- Alerts of rules you cannot read are withheld (counted, not shown).
- A body over 4 MiB says "Too large to show".
- A card past the preview's size limit has **Load**, which renders it on its own ("Rendered
  separately at ‹time›").

The drawer updates 400 ms after you stop editing ("Updating…" while it does). Escape or × closes it.

### Pin and detach

A saved rule with no unsaved changes can be pinned to a chart: **Pin to a board…**, choose the
board, then **New chart on this board** or one of its charts. Each chart says whether it shows the
same query; a chart in another language or without the condition's query is shown but cannot be
chosen. Pinning saves the rule as the next version with only its links changed; **Detach** removes
one link the same way, **Detach all** every link in one save, and a rule with no link is
standalone again. While a pin, detach or create is saving, the rule cannot be edited. A rule can
be pinned to at most 8 charts. With unsaved changes, Pin and Detach say **Save your changes first**.

The Boards card shows the link's state from the pin's own answer: a chart that shows another query
than the rule's reads **≠ This chart shows a different query** at once (Compare and Re-sync are
beside it, [drift](#drift-compare-and-re-sync)), and a new chart **In sync**. The chart's panel
then shows the rule's badge and lists it under **Alerts (‹n›)** in its menu
([alerts on panels](#alerts-on-panels)); after Detach all it shows neither.

**New chart on this board** adds a line chart titled as the rule, showing the queries its
condition reads, below the last chart of the board's first section ("Pinned to ‹board› as a new
chart"). That saves the board as its next version, so someone editing the board at the same time is
asked to reload. It needs permission to edit the board, and it cannot be chosen when the condition
reads a single query other than A ("Needs the condition on query A or on an expression": pin it to
an existing chart instead).

A pin is refused, and the card says why, when the board no longer exists, the chart is no longer
on it or shows no PromQL or LogQL query, the chart queries another language, the chart lacks a
query the condition reads, the rule already has 8 links, the board holds 200 charts, or you cannot
change the board. If a pin gets no answer (the network dropped), it is not sent again: the card
says "The pin may not have been saved. The rule was read again", and shows the link if it was
made. If the rule cannot be read either, the card says "Checking the pin…" and offers **Read the
rule again** (it only reads the rule; it never pins again); until a read succeeds, Pin and Detach
wait. You can keep editing meanwhile: when the read succeeds, the card shows the rule's links and
your unsaved changes stay as they are.

### When someone else saved first

A save that meets a newer version opens **This rule changed**: "Version 4 was saved by ‹who›.
Your changes are kept." **Load their version** replaces your draft with theirs; **Save mine as
version 5** saves your draft over it. A pin or detach that meets a newer version is applied again to
that version (its other links are kept), at most three more times; if the newer version makes it
impossible, the card says why and offers **Pin again** or **Detach again**. Pause and Resume that
meet a newer version open **This rule changed** too.

### When the answer is lost

If creating a rule fails without an answer (the network dropped, or the server failed), the rule
may have been created (with Save paused: created paused). The draft is kept and nothing is retried (Save rule waits): **Check Rules
list** looks for rules with exactly this title saved in the last minute and lists them with
**Open**; a long search stops with "Search incomplete" and **Continue**. **Create anyway** sends
the draft again once the search has finished, paused if it was Save paused.

Every create of a draft carries the same key, so sending the unchanged draft again cannot make a
second rule: if the first attempt was saved, **Create anyway** opens that rule (as it is now: if
someone has changed it meanwhile you see their version, and if it was deleted, the page says so). If you changed the
draft after the lost attempt, the editor says "This draft was sent before with other content and
may have been created"; check the Rules list, because the next **Create anyway** makes a new rule.
The server keeps a key for 24 hours.

### Data interval

Rates are taken over a window that fits data arriving every 15 seconds. For data that arrives more rarely, once a
minute say, such a window can hold a single sample, and the rate is empty. A query of a rule can therefore have a
data interval (`scrapeMs` in the rule's YAML and in the API, in milliseconds, from 15 seconds to 1 day): its
`$__rate_interval`, and the rate of a counter written bare, then span at least four of it. With one minute the
window is at least 4 minutes.

- A rule made on a panel takes the data intervals of the panel's queries, and the panel's step with its minimum, as they
  are at that moment. Changing them on the panel later doesn't change the rule, and doesn't mark it as drifted.
- The rule, its preview and its backtest all use it, and a re-sync keeps it. A new chart made from the rule has it too.
- An expression such as C = `A / B` takes the largest interval of the queries it names, unless it has one of its own.
  The editor shows an interval under the query or expression that has it, and **Remove** takes away that one only:
  C then takes A's or B's again.
- A rule without one anywhere is as it always was.

### Rules as code

A rule can be written down as one YAML document: `apiVersion`, `kind: AlertRule`, `metadata`
(its uid and its folder) and `spec`, the rule itself. The format is fixed so that the same rule
always gives the same text, character for character: keys in a fixed order, every string in double
quotes, no comments. **Export** in the Rules list downloads the rules you can read that your filters
keep, one document after another, by uid; the editor's **Rule as YAML** card shows one rule's
document. **Import** reads such a file back ([below](#importing-rules)).

```yaml
---
apiVersion: "dash.pulsus.io/v1"
kind: "AlertRule"
metadata:
  uid: "cpu-hot"
  folder: "root"
spec:
  condition:
    op: "above"
    ref: "A"
    type: "threshold"
    value: 0.9
  for: "5m"
  interval: "1m"
  kind: "threshold"
  ownerTeam: "platform"
  queries:
    - lang: "promql"
      ref: "A"
      text: "avg(rate(node_cpu_seconds_total[5m]))"
  severity: "SEV3"
  title: "CPU hot"
```

**Managed rules.** A rule kept in Git or Terraform is managed from there, and this app does not
change it: the Rules list shows **Managed by Git** or **Managed by Terraform** after its title, and
its editor shows the same banner, with every field read-only and **Save rule**, **Delete rule…**,
**Pin to a board…**, **Detach** and **Re-sync…** off (Compare still opens). A rule kept in Git
offers **Propose change**, which will open the change as a pull request when Git sync arrives; for
now it does nothing and says "Propose change arrives with Git sync". If a rule becomes managed while
you are editing it, your save is refused, the problems list says **Managed by Git**, and the editor
locks.

### Importing rules

**Import** in the Rules list opens **Import rules**. **Choose YAML file** picks a `.yaml` or `.yml`
file of up to 16 MiB (a bigger one is refused at once: "Over 16 MiB.") and up to 500 documents.
Nothing is saved yet: the dialog first checks every document as a save would, and shows what an
import would do, for example "2 new · 1 updated · 1 restored · 3 unchanged · 0 refused", then one
row per document with its title, uid and what happens to it:

| Chip | Meaning |
|---|---|
| **New** | No rule has this uid: a rule is created with it, in the document's folder |
| **Update** | The rule exists and the document differs: it is saved as the rule's next version |
| **Restore** | The rule was deleted: it comes back under the same uid, as its next version, with its alerts' history |
| **Unchanged** | The rule already holds exactly this: nothing is written |
| **Refused** | The document cannot be imported, with why (below) |

**New and restored rules start paused.** Check them, then turn them on (**Resume**). An updated rule
keeps its pause state. A link to a board that does not exist here (for example a file from another
organisation) shows **Unlinked · board missing** with the board and chart: the rule is imported
without that board and shows the same in the Rules list.

A refused document blocks the whole import, and **Import** stays off until you fix the file and
choose it again:

| Reason | Why |
|---|---|
| Invalid | The document is not a rule as exported (its errors are listed with where they are: a bad uid or folder, an unknown key, a YAML anchor, tag or merge key, a number such as `.5`), or the rule itself would be refused by a save (an empty title, an unknown tenant) |
| Reserved uid | The uid `export` cannot be used |
| Repeated uid | An earlier document in the file has the same uid |
| No such folder | The document's folder does not exist, is in **Personal**, or it was deleted and the rule is new |
| You cannot write this rule | You lack edit on the rule's team, or read on a board it links to |
| Managed by its source | The rule is kept in Git or Terraform ([managed rules](#rules-as-code)) |
| Cannot move folders | The rule lives in another folder; imports do not move rules |

**Import** (in the dialog) writes everything previewed, all or nothing, and closes the dialog: the
Rules list says "Imported ‹n› rules." If someone changed the same rules after your preview, nothing
is written, the dialog shows the new preview and says "The import could not be applied as
previewed; review again." A file that is not YAML at all says where reading stopped ("YAML error:
document 2, line 9.").

A rule you cannot read is treated as if its uid were free: the preview shows **New**, and the import
then fails as changed; it never tells you about a rule you may not see.

## Incidents

Pulsus Dash groups alerts into **incidents**, numbered per organisation (`INC-1`, `INC-2`, …).
They feed the backtest's figures, and a route grouping by incident sends **one page per
incident** ([routing](#one-page-per-incident)). The incident API lists them, shows each one with
its alerts and their timelines, and lets you acknowledge and resolve them (below); the incidents
room in the app is coming.

- An alert **joins** an incident when it starts firing (or goes Pending at SEV1 or SEV2) on the
  **same `entity_id`** as the incident's alerts, within 10 minutes of the incident's first or
  latest onset, while the incident has been active in the last 15 minutes. Onsets can chain: an
  alert 8 minutes after the first, then another 9 minutes after that, are one incident.
- An alert **without an `entity_id`** label is always its own incident. Give your rules' series an
  `entity_id` label to have them grouped.
- An incident **resolves** when its last alert stops firing. If one of its alerts fires again within
  15 minutes, the same incident reopens; later, it is a new incident.
- Its severity is the highest of its alerts'. Deleting a rule ends its alerts in their incidents at
  the deletion time.
- An incident appears as soon as its first alert's transition is written (a few seconds; up to
  2 minutes right after a leader change).

### Origins, roles and merges

Every open incident gets an **origin**: where it started, worked out within a few seconds of the
incident opening and again whenever its alerts change (no AI model is involved). Today, without a
map of how your services depend on each other, the origin is the incident's entity whose alerts
(still firing) started first, and it explains only that entity. Once Pulsus Dash knows the
dependencies (coming), the origin can be another service and explain the services that depend on
it and started after it: for example a payment provider's API, explaining the payments, checkout
and gateway services. Then:

- an alert on an entity the origin explains **joins** the incident;
- each alert of an incident has a **role**: **origin** (on the origin's entity), **victim** (on an
  entity the origin explains) or none;
- incidents with the **same origin** (the same entity, in the same firing episode) **merge** into
  the one with the lowest number. For example, if `INC-1` is about `payments` firing since 10:00 and
  another alert on `payments` opens `INC-2` at 10:20 while the first is still firing, `INC-2`
  merges into `INC-1` a few seconds later. The merged incident is resolved and names the incident
  it merged into, its alerts carry on in that incident, and nobody is paged again for the merge. An
  incident someone resolved by hand, or one whose membership was set by hand, is never merged;
- an origin whose alerts all stopped firing (without the incident resolving, for example a rule
  with no data) is **cleared**: the incident loses its origin and its roles, and merges with
  nothing.

A new incident may page before it merges, a few seconds later. An incident that starts more than
an hour after the other one's episode began does not merge with it.

### What you see of an incident

You see an incident when you may read at least one of its alerts' rules, and everything about it
comes from those alerts only: its severity, title, start, alert counts and entities, and whether it
is **open** (one of them still firing) or **resolved**. An incident whose alerts you may not read at
all does not exist for you. So two people can see the same incident differently, and one may see
it resolved while another, who reads more of its alerts, still sees it open. Today everyone reads
every rule (the one local user), so everyone sees every incident whole.

Each incident has a **care score** from 0 to 1 that orders the incidents that need you: higher for
a higher severity and more alerts still firing, 0 once resolved. An incident is **unowned** from the
moment an alert starts it (or re-fires in it) until someone acknowledges it.

### Acknowledging and resolving an incident

- **Acknowledge** an open incident to say you own it: it records you and the time, and it stops
  counting as unowned. It does not acknowledge its alerts (acknowledge those one by one, or wait for
  the bulk action). Acknowledging a resolved incident is refused. **Unacknowledge** to give it up.
- If the incident resolves and then reopens (an alert fires again within 15 minutes), its
  acknowledgement is cleared: it needs an owner again.
- **Resolve** an incident to close it by hand: its alerts leave it at once and it is marked resolved
  by you. It stays resolved: if one of its alerts fires again, that alert starts (or joins) another
  incident. You need to be able to read every alert of the incident to resolve it.
- Every acknowledgement, unacknowledgement and resolve is in the audit log, and reaches everyone's
  live view within a second.

**The backtest's recall and lead time** (Matched incidents, Median lead) come from these
incidents: a simulated firing matches an incident on its entity that starts up to 30 minutes after
it, and the lead time is how much earlier the rule would have fired. History starts when incident
grouping started on your installation (about a week of alerts before that are grouped when it
first runs). If alerting was stopped for more than two weeks, history before its recovery may be
incomplete: the backtest then shows "—" for matched incidents and lead time on windows that start
before it, rather than wrong numbers. With a restricted data scope the
backtest shows no matched incidents: incidents are matched only for the entities your scope covers.

## Who may add, edit and detach rules

Alert rules follow the permissions of product 07 Table 4.4 (ALR-104):

| To | You need |
|---|---|
| See a rule anywhere (the Rules list, its counts, a panel's badge and list, the rule page, its history) | Read on the rule. A rule you may not read is not shown at all, and its page says that it can't be opened |
| See a board's alert badges | Read on the board, then read on each rule |
| Create a rule | Edit on the rules of its owner team, and read on every board it links to |
| Edit, delete, pause or resume a rule | Edit on the rules of its owner team (and of the new team when you move it) |
| Link a rule to a chart, or change a link | Read on that board. An unchanged link to a board you cannot read is kept when you edit the rule |
| Detach a rule from a chart | Edit on the rule, **or** edit on that board. A board editor who cannot read the rule can still detach it from their own board: the rule keeps running, and the new version names them |

A refusal says which permission is missing and whom to ask (the rule's owner team, or the board).
Each rule version records who saved it by name, so a detach by a board editor shows as theirs in the
rule's history.

While sign-in is off, everyone uses the app as the one local user, who holds every permission: no
action is refused then.

## Contact points and notifications

A contact point has a name, one or more integrations (all of them receive every notification):
a [generic webhook](#the-generic-webhook), [Slack](#slack), [email](#email),
[push](#push), [Microsoft Teams](#microsoft-teams), [PagerDuty](#pagerduty), [incident.io](#incidentio) or [Jira](#jira), and delivery settings. You manage them under
**Alerts › Contact points**, or through the [contact points API](../server/contact-points.md).

### Setting up a contact point

1. Open **Alerts › Contact points** and choose **Add contact point**.
2. Give it a name and choose where alerts should go. The form says where its values come from:

   | Kind | What you need |
   |---|---|
   | Slack | the URL of an incoming webhook, from your Slack app's **Incoming Webhooks** page |
   | Microsoft Teams | the URL of the channel's workflow **Send webhook alerts to a channel** |
   | PagerDuty | the integration key of an **Events API v2** integration on your PagerDuty service |
   | incident.io | the URL and the token of an **HTTP** alert source, from its setup page |
   | Jira | the site's URL, the email and API token of an account, and the project's key |
   | Email | your SMTP server's host, port and sign-in, and the addresses |
   | Webhook | the URL of any service that accepts a JSON request, and how to authenticate |
   | Web push | a browser's push subscription, made elsewhere: the app cannot subscribe a browser yet |

3. Choose **Save and send test**, and look for the message marked TEST.

**Your first contact point becomes the default**, because alerts go to the default unless a
[route](#routing-notifications) says otherwise, and nowhere without one. A saved contact point that
has no role and no route says "No alerts are sent here yet".

| Role | What it gets | How many |
|---|---|---|
| Default | alerts where [Routing](#where-an-alert-goes) says "the default contact point" | one |
| Fallback | a warning when alerting itself is in trouble ([when alerting itself fails](#when-alerting-itself-fails)) | one, not the heartbeat |
| Heartbeat | a message about once a minute while alerting works ([the heartbeat](#the-heartbeat-a-dead-mans-switch)) | one, not the fallback |

A role another contact point has is off, with a link to that contact point. **Move here** takes it over in
one step, so alerts are never without a default in between. It first says what that changes: for
Default, whether Routing uses the default contact point at all and which routes follow it; and whether
this contact point can send. The move is stored at once; other changes you typed stay unsaved. If someone
else moved the role meanwhile, nothing happens and you see who has it now. A role is moved only between
saved contact points that the deployment does not manage. A contact point can hold up to 20 integrations. Switch one off with **Enabled** to keep its
settings without sending through it.

**Secrets** (webhook URLs, passwords, tokens, keys) are never shown again after a save. A saved one
says "Saved", when it was set, and its last 4 characters if it is long enough and does not end in a
credential. Leave it alone to keep it, or choose **Replace** and type the new value; **Keep saved
value** goes back. Some are only used where they were set: change the mail server, the OAuth2
token URL, the incident.io source or the Jira site or account, and you are asked for the password, client secret or token again. A webhook header's secret
belongs to the header's name, so renaming the header needs it again, and one you untick **Secret**
on needs a plain value before it can be saved. The first time a saved webhook uses OAuth2 you are asked
for its URL again.

**When someone else saved first**, the page lists what they changed. **Load theirs** drops your
changes; **Save mine** keeps yours, and says which of their integrations that removes. If an answer
is lost on the way, the page says so and saving again is safe.

**PagerDuty, incident.io and Jira** change two settings of their contact point, and the page says so beside them:
telling them when an alert resolves stays on, because what they opened closes only then, and the contact point
cannot be the heartbeat. Their card also says that an alert group is **one** alert there: another problem that
joins the group may not page again. In Jira it is one ticket, and the other problem becomes a comment. When you change the integration key, the region or the source's URL, the page
reminds you to resolve what is still open at the old place, and it says the same when you disable or remove the
integration or delete the contact point. A test is real and can page whoever is on call. It is marked TEST:
resolve it there afterwards ([PagerDuty](#pagerduty), [incident.io](#incidentio)). A test of [Jira](#jira) makes a real
ticket and closes it itself.

**What the app cannot edit** is kept as it is: message templates (edit them through the API), and
an integration of a kind this version does not know. A contact point marked **Managed** comes from
the deployment: it can be read and tested, not changed.

**Deleting** one shows the routes and rules that use it first
([what uses a contact point](#what-uses-a-contact-point)).

### Delivery settings

| Setting | Default | Range |
|---|---|---|
| `retries` | 5 (so 6 attempts) | 0 to 10 |
| `timeoutSeconds` | 10 | 1 to 30 |
| `sendResolved` | `true` | send a notification when alerts resolve |
| `rateLimit` | none | at most `count` notifications per `intervalSeconds` to each integration ([rate limits](#rate-limits-and-digests)) |

A failed attempt is retried after a random wait of up to 1 s, then up to 2 s, 4 s and so on, never
more than 5 minutes, or longer when the receiver's `Retry-After` asks for it. A redirect, a 4xx other than 408, 425 and
429, or a TLS failure stops at once. A notification that cannot be sent within its delivery
lifetime (24 h by default, set by the operator) ends **expired**. Every attempt is recorded with its
status code, the kind of content the receiver answered (`json`, `text`, `html`, `xml`, `other`,
`none`), its length and its latency; nothing of the receiver's answer body or headers is kept.

Delivery is **at least once**. A receiver can see the same notification twice only when an
attempt's outcome was lost (for example the process stopped after the request left), and then it
gets the same `Idempotency-Key` and the same bytes, so it can drop the duplicate.

### When a notification is sent

Until your organisation saves a [notification policy](#routing-notifications), every
notification goes to the organisation's **default contact point**, and the alerts of one rule form
one group: one notification carries all of a rule's alerts. With no default contact point, nothing
is sent (the operator sees `alerting_dispatch_no_receiver`).

| Timing | Value | Meaning |
|---|---|---|
| Group wait | 10 s | the first notification of a group waits 10 s after its first alert started firing, so alerts that fire together arrive together. An alert that fires and recovers within those 10 s is never sent |
| Group interval | 5 min | after that, the group is looked at every 5 minutes: new alerts and resolutions are sent at the next look |
| Repeat interval | 4 h | a group whose alerts keep firing unchanged is sent again every 4 hours |

These are the defaults; a notification policy sets them per route. Each notification says why it
was sent (`notificationReason`):

| Reason | When |
|---|---|
| `first` | the group's first notification |
| `new_alerts` | an alert joined the firing set (a new series, or one that changed between Firing, NoData and Error, or fired again) |
| `some_resolved` | some alerts resolved while others still fire (only with `sendResolved`) |
| `all_resolved` | every alert of the last notification resolved (sent only with `sendResolved`) |
| `repeat` | nothing changed for the repeat interval |
| `unmuted` | a silence that covered an alert of the group is over, and the alert, which you were told of before, still fires |

**NoData and Error notify too** (NoData only if the rule [tells of missing data](#missing-data)). An alert in NoData or Error is sent like a firing one, with the
label `pulsus_state` set to `firing`, `nodata` or `error`; when it changes from one to another,
the new state arrives as `new_alerts` and the old one as resolved. Every alert also carries
`alertname` (the rule's title), `pulsus_rule_uid`, `alertstate=firing` and the rule's `severity`
(unless the series has its own), and the rule's annotations. A resolved alert carries the start
and end of the alert you were sent, even when it fires again by then. If it changed its state or fired
again and is over by the time of the message, the end is the last one.

**Paused rules** send nothing until they are resumed ([pausing a rule](#pausing-a-rule)).

**A fresh start.** Changing the default contact point (another one, its integrations switched on or
off, or the default removed and set again), or switching a rule's `notify` off and on, ends the
current notifications of the affected groups and starts over with a `first` while alerts fire.
With a notification policy, a group that names a contact point itself starts over only when that
contact point changes (its integrations, or its deletion), and a rule's `notify` switched off and
on is a `first` for that rule's alerts only, in the same group.

**In order.** Each integration gets the messages of one alert group in the order they were decided, each after
the one before it has finished. When the receiver is failing, the resolved message waits while the firing one is
retried, and a firing message is never sent once its resolved one was delivered.

- **After a long wait, newer messages pass.** A message that must wait more than 20 seconds, because its rule is
  paused or the receiver asked for a long pause, does not hold back the next ones. The next one then also lists the
  alerts that ended in the message it passed, with their true end times. So a message can list an alert that ended
  earlier, also one that ended before a pause. It also lists an alert from the message it passed that still fires
  but is inhibited by now, because nobody was told of it yet.
- **If the receiver refuses such a message for its content**, for example because it is too long, it is sent again
  without what it took over, and the older message is sent on its own. The history shows the refused one as
  `failed`. If the older one is still held then, what only it told is lost: alerts that ended, and an inhibited
  alert that still fires, until the next repeat.
- **A rule that you pause before its first message arrived** gets no message of its own if another message of the
  group passes. That one lists its alert among the others, not in the title and not as new, and the alert can be cut
  by the webhook's `maxAlerts`. After the resume the alert comes again with the next message or repeat of the group.
- **The message that was passed is skipped.** The delivery history shows it as `expired`,
  `superseded: newer notification`: a newer message was delivered in its place. It does not count against the
  contact point's health. If the contact point does not send resolved alerts, an alert that fired and ended while
  its message waited is not told at all.
- **A [digest](#rate-limits-and-digests) leaves out what you were told since.** An alert that a later message of its
  group told is not in it, so it does not say that an alert fires after its end arrived. A digest and a single message
  can still arrive in either order in some cases:
  - a digest that is retried, put off or split can arrive after newer news of one of its groups (the
    [short form](#rate-limits-and-digests) of a refused digest leaves such a group out);
  - a single message that is retried can arrive after a newer digest, and name an alert that the digest ended;
  - the two digests of a mail integration with both a digest mode and a rate limit have no order.
- **PagerDuty, incident.io and Jira** get the latest state only: an older event is dropped when a newer one is waiting.

Your mail server, push service or chat may still show messages in another order than it received them.

### Routing notifications

A **notification policy** (#575) decides, for every alert, which contact points get it and how
alerts are grouped. It is a tree of routes: the root catches every alert; each route has
matchers on the alert's labels (`=`, `!=`, `=~`, `!~`, regexes anchored), an optional contact
point, and its own grouping and timings; a route without them inherits its parent's. Alerts go to
the first matching route, or to every matching one when routes have `continue`. Alerts with the
same contact point and the same values of the route's `groupBy` labels are one notification:
`groupBy: ["service"]` sends one notification for all the alerts of a service, whichever rules
raised them. You set it under **Alerts › Routing** (#764), or through the
[notification policy API](../server/alert-routing.md).

#### Where an alert goes

**Alerts › Routing** reads from top to bottom: **Alerts that match no route below
go to** comes first, as the routes take their settings from it; under it are the routes, tried in order from 1, with the routes inside a route
indented. Each one says which alerts it takes, the contact point, how alerts are put into messages,
and how many of your rules send alerts there. "12 rules, maybe 3 more" means that the alerts of 12
rules all go there, and those of 3 more depending on a label that the rule's query sets.

Two things have one name each:

| Name | What it is |
|---|---|
| **The default contact point** | the contact point with the [Default role](#setting-up-a-contact-point) |
| **Alerts that match no route below go to** | where all other alerts go. "The default contact point" follows the role when it moves; a contact point **chosen here** stays |

To send a team's alerts somewhere else:

1. Choose **Add route**, or **Add a route inside** in a route's menu.
2. Fill in the label and its value, such as `team` is `payments`. Without a label the route takes
   every alert.
3. Choose **Send to**. A contact point marked "can't send" has no enabled integration.
4. Read **Before you save**: the rules that will move, from where to where; the rules that **may
   move**, with the label it depends on; and first of all the rules that will reach nobody.
5. Choose **Save route**.

- **One change at a time.** While a form is open the other routes wait. **Cancel** or Escape drops
  the change.
- **One message per** sets the grouping: incident (a new route's), rule, the labels you name, contact
  point, or alert. The three times beside it may stay empty: they are then
  the same as above, or the default where nothing is above.
- **Also try the routes after this one** lets later routes take the alert too.
- **Order** matters: move a route with **Move up** and **Move down** in its menu.
- **Reaches nobody** marks a route whose contact point cannot send, even if no rule uses it yet.
- **Someone else saved meanwhile?** Nothing is overwritten. If your change still fits, it is put on
  top of theirs and waits for you to save; if they changed the same route, you see both and choose.
- **In use.** After a save the page says "v9 is taking effect…" until the server that sends alerts
  follows it, normally within seconds.
- **Export** saves the stored policy as a YAML file. **Import** replaces the whole policy with a file
  ([what a file can hold](#importing-a-route-block)). Nothing is saved yet: you first see how many routes
  and mutes are added, removed and changed, where alerts that match no route will go, what was left out of
  the file, and the rules that will move. **Replace routing** saves exactly that. If someone else
  saved meanwhile, it is worked out again on top of theirs, for you to check. A file with an error
  changes nothing; each error has its line.
- Routes to the owner of the origin and [inhibition](#inhibition-one-root-cause-one-page) are shown,
  not edited, and kept as they are.

**A severity from the query wins.** The page takes a rule's own severity as the severity of all its
alerts. If the query returns a `severity` label itself, each alert keeps that one. Example: a SEV3
rule whose query returns `severity="SEV1"` for one service is counted at the route for SEV3, and is
not listed when you change the route for SEV1, although that service's alerts go there. To see where
they go, set `severity` to `SEV1` in **Try it**; to rule it out, set `severity` as a label of the rule.

**Try it**, beside the list, follows one alert. Choose a rule, or type labels: it shows which routes
match, which label ruled the others out, where the alert goes, and whether another alert mutes it.
An empty label marked "set by the query" is one the rule does not fix: the answer is then for an
alert without it, and says so. Type a value to see where such an alert goes. With a change open, it answers with that change;
while the change is not complete, the labels shown are those without it, and it says so.

The **Notifications** card of the [rule editor](#the-editor) says the same for the rule you edit,
with a link to the route, and warns when its alerts reach nobody.

- **When an edit applies.** A save is applied by the alerting leader within a few seconds: the
  alerts already queued are notified under the previous version, then every firing alert is
  placed under the new one. The API shows both versions (`version` and `routedVersion`).
- **No re-page.** An alert that still goes to the same contact point with the same grouping keeps
  its notification thread: no new `first`. Your first save, if it still sends to the default
  contact point, moves nothing. An alert the new version sends elsewhere is dropped quietly by
  the old contact point (no resolved notification) and arrives at the new one as `first`. Changing
  a route's grouping does not move alerts that are already firing; new alerts use the new
  grouping.
- **Shortest timings win.** When alerts of several routes share one notification (same contact
  point and group labels), the group waits the shortest `groupWait` before its first
  notification, and uses the shortest `groupInterval` and `repeatInterval`.
- **Durations** are written like `30s`, `5m`, `1h30m`, `2w` or `1y` (units `ms`, `s`, `m`, `h`,
  `d`, `w`, `y`), at most 365 days; `groupInterval` is at least `1s`, and `repeatInterval` is at
  least the `groupInterval`. A late look-up after an outage decides once, at the latest due time.
- **Contact points in use.** A contact point a policy (or a current notification group) names
  cannot be deleted: change the policy first. Before you delete one, ask what uses it
  ([used-by](#what-uses-a-contact-point)).

#### Inhibition: one root cause, one page

An **inhibition rule** (#635) stops pages that only repeat a bigger problem: while a *source*
alert fires, a *target* alert with the same values of the `equal` labels does not page.

```json
{ "inhibitRules": [ { "name": "node down mutes its pods",
    "sourceMatchers": [ { "name": "alertname", "op": "=", "value": "NodeDown" } ],
    "targetMatchers": [ { "name": "severity", "op": "=~", "value": "warning|info" } ],
    "equal": [ "node" ] } ] }
```

- The rules are part of the policy: you save, version and import them with the routes.
- An alert never inhibits itself; when an alert matches both sides, it is not muted by alerts that
  are themselves targets.
- **Already paged?** A target that paged before its source started is not paged again and its
  later resolve still arrives, so your incident tool closes it.
- **It is told as ended only when it is over.** A muted alert that changes from firing to NoData or Error, or back, is
  still bad: you hear nothing, and its incident stays open. This is what happens to the pods of a node that
  dies: their series vanish. If the alert recovers while it is muted, its resolved message goes out then, once. If the
  source ends first, the new state arrives as `new_alerts`, with the old one as resolved, in the same incident.
- **Moving a muted alert.** If you change its contact point or its route meanwhile, the open incident stays open until
  the alert ends or is no longer muted; then it is resolved, and an alert that still fires is told where it goes now.
  If other alerts of the group fire, the change takes effect at once: a contact point that you edited gets a new
  incident, which lasts until the muted alert has ended too; another contact point hears of the muted alert when it is
  no longer muted. A rule that is deleted closes its incident at once.
- **An edited contact point hears the end.** If you edit the contact point while the alert is muted and the alert then ends, all
  of its integrations get the resolved message, one that you have just added too.
- When the source resolves, a still-firing target pages (as a new alert, or at its next repeat if it
  had paged before).
- The decision uses the labels and the rule names **as they were** at the notification's time, so
  renaming the source rule later changes nothing already decided.
- The delivery log shows an **inhibited** row (once per muting) with the rule's name.
- The **simulator** shows whether an alert would be inhibited and by which rule, against the alerts
  firing now or against sources you give it. If you may read only some rules, it only uses those
  rules' alerts, and says so: *Sources outside your rule scope were not evaluated*.

#### Importing a route block

A YAML route block written for other alerting tools imports into the policy (#635), with **Import** on the
[Routing page](#where-an-alert-goes) or through
`POST …/notification-policy/import` ([API](../server/alert-routing.md#yaml-import-and-export)):
`?dryRun=true` shows the result and what would change without saving; without it the policy is
saved (send the policy's `ETag` as `If-Match`).

- Timings are kept exactly as written (`1m30s` stays `1m30s`). **A root without `group_wait` waits
  10 s** (and 5 min, 4 h for the others); a root without `group_by` sends one notification per
  contact point.
- `receiver` names a contact point by its uid or its name; the default contact point at the root
  is stored as "the default", so changing the default later follows.
- `matchers`, `match`, `match_re` and `inhibit_rules` are read; time intervals are not supported
  yet (a 422 names the line). Other top-level sections (`global`, `receivers`) are listed as
  ignored.
- `GET …/notification-policy/export` writes the policy back as YAML; importing it again changes
  nothing, unless the root names today's default contact point (it then follows the default) or has no
  grouping of its own (it then sends one notification per contact point).

#### What uses a contact point

The contact point's page shows the routes that send to it and the rules that use it, and
**Delete** shows them before you confirm. `GET …/contact-points/<uid>/used-by` (#635) lists the routes that send to a contact point and the
rules that use it: **observed** (it already received one of the rule's alerts), **predicted** (the
policy sends the rule's alerts there) and **possible** (it depends on labels the rule's query
decides).

- **Deleting** a contact point that routes use needs a confirmation: the delete answers `428` with
  the same list and a `digest`; delete again with `?confirm=<digest>`. If something changed in
  between, you get `409 used_by_changed` with the new list. If you may read only some rules, you
  cannot delete such a contact point (`403`): ask someone who can see every rule.
- While the policy (or a current notification) still names it, the delete is still refused
  (`409 contact_point_in_use`): point the routes elsewhere first.
- After you changed the policy, an **earlier version** may hold the contact point for a moment: alerts
  still follow it until the server that sends takes the new one. Wait, then delete.
- While **sending is off**, alerts or notifications that wait or are open keep the earlier version in use. The message
  says so: turn sending on, and delete the contact point once the new version is in use. With nothing
  waiting or open, it can be deleted at once (#771).

#### One page per incident

A route with `groupBy: ["@incident"]` sends one notification per [incident](#incidents) and
contact point (#694): 14 related alerts of 5 rules on one entity are one page. **A route you add in
the app groups by incident unless you choose otherwise**; routes you already have, and
the root, keep their grouping. Through the API a route has the grouping that you send, and without one that of the route above it. The incident's number is in the payload (`incident: {"id":
"INC-42"}`) and in templates as `{{ .Incident.ID }}`; `{{ .Incident.Title }}` is the alerts'
common name. Nothing else of the incident is sent, so a team only sees its own alerts.

- **Timing.** The page goes at the first alert + `groupWait` (10 s by default; an imported
  `groupWait` is kept), a little later while another rule's query is still running (at most
  30 s), and up to 2 minutes later right after a leader change.
- **The same group, always.** The first alert of an incident at a contact point decides its group
  there; every later alert of the incident joins it, and an alert never moves when its incident
  changes.
- **Alerts without an incident** (NoData and Error alerts, which are never grouped) page in a group
  of their own rule. If incident grouping is stalled for more than 150 s, new alerts page per rule
  too rather than wait; when grouping catches up, the incident keeps the first such group, so its
  later alerts join it instead of paging again.
- **The simulator** shows such a route's group key as `r1|<contact point>|@incident`: the incident
  is only known when the alert fires.

The operator can turn all notifications off (`alerting.delivery.enabled: false`); a test send
then answers `409` with the reason `delivery_disabled`.


#### Page the owning team

A route that groups by incident can page **the team that owns the incident's origin** instead of a
fixed contact point: set `ownerOfOrigin: true` on it (or on the root) with `groupBy: ["@incident"]`;
its `receiver` becomes the **fallback**.

```json
{ "receiver": "on-call-fallback", "groupBy": ["@incident"], "ownerOfOrigin": true, "routes": [] }
```

- The owner is looked up for the incident's origin entity (when root-cause analysis found one),
  else for the alert's own entity (`entity_id`); with no owner, or no contact point for it, the
  fallback is paged.
- **The first entity sticks.** Once the incident has paged, a later origin or a merge does not
  move it to another team. If that entity's owning team changes, the new team gets a fresh page
  with everything still firing, and the old team gets nothing more (not even the resolve).
- The routing simulator marks such a route with `ownerOfOrigin` and shows the fallback as the
  receiver; the notification preview renders for the fallback.
- **For now** these routes page the fallback: owners aren't connected to contact points, and that is not
  planned (#723).
- The fallback contact point cannot be deleted while an incident is grouped under it.

### The generic webhook

The webhook integration POSTs (or PUTs) JSON to a URL you choose
([settings](../server/webhook.md#settings)):

- the URL (always stored as a secret), the method, `maxAlerts` (0 sends every alert);
- up to 20 custom headers, each either plain or secret;
- basic, bearer or OAuth2 client-credentials authentication;
- an optional HMAC-SHA256 signature (`X-Pulsus-Signature: sha256=<hex>` over
  `<X-Pulsus-Timestamp>.<body>`, a secret of at least 16 bytes);
- extra trusted CA certificates and a TLS server name;
- a TLS client certificate and its key (mutual TLS).

The URL must be `https`, unless the operator allows plain `http`. Requests to private, loopback,
link-local and cluster addresses are refused unless the operator opened a range to your
organisation ([egress](../server/egress.md)), and redirects are never followed.

#### Client certificates (mutual TLS)

If the receiver requires a client certificate, put it in `tls.clientCert` (PEM, the certificate
first and any intermediates after it, at most 16 KiB) and its private key in `tls.clientKey` (one
PEM key, not encrypted: RSA of 2048 bits or more, ECDSA P-256, P-384 or P-521, or Ed25519). Both
are secrets: a read shows only that they are set, and `tls.clientCertNotAfter` shows when the
certificate expires. Set or replace them together; keep both or remove both
([details](../server/webhook.md#client-certificates)).

```json
"tls": {"caCertPem": "-----BEGIN CERTIFICATE-----…",
        "clientCert": {"value": "-----BEGIN CERTIFICATE-----…"},
        "clientKey": {"value": "-----BEGIN PRIVATE KEY-----…"}}
```

Renew the certificate before `clientCertNotAfter`: an expired one is refused by the receiver and
the notification fails with class `tls`.

#### OAuth2 client credentials

If the receiver wants an OAuth2 access token, use `auth.kind` `oauth2`. Pulsus Dash gets a token
from your identity provider's token endpoint with the client's own credentials (the
client-credentials grant), keeps it in memory until shortly before it expires, and sends it as
`Authorization: Bearer …` ([details](../server/webhook.md#oauth2-client-credentials)).

```json
"auth": {"kind": "oauth2", "tokenUrl": "https://idp.example.test/oauth2/token",
         "clientId": "pulsus-alerts", "clientSecret": {"value": "…"},
         "scopes": ["alerts.write"], "audience": "https://hooks.example.test"}
```

- `tokenUrl` and the webhook URL must both be `https`. `clientAuth` is `basic` (the default: the
  client id and secret in an `Authorization: Basic` header) or `body` (in the form), whichever your
  provider expects.
- The client secret is tied to the token URL and the CA certificates: if you change either, enter
  the secret again in the same save (else `contact.secret.rebind_required`). This keeps a saved
  secret from being sent to a new endpoint.
- If a webhook saved before this feature switches to `oauth2`, enter its URL again
  (`contact.url.https_required` otherwise).
- A test send always gets a new token, so it shows whether the credentials work now.

**When a token cannot be had**, nothing is sent to the receiver and the notification has no
attempt row; the contact point's health counts it when it finally fails. The failure's class is
`oauth2_token`, and its reason says why:

| Reason | What it means | What to do |
|---|---|---|
| `invalid_client` | the provider refused the client id or secret | check them; enter the secret again |
| `invalid_scope`, `unauthorized_client`, `invalid_grant`, `invalid_request`, `unsupported_grant_type` | the provider refused the request | check the scopes, the audience and the client's grants at the provider |
| `other` | another non-success answer (a 5xx is retried) | check the provider's status |
| `token_response_invalid` | the answer was not a usable bearer token | check `tokenUrl` points at the token endpoint |
| `token_expired` | the token's lifetime was under 30 s | lengthen the token lifetime at the provider |
| `token_dns`, `token_connect_refused`, `token_connection_reset`, `token_timeout`, `token_unreachable` | the endpoint was not reached (retried) | check the host, the network and egress exceptions |
| `token_tls` | the endpoint's certificate was not trusted | add its CA to `tls.caCertPem` |

Retryable token failures are retried with backoff, up to the contact point's attempts (`retries`
+ 1) of their own; a 429's `Retry-After` is honoured. If the receiver answers 401 to a token that
was reused from memory, the token is dropped and the notification retried with a new one. If a
token runs out between the moment a send starts and the moment it would be written, the send is
recorded as `not_sent` (nothing reached the receiver) and retried with a new token; it never uses
up an attempt.

**During an upgrade** client certificates and OAuth2 can be saved only once every server runs a
release that supports them; until then a save answers `contact.webhook.rollout_pending`. Ask your
operator if it persists.

### Slack

The Slack integration posts to a Slack **incoming webhook**. In Slack, add the "Incoming
Webhooks" app to the channel (or create an app with an incoming webhook) and copy its URL; that
URL is the only setting and is stored as a secret:

```json
{"uid": "chat", "kind": "slack", "settings": {"url": {"value": "https://hooks.example.test/services/T000/B000/x"}}}
```

Each notification is a new message: the title (from the [templates](#notification-templates)),
then a coloured bar (green resolved, red firing, orange error, grey NoData) with the text. A very
long text is split into up to ten parts without breaking a link or a code span, and ends with `…`
when it is cut. Slack's channel, name and icon are those of the webhook. If Slack refuses a
message, the delivery history shows its reason (for example `channel_not_found` when the channel
was archived or the webhook removed; create a new webhook and replace the URL). Threads and
buttons need the Slack app, which comes later ([details](../server/slack.md)).

### Email

The email integration sends to your SMTP relay (your mail server or a provider's SMTP endpoint):

```json
{"uid": "mail", "kind": "email", "settings": {"host": "smtp.example.test", "from": "alerts@example.test",
  "to": ["ops@example.test"], "auth": {"username": "relay-user", "password": {"value": "…"}}}}
```

- `host`, and `port` when not the usual one (587 for `starttls`, 465 for `tls`).
- `security`: `starttls` (the default; the relay must offer it), `tls`, or `none` (only when the
  operator allows SMTP without TLS; then no `auth`).
- `from`, `to` (1 to 50) and `cc` (up to 50). You may write names (`On-call <oncall@example.test>`),
  but **names are never sent**: only the addresses appear in the message.
- `auth` (the password is a secret) and `tls` (an extra CA, a server name) are optional. The
  password stays tied to the relay it was entered for: changing the host, port, security or TLS
  settings while keeping the password is refused (`contact.secret.rebind_required`); enter it
  again, or remove `auth`.

Each message has the title as its subject, a plain-text and an HTML part, and replies to the
first message of the same alert group: a group's firing, updates and resolution form one
conversation in your mail client until the group ends. If the relay refuses, the delivery history
shows its SMTP code (for example 550 for an unknown recipient); a relay on a private address needs
the operator to open it to your organisation ([details](../server/email.md)).

### Push

The push integration sends a notification to one browser or phone that has the PulsusIX app open
or installed, through the browser's own push service (Web Push). The app will subscribe a device
for you and save the integration (epic #16). Until then, an integration is created through the
[contact points API](../server/contact-points.md) with a browser's push subscription. The browser
subscribes with the organisation's key from `GET /api/dash/v1/alerting/push/vapid-key`, and the
endpoint and keys it returns are stored as secrets:

```json
{"uid": "phone", "kind": "push", "settings": {
  "subscription": {"endpoint": {"value": "https://push.example.test/…"},
                   "keys": {"p256dh": {"value": "BCVx…"}, "auth": {"value": "BTBZ…"}}},
  "ttlSeconds": 14400, "urgency": "auto"}}
```

- **What it shows.** The one-line [push message](#push-notifications) and its link into the
  Alert Lens; tapping it opens the alert. Pushes of one alert group share a tag, so a device can
  group them. A digest of held notifications arrives as one push per notification.
- **`ttlSeconds`** (default 4 hours, up to 28 days) is how long the push service keeps a
  notification for a device that is offline. After that it is dropped, unseen. Each notification
  is kept separately: an offline phone that comes back gets the firing and the resolution, not just
  the last one.
- **`urgency`.** `auto` (the default) asks for `high` for SEV1 and SEV2, `low` for SEV4 and for
  resolved notifications, and `normal` otherwise and for test sends. A phone in battery saving may
  hold `low` and `very-low` pushes until it wakes. Set `very-low`, `low`, `normal` or `high` to
  use one urgency for everything.
- **When the device unsubscribes.** If the browser was unsubscribed or the app removed, the push
  service answers that the subscription is gone. That notification fails without a retry, and
  later notifications to the same subscription fail at once with `push subscription gone`, so the
  contact point shows as failing. A test send still tries. Subscribe the device again and save
  the integration with the new subscription to resume.
- The server needs `server.public_url` set (the link and the push key's contact). Without it the
  integration is refused with `contact.push.public_url_required` ([operating
  push](../operations/alerting.md#push-notifications); [details](../server/push.md)).

### Microsoft Teams

The Microsoft Teams integration posts a card to a channel or chat through a Teams **Workflows**
webhook. In Teams, open **Workflows**, choose the template that posts to a channel (or chat) when a
webhook request is received, pick the channel, and copy the URL it gives you. That URL is the only
setting:

```json
{"uid": "team", "kind": "teams", "settings": {"url": {"value": "https://flows.example.test/workflows/0123/triggers/manual/paths/invoke?api-version=1&sig=x"}}}
```

- **Treat the URL as a password.** Anyone who has it can post to the channel. It is write-only: once
  saved it shows only as set, without its last characters. It must start with `https`.
- **The card** has a header in the colour of the state: red for SEV1, SEV2 or no severity, amber for
  SEV3 or an evaluation error, blue for SEV4, grey for NoData, green for resolved. The state and the
  number of alerts are written under the title. Then come the text (from the
  [templates](#notification-templates)), the labels, and buttons that open the rule and its chart.
- **Resolved** posts a new green card; the first card is not changed.
- **Long notifications.** At most ten labels are shown, then `+ N more labels`. If the alerts do not
  all fit, the card says `+ N more alerts not shown`: open the rule for the rest.
- **Delivered means accepted.** The delivery history shows `delivered` when the workflow took the
  card. If no card appears, look at the workflow's run history in Teams. A workflow belongs to the
  person who made it: add a co-owner, or it stops when they leave.
- If Teams answers 401, 403 or 404, copy the URL again (it is long and easy to cut off) or create a
  new workflow, and replace it.
- One-way: the card has no acknowledge or silence button ([details](../server/teams.md)). The older
  "Incoming Webhook" connector URLs are not supported.

### PagerDuty

The PagerDuty integration pages through a PagerDuty service. In PagerDuty, add an **Events API
v2** integration to the service and copy its **integration key** (the routing key):

```json
{"uid": "oncall", "kind": "pagerduty", "settings": {
  "routingKey": {"value": "R0123456789abcdefABCDEF012345678"},
  "region": "us", "severity": "auto",
  "customDetails": [{"key": "team", "value": "sre"}]}}
```

- **One incident per alert group and integration.** Every notification of one alert group to one
  integration carries the same deduplication key, so the first one opens an incident, repeats
  update it, and the group's resolved notification resolves it. If the group fires again later,
  PagerDuty opens a new incident. **Send resolved** stays on: a contact point with a PagerDuty
  integration cannot turn it off. PagerDuty does the grouping, routing, escalation and on-call
  schedules.
- **Alerts that move.** If the alerts are re-routed elsewhere, the open incident is resolved and
  the alert opens a new one where it goes now; for an [inhibited](#inhibition-one-root-cause-one-page)
  alert both wait until it is no longer muted. Editing the contact point's list of integrations
  (adding one, say) does the same, so a still-firing alert pages again. A rule that stops notifying
  resolves its incident at once on the default route without a policy; with a notification policy
  the incident stays open until the alert ends.
- **Inhibited alerts.** While an alert of the incident is inhibited (still firing, or in NoData or
  Error by now), the others resolving do not close the incident; it closes when the last one ends.
- **Changing the integration itself.** If you change its routing key or region, or disable,
  remove or delete it while an incident is open, **that incident stays open in PagerDuty: resolve
  it there.** A still-firing alert reaches the new key at its next repeat.
- **What it shows.** The title as the incident summary, the source (the alerts' `instance`,
  `host`, `service` or `job`, else the contact point's name), the severity, the notification text,
  the alert counts and the common labels as custom details, your custom details, and links to the
  rule and its chart for up to five alerts.
- **`severity`.** `auto` (the default) maps the alerts' `severity` label: SEV1 → critical, SEV2 →
  error, SEV3 → warning, SEV4 → info (PagerDuty's own words work too); without one it is error,
  and a test send is info. Or set `critical`, `error`, `warning` or `info` for every event.
- **`region`.** `us` (the default) or `eu`, where the PagerDuty account lives.
- **`customDetails`.** Up to 20 fixed `key` and `value` pairs added to every incident, for example
  a team or a runbook link. The keys `text`, `firing`, `resolved`, `labels`, `reason` and
  `incident` are taken.
- **Test send.** It opens (or updates) one `[TEST]` incident at info severity on the service;
  resolve it in PagerDuty. If PagerDuty refuses the key, the test fails with HTTP 400.
- The routing key is write-only: it shows as set with its last four characters, and is never in
  a log, a delivery record or an answer.
- A contact point with a PagerDuty integration cannot be the [heartbeat](#the-heartbeat-a-dead-mans-switch)
  contact point: the heartbeat is a firing alert about once a minute, so it would keep one
  incident open and page. Point the heartbeat at a dead-man's-switch receiver instead.
- One-way for now: acknowledging or resolving in PagerDuty does not change the alert in Dash
  ([details](../server/pagerduty.md)).

### incident.io

The incident.io integration sends each alert group to an **HTTP alert source** in incident.io, and your alert
routes there decide who is paged. Set it up in this order, because three settings in incident.io decide whether
a page starts and stops as you expect.

1. **Create the source.** In incident.io, open **Alerts › Sources** and create an **HTTP** source. Its setup
   page shows the URL and the token. If the URL ends in `?token=…`, leave that part out.
2. **Map the priority.** On the source, map `metadata.severity` to your priority attribute. The values are
   `critical`, `error`, `warning` and `info`, in lower case: add them as aliases of your priorities exactly
   like that. Then set the **merge strategy** of that attribute to **Maximum**, so that the priority rises when a
   more severe alert joins.
3. **Map the team** if your routes need it, for example from `metadata.labels.team`. Every label that all alerts of
   the group share is under `metadata.labels`.
4. **Create the alert route**, and turn on **auto-cancel escalations** in it. Without it, incident.io goes on
   paging after the alert has resolved.
5. **Leave the source's auto-resolve off.** PulsusIX resolves the alert when it ends. A timer would close it while it
   still fires.
6. **Add the integration here:** choose **incident.io**, paste the URL and the token, then **Save and send test**.
   The alert marked TEST appears on the source's page. If nobody is paged, check that a route takes the source and
   severity `info`. Resolve the test alert there.

```json
{"uid": "oncall", "kind": "incidentio", "settings": {
  "url": "https://api.incident.io/v2/alert_events/http/01J8Z3K4M5N6P7Q8R9S0T1V2W3",
  "token": {"value": "<the token of the source>"}}}
```

- **One alert per alert group.** Repeats and new alerts of the group belong to the same alert in incident.io, and the
  group's end resolves it. If the group fires again later, a new alert opens.
- **A second problem in the group may not page.** By default a group is one rule, so when a second host fails under
  the same rule, it joins the open alert. incident.io locks an alert's attributes once it has paged somebody, so
  even a more severe alert that joins later may not page again. If each host must page, group the route by more
  labels, such as `alertname` and `instance` ([routing](#routing-notifications)).
- **The alert may keep its first title and text.** Its link opens the rule here, where you see the current state.
- **If somebody resolves it in incident.io** while it still fires here, the next change or repeat (4 hours by
  default) opens a new alert.
- **Changing the integration.** If you change the URL, or disable, remove or delete the integration while an alert is
  open, **that alert stays open in incident.io: resolve it there.** A new URL needs its own token.
- **Alerts that move, and inhibited alerts,** behave as for [PagerDuty](#pagerduty).
- It cannot be the [heartbeat](#the-heartbeat-a-dead-mans-switch) contact point, and **Send resolved** stays on.
- One-way for now: acknowledging or resolving in incident.io does not change the alert here
  ([details](../server/incidentio.md)).

### Jira

The Jira integration keeps **one ticket per alert group** in Jira Cloud or Data Center, Jira Service Management (JSM)
included. The ticket is made when the group starts to fire, gets a comment when another alert joins, and moves to the
status you name when all of them have ended.

> **Do not add tickets here when PagerDuty or incident.io already opens them**: you would get two for one problem.

1. **Choose an account.** Use one of its own, not a person's. In the project it needs the permissions *Browse projects*,
   *Create issues*, *Add comments* and *Transition issues*.
2. **Create a token** for it.
   - Jira Cloud: an API token, which is used with the account's email. **It expires**, after a year at most: note the date.
     With an expired token nothing is made or closed, and the contact point's [health](#is-a-contact-point-working) shows
     401. Replace it in time. The tickets of alerts that ended before you did stay open: close them by hand.
   - A Cloud token *with scopes* needs `read:jira-work`, `write:jira-work` and `read:jira-user`, and another Site URL:
     `https://api.atlassian.com/ex/jira/<cloud ID>`.
   - Data Center: a personal access token, without an email.
3. **Add the integration:** choose **Jira**, fill in the site, the email, the token and the project's key (OPS in OPS-12).
   **Issue type** and **Status when resolved** are the names in your project. A JSM project often has the status
   Resolved, and issue types such as `[System] Incident`; a request type is not set.
4. Choose **Save and send test**. It makes a real ticket marked TEST and moves it to the resolved status. Its watchers may
   be notified.

```json
{"uid": "tickets", "kind": "jira", "settings": {
  "url": "https://your-site.example.test", "email": "alerts@example.test", "token": {"value": "<the API token>"},
  "project": "OPS", "issueType": "Task", "resolvedStatus": "Done"}}
```

- **A field is missing.** When your project requires more, the test's answer names the field, such as
  `customfield_10042`. **Advanced** opens: add it under **Extra fields** with its ID and a value, which is
  sent as you type it, without [redaction](#redaction-what-is-masked), so put no secret there: text as it is, a choice as
  `{"value": "Platform"}`, a number as `5`. A Jira administrator finds the ID in the field's settings; the address of that page
  has it too.
- **Priority.** Critical (SEV1) is Highest, error (SEV2) High, warning (SEV3) Medium, info (SEV4) Low, set when the ticket is
  made. If your project has other priorities, choose **Don't set**; you can then send your own as the extra field `priority`:
  `{"name": "P1"}`.
- **The ticket is not moved.** The workflow must allow the move to the resolved status from every status that a ticket can be in,
  without a screen that requires fields. Otherwise the ticket gets the comment that all has ended, stays open, and the message
  counts as failed.
- **A group that fires again gets a new ticket.** A rule that flaps makes one each time: give it a `for` or a
  `keepFiringFor` ([timing](#timing)).
- **If you close or delete the ticket while the alert fires**, it is left alone, also when the alert changes between firing,
  NoData and Error. When another alert joins the group, a new ticket is made.
- **You can edit the ticket**, assign it and move it to another project: nothing of yours is overwritten. Keep its label
  `pulsus-…`: it is how a ticket is found again after a lost answer.
- **After a lost answer** nothing is sent for that ticket for 5 minutes; then we look for it before we make another. Jira
  sometimes takes longer to show a new ticket. Then a second one can appear, or one that stays open: close it by hand.
- **If the account loses *Browse projects***, or issue security hides the ticket from it, the ticket looks deleted to us: new
  alerts make new tickets, and the old one stays open.
- **If you change the site's URL**, or disable, remove or delete the integration while a ticket is open, close it by hand.
- One way: closing or commenting in Jira does not change the alert here ([details](../server/jira.md)).

### ServiceNow events

ServiceNow Event Management takes our alerts through the [generic webhook](#the-generic-webhook), with its own connector for
Prometheus. There is no ServiceNow kind for this, and it makes *events*, which your event rules turn into alerts and
incidents. Incidents made directly are planned ([#833](https://github.com/digitalis-io/pulsus-dash/issues/833)).

1. In ServiceNow, use or create an account with the role `evt_mgmt_integration`.
2. Add a **Webhook** integration here with the URL
   `https://<instance>/api/sn_em_connector/em/inbound_event?source=prometheus`, **Authentication** Basic, and that
   account's user name and password.
3. Choose **Save and send test**, and look for the event marked TEST.

This follows ServiceNow's documentation. **We have not tried it against an instance.**

**Kinds.** An integration keeps its kind: to change a Slack integration to email, remove it and add
a new one.

### Rate limits and digests

A burst of alerts should not flood a channel, and nothing should be lost when it is held back.
Two limits cap how often notifications go out, and anything over them is **coalesced into a
digest**: one message that carries every held notification in full.

- **The contact point's limit.** `delivery.rateLimit` is `{"count": 30, "intervalSeconds": 60}`
  for at most 30 notifications per minute to **each** integration of the contact point (count 1
  to 1000, interval 1 to 3600 seconds). Without it there is no limit.
- **The host limit.** The operator can cap every organisation's notifications to one destination
  host (for example a chat provider's webhook host), whatever contact point sends them. None is set
  until the operator sets one.

The window is a sliding one: with 30 per minute, the 31st notification within any 60 seconds is
held, and it goes out as soon as one of the 30 is a minute old. Held notifications of one
integration collect in **one digest** that is sent when a token is free: its title is
`Digest: 15 notifications`, its text says why (`15 notifications held by a rate limit, from … to
… UTC.`), then each notification in order, numbered `[1/15]`, `[2/15]` and so on, with its own
title and text. A webhook receives every alert of the digest in `alerts`, with
`notificationReason` `digest`. While a digest waits, later notifications to the same integration
join it rather than overtake it.

**A digest leaves out what you were told since.** When it is built, it drops each alert that a later message of the
same group told to the same integration, for example because a more severe alert joined the group. If nothing is left,
no digest is sent. Whenever it is not certain that you were told, the alert stays, so a digest can repeat one:

- If you use your own text template, only a later message with a single alert counts, so a digest can repeat an alert
  that you were already told about.
- A later message with more than 10 alerts does not count, because the default texts name the first 10 and only count
  the rest. A push counts only with a single alert, and a webhook always, as its body lists every alert.
- After a change of the contact point, only messages from after the change count: the earlier ones may have gone
  to another address.

If you change the contact point while a digest is being retried or held, the new address gets the digest without the
alerts that the old address was already told about.

One paused rule holds the whole digest. In [some cases](#when-a-notification-is-sent) a digest and a single message still
arrive in either order.

**Nothing is cut.** A digest that would be too large for its integration (a webhook's
`maxAlerts`, Slack's ten sections, the message size limits) carries as many notifications as fit
whole, and the rest follow in the next digest. A single notification that does not fit even alone
is sent on its own, as it would have been without the limit.

**A digest that the receiver refuses is sent once more, in a short form.** A receiver can refuse a digest for its content or its
size (HTTP 400, 413 or 422, or a mail server's 552 or 554). One value in it, or a body that is too long, would then cost the news of
every group in it. So you get one short message instead: why the full one was refused, a link to the alerts, and a line for
each group with how many of its alerts fire and have ended, the alert's name, its severity and the values of the group's labels:

```text
Digest: 3 notifications (short)
The receiver refused the full digest (receiver answered HTTP 413), so this is a short one. Details: https://dash.example.test/alerting

[1] 3 firing, 1 ended: HighLatency SEV3 eu-west-1 checkout
```

- It has no annotations, no other labels, and never your own text template. In names, a character that isn't a letter, a digit, a
  space or one of `-_./:()%` is shown as `?`, because it may be what the receiver refused. Long names are cut.
- A webhook also gets the alerts, each with its status, fingerprint, times, link, `alertname` and `severity`: at most 140, the ended
  ones first, and never more than `maxAlerts`. The rest is counted in `truncatedAlerts`. Other integrations get the counts only, so in a group
  of several alerts you see that one ended, but not which.
- It takes one token of the rate limit, so a later message waits for one token more. If the receiver refuses it too,
  nothing more is sent. The contact point's card then shows two failed messages, otherwise one failed and one sent.
- It leaves out a group that has newer news, so it does not say that an alert fires after its end was told. If that newer message
  then fails, or no longer names an alert because it is muted by then, you are not told of that alert until the
  group's repeat. A message that is sent while the short one is under way can still arrive before it.
- A pause of a rule holds it as it holds a digest, but only the rules of the groups that are still in it. After the resume it can take 30
  seconds more to go out.
- If an alert ended and fired again within one digest that lists more than 140 ended alerts to a webhook, the end can be in the list and
  the new start only be counted. A receiver that closes alerts by `fingerprint` then shows it as closed until the group's next message.
- A digest with a group that [pages the owning team](#page-the-owning-team) is not sent again: it fails, and so does everything in it.
  A digest of a single notification fails as that notification would.

If your receiver limits the size of a request, set the webhook's `maxAlerts`: a digest then carries only as many notifications as fit,
and the rest follow in the next one.

**Retries count too.** Every attempt takes a token, retries and resends included, so a receiver
never gets more than the limit; a retry may wait for a token, and a notification that cannot be
sent within its delivery lifetime still ends `expired`.

**Email digest mode.** An email integration can collect low-severity notifications into a
scheduled digest instead of sending each one:

```json
{"uid": "mail", "kind": "email", "settings": {"host": "smtp.example.test", "from": "alerts@example.test",
  "to": ["ops@example.test"], "digest": {"severities": ["SEV4", "SEV5"], "intervalSeconds": 3600}}}
```

A notification whose alerts all carry one of the listed `severity` values (1 to 16 of them) waits
for the next digest, sent `intervalSeconds` (60 to 86400) after the first one collected; any other
notification is mailed at once. A digest mail (`Digest: 2 notifications`, `2 notifications
collected for this digest, …`) does not reply to an earlier message, and its HTML part has a
heading per notification.

**In the history.** A held notification has an attempt row `coalesced` with the reason
`rate_limit`, `schedule` (digest mode), `host_unknown` (the destination host was not yet known:
it is sent as a digest at once, under the host limit) or `digest_split` (it moves to the next
digest), naming the digest's job. The row stays when the digest left the notification out, because a later message told it,
and also when no digest was sent for that reason. The digest's own attempts are those of an ordinary
notification. A rule's notifications list (`…/rules/{uid}/notifications`) lists the alert under
the digest that carried it.

**Pending cluster upgrade.** Limits and digest mode take effect only once every server of the
installation runs a release that obeys them. Until then they are stored but not enforced:
`limitsState` on the contact point and `rateLimits.state` in the alerting status read
`pending_upgrade` (or `deactivated` if an older server joined later), and the fallback contact
point is told (`rate_limits_inactive`) when that lasts.

### Is a contact point working

A contact point's page has a **Health** card, and the list a **Health** column:

> ◉ Some tries failed
> Last hour: 1 sent, 2 failed tries
> Last 7 d: 1 sent · 0 failed

This is one message that Slack turned away twice (429) and then took. The last hour counts **tries**,
so it has two failed ones. The last 7 days count **messages**, each once when it is finished, so it
has one sent and none failed.

| Tag | Meaning |
|---|---|
| Last message failed | the last message to an integration failed for good. The list names the kind when the others are fine: "Last message failed: Slack" |
| Every try failed | tries failed in the last hour and nothing arrived; the messages may still be retried |
| Some tries failed | tries failed in the last hour, and others arrived |
| No message was sent | nothing arrived in the last hour, and no message got as far as the receiver: the redaction rules could not be read or applied, or it ran out of time first. It may still be retried |
| Some messages not sent | the same for some messages, while others arrived |
| Healthy | everything in the last hour arrived |
| Nothing sent in the last hour | there was nothing to send |

The first that applies is shown. A message that waits for a saved secret that can't be read, or for an
OAuth2 token, is not in the last hour: it shows once it has failed. The card names every kind whose last message failed, unless all of
them did. When messages failed, the line of the last 7 days ends with the
latest failure ("5 failed (latest: Slack 429 at 08:02)"), and the next line says why. For the first
week of a contact point, or after the upgrade that brought these counts, it starts "Since ‹day and
time›".

**What counts.** A message to three integrations counts three. Test sends are not counted. Neither is
a message of a paused rule that ran out of time while it was held: nothing was wrong with the contact
point. A message that a newer one replaced (PagerDuty, incident.io, Jira) does not count either, unless a try of
it had failed and no newer one arrived: then it is 1 failed. A message that was refused for its content and
then sent again without what it took over is 1 failed, and the new message counts as its own.

**What clears "Last message failed".** The next message that arrives, or 7 days. A passed test does
not: it shows that the test arrived, not that an alert did. "Last" is the last to finish: an older
message that runs out of retries after a newer one arrived sets it too. Disabling the integration
hides it.

### When a contact point is refused

The [Health card](#is-a-contact-point-working) of a contact point says why its latest message failed.
Through the API, reading a contact point (`GET …/contact-points/{uid}`) shows its **health** over the last hour,
the same health the alerting status shows (`healthy`, `degraded`, `failing` or `unknown`, with how
many notifications were delivered and failed), and, when the latest one was refused before it
reached your receiver, why
([contact points API](../server/contact-points.md#health)):

| `health.reason` | Meaning | What to do |
|---|---|---|
| `scheme` | the URL is `http` and only `https` is allowed | use an `https` URL |
| `host` | only listed hosts may receive notifications, and this one is not listed | ask the operator to allow the host |
| `denied_cidr` | the host is at an address the rules block, usually a private one | use a public address, or ask the operator to open that private range to your organisation. Some ranges, such as the server's own cluster, can never be opened |
| `redirect` | the receiver answered with a redirect, which is never followed | use the final URL |
| `mode` | the operator has turned all outbound notifications off | ask the operator |

A refused notification is not retried. After fixing the URL, a [test send](#test-sends) confirms
it; the reason clears with the next delivery. The reason never shows the URL or the address, which
are secret.

### What a webhook receives

Every request has `Content-Type: application/json`, `User-Agent: pulsus-dash/<version>` and an
`Idempotency-Key` that is the same on every retry. The body is compatible with the version 4 webhook
format that existing alert receivers read
([`webhook-v4.schema.json`](../../wire/schemas/webhook-v4.schema.json)). Here it is wrapped for
reading; on the wire it is one line:

```json
{"version":"4","groupKey":"341f3fc022e9ef2bd920e959481fdc7f1a4a5265be81e7d29b7a36e35bd5a316",
 "truncatedAlerts":1,"status":"firing","receiver":"SRE pager",
 "groupLabels":{"alertname":"HighLatency"},
 "commonLabels":{"alertname":"HighLatency","team":"sre"},
 "commonAnnotations":{"summary":"p99 latency above 500 ms"},
 "externalURL":"https://dash.example.test",
 "alerts":[
  {"status":"firing","labels":{"alertname":"HighLatency","instance":"a","team":"sre"},
   "annotations":{"summary":"p99 latency above 500 ms"},
   "startsAt":"2026-12-03T12:00:00Z","endsAt":"0001-01-01T00:00:00Z",
   "generatorURL":"https://dash.example.test/alerting/rules/high-latency",
   "fingerprint":"00000000000000a1"},
  {"status":"firing","labels":{"alertname":"HighLatency","instance":"b","team":"sre"},
   "annotations":{"summary":"p99 latency above 500 ms"},
   "startsAt":"2026-12-03T12:05:00Z","endsAt":"0001-01-01T00:00:00Z",
   "generatorURL":"https://dash.example.test/alerting/rules/high-latency",
   "fingerprint":"00000000000000b2"}],
 "idempotencyKey":"0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
 "notificationReason":"first","title":"","message":""}
```

This is the test suite's golden body (`server/internal/notify/webhook/testdata/firing.json`).

| Field | Meaning |
|---|---|
| `groupKey` | a keyed hash that is stable for one group of alerts, so you can group by it. It never contains label names or values |
| `status` | `firing` or `resolved`; each alert has its own `status` too |
| `receiver` | the contact point's name |
| `externalURL` | the address users open PulsusIX at (`server.public_url`) |
| `alerts[]` | firing alerts first, then by start time; `endsAt` is `0001-01-01T00:00:00Z` while an alert fires |
| `fingerprint` | 16 hex digits identifying the alert instance |
| `new` | `true` on a firing alert that no delivered message to this integration carried before; absent otherwise, or when not known |
| `truncatedAlerts` | how many alerts were left out by `maxAlerts` or the 4 MiB body limit |
| `idempotencyKey` | the same value as the `Idempotency-Key` header, without quotes |
| `notificationReason` | why this notification was sent |
| `title`, `message` | the rendered title and text ([notification templates](#notification-templates)); the golden body above renders none, so both are empty. A body queued before an upgrade to schema 15 has neither |

To verify a signed request, recompute the HMAC over the exact bytes received and compare it in
constant time; reject timestamps far from your clock and drop repeated idempotency keys
([example](../server/webhook.md#the-request)).

## Silences

While a **silence** lasts, nobody is told about the alerts that it covers. Use one for planned work, or when a fault is known and somebody is on it. It can begin now, begin later, or repeat every
night, week or month. A silence always has a reason and an end.

Anybody with the role Responder or higher may silence alerts, and may change or end the silence of somebody else. Everybody else sees the silences, without the
buttons. [The API](../api/silences.md) does all of it too.

### Silence an alert

1. Press the crossed-out bell at the end of the alert's row in **Alerts › History**, or **Silence** on the alert's own page. For all alerts of a rule, press the crossed-out bell at the end of its line in
   **Alerts › Rules**, or **Silence** on the rule's page.
2. Choose **how long**: 30 minutes, an hour, until the morning (the next eight o'clock that is three hours away or more), or **Another time**: any start and end, also every day, week or month.
3. Say **why**. Everybody who sees the silence reads it.
4. Press **Silence until …**. The button says when it ends.

At the start every line under **What** is ticked, which is this alert and no other. **Untick a line and the silence covers all that are like it**: without the host, for example,
all alerts of the rule in that region. The number below says at once how many alerts that is now, and lists them. With no line ticked it is every alert.

Below the number stands what it can't tell: rules that nobody can judge now, messages that are on their way and still arrive, alerts that another silence mutes already.

### Plan work ahead

1. Open **Alerts › Silences** and press **New silence**.
2. Under **What** choose rules, folders, boards, or values of the labels that alerts have now. The search looks through all of them, and offers *all that start with* what you type. What you have chosen stands on
   top, joined by **and**: an alert must fit all of it. Press **is** to turn it into **is not**; a value that is left out is struck through.
3. Under **When** set the start, the end, and whether it **repeats**. Or use the week: press on a free place, drag the blue block to another day or time, drag its lower edge for the end. The arrow keys move the block too, with Shift
   its end. The grey blocks are the other silences.
4. **It mutes** shows what fires now and would be muted. For work ahead that is often nothing, which is fine.
5. Say why and save.

Of a silence that repeats on several weekdays all days move together, and a press on a free place moves the nearest one there. Above the button stands when it would begin at once.

Times are in your time zone, which stands above the week. A silence that repeats keeps the zone in which it was made: when that isn't yours, the list and the form say so.

### See, change and end silences

**Alerts › Silences** shows what is **muted now** with the time left and a bar from its start to its end, what is **coming up**, what is **repeating**, and what has **ended**, each with who made it.

| To | Do |
|---|---|
| go on for longer | **+30 min** or **+1 hour**, counted from its end |
| stop it | **End now**. Of a repeating one: **Only this time**, or **For good** |
| call off one that is to come | the cross at the end of its line |
| change it | the pencil. The start of one that has begun stays |
| make another one like it | the two sheets, or **Make again** at one that has ended |

**While anything is silenced, every page says so in its header**, with a crossed-out bell and the number of silences; it leads to the list. In the last quarter of an hour of a silence whose alerts still fire it says that too, with
**+1 hour** beside it; in a narrow window only the bell and the number are left, or the time when a silence is about to end, and pointing at them shows the rest. **Silences unknown** means that the silences can't be read just now: some alerts may be silenced all the same. **as of 13:03** beside the number means that it is from then. In a narrow window a **?** beside the number, or alone, stands for both: something about the silences isn't known. The forms say so too.

**What goes on.** The alert is evaluated as before. It stays in the lists and on the charts, and its history and incidents go on. Alerts that [an inhibition rule](#routing-notifications) holds back because of a silenced one stay held back:
the fault is still there.

**What you hear:**

| The alert | You hear |
|---|---|
| begins and ends in the silence | nothing |
| begins in it, and still fires at its end | the alert, with its true start, within seconds |
| was told before, and still fires at the end | it again (`unmuted`), also when the next reminder isn't due yet |
| was told before, and ends in the silence | its end, so an on-call incident closes |
| was told before, and changes between Firing, NoData and Error | nothing until the silence is over, then the new state |
| isn't covered | what you always do, also when it is in one group with one that is |

A message that was decided just before the silence still arrives.

**What a silence can cover:** single alerts, rules, folders, boards, alerts with certain labels, or everything. When several of these are given, an alert must fit all of them. In doubt an alert is sent:

- An alert without a label isn't covered by a condition on that label. So a silence of one server doesn't cover the NoData alert of the whole rule. The preview says so.
- A rule that is moved out of a silenced folder is told about again within 5 minutes.
- Messages about [alerting itself](#when-alerting-itself-fails), the heartbeat and test sends are never silenced.

**A silence that covers a lot** is asked about once more, with the number of alerts and rules, before it is saved: everything, 25 rules or more, half of the rules that aren't paused, or 50 alerts that fire now.
It is asked again when it covers more by the time you save. When you silence by a label, the form also names the rules whose query gives nothing while all is well: nobody can say yet which alerts they will have. They count too when you say only what is *not* to be silenced.

**Limits:** 30 days without a break; a repeating silence for at most a year ahead, and each time of it for at most 7 days. A repeating silence keeps its local time when the clocks change.

**Ending.** End only tonight's window of a repeating silence, or all of it. What somebody has ended doesn't start again by itself or by a later change before its planned end. A silence that is over can't be
opened again: make a new one.

Every silence, change and end is in the audit log, with who did it and why.

## Notification templates

Every notification carries a rendered **title** and **text**. The webhook sends them as `title`
and `message`; Slack uses them as the message's text and body, email as the subject and the
plain-text body (with an HTML body from its own default). By default the title reads `● Firing (2): Checkout error rate · critical` (or
`✓ Resolved: …`). When one notification covers several rules, it names one of them and counts the
others: `● Firing (3): Checkout error rate + 2 more · critical`. That is the rule whose alert is new to
the receiver, else the one that started first. This does not depend on how the route groups alerts.
For example, when `Disk full` fires and `API errors` joins its group later, the receiver gets:

| Message | Title |
|---|---|
| `Disk full` fires | `● Firing (1): Disk full` |
| `API errors` joins | `● Firing (2): API errors (new) + 1 more` |
| the repeat | `● Firing (2): Disk full + 1 more` |
| both have resolved | `✓ Resolved: Disk full + 1 more` |

In the second message the line of the new alert starts with `New`. An alert is new until a message that
carried it was delivered to that integration: if the second message fails, the next one that arrives says
`(new)`. A rule that already fires keeps its name in the title when another instance of it starts
firing; that instance's line is marked. Webhook receivers get `"new": true` on each new alert.

The resolved message has the name of the first message and of the repeats. (One exception: if you rename a rule while it fires, the resolved message uses the new name, unless
the route groups by `alertname`.) A push opens the alert its title names, and chat, email,
PagerDuty, incident.io and Jira messages list that alert first, then any other new one. A paused rule's alert does not give a message its name
while another rule fires.
The text starts with the RCA card when there is one (the causal sentence, impact, `⊕` probable origin and the change), then up to ten alerts with their state glyph
(`●` firing, `⊘` NoData, `✖` Error, `✓` resolved), summary, start and end times and a link into the
Alert Lens for the alert's window, then `… and N more`.

**Your own templates.** A contact point can override the title, the text or both with Go template
syntax over the notification: `.Status`, `.Alerts` (each with `.Labels`, `.Annotations`,
`.StartsAt`, `.EndsAt`, `.Fingerprint`, `.New`), `.GroupLabels`, `.CommonLabels`, `.CommonAnnotations`,
`.FiringCount`, `.NewCount`, `.AlertName` (the name in the default title), `.RCA` and more, with functions such as `toUpper`, `join`, `date`, `tz`,
`truncate` and `lensLink`, and the defaults as building blocks (`{{ template "pulsus.alert" . }}`).
The full list is in [templates](../server/templates.md#the-language). For example:

```json
"templates": {
  "title": "{{ .CommonLabels.team }}: {{ .AlertName }} ({{ .FiringCount }})",
  "text": "{{ range .Alerts.Firing }}{{ .Labels.instance }} since {{ .StartsAt | date \"15:04 MST\" }}\n{{ end }}"
}
```

- `.GroupLabels.alertname` is empty unless the route groups by `alertname`; use `.AlertName` for a
  title that always names a rule. Templates you saved earlier are not changed.
- Templates cannot read the clock, files, the network or anything outside the notification; a
  template that tries (`now`, `env`, …) is refused when you save it.
- Each template is checked at save on a sample notification; one that does not parse or fails is
  refused with the member's message key, and one that runs too long or builds too much
  (`contact.templates.text.budget`) too.
- **Preview** (`POST /api/dash/v1/alerting/templates/preview`) shows the title, text, email HTML,
  a 160-character SMS cut and the [push](#push-notifications) for a sample notification, masked by your redaction policy, and lists
  each template's error with its line and column. It uses your [template library](#template-library),
  and can try a draft entry.
- If a saved template fails when a notification is sent (it can depend on the data), that
  notification uses the default for that part, and the delivery history records the reason
  (`template_fallback`, for example `exec` or `steps`). A notification is never lost to a template.
- Every value a template prints, and each finished title and text, passes your redaction policy:
  a template cannot reveal a masked value, even by building it from pieces.
- The title is at most 250 characters and the text 256 KiB; longer results are cut with `…`.
- A notification is rendered once: a retry sends the same bytes even if you change the templates
  meanwhile.
- **Test sends** start the title and the text with `[TEST] `, whatever your templates and redaction
  policy do. If the marker cannot be kept (a policy that rewrites it into something too long), the
  test fails with reason `redaction_failed` instead of sending an unmarked notification.

### Template library

Write a piece of template once and use it from every contact point: the organisation's **template
library** holds named templates that any title or text override calls with
`{{ template "name" . }}`.

**Create an entry.** `POST /api/dash/v1/alerting/notification-templates` with a name and a body.
The body can define more templates of its own with `define`; each defined name is callable too:

```json
{"name": "footer",
 "body": "{{ define \"footer\" }}— {{ .CommonLabels.team }} on-call{{ end }}{{ define \"footer.short\" }}— {{ .CommonLabels.team }}{{ end }}"}
```

The answer carries an `ETag` such as `"0193f0a0-0000-7000-8000-00000000abcd.1"`: send it as
`If-Match` to save (`PUT …/notification-templates/footer` with `{"body": …}`) or delete the entry.
The `etag` member of the list, of a read and of a conflict's `current` is the same text, so you
can send it back as `If-Match` unchanged. Saving the body it already has changes nothing (`changed: false`); a tag that is no longer current
answers 409 with the entry as it is now (`current`). Deleting an entry and creating it again gives
it a new tag, so an old tag never matches by accident.

**Call it from an override.**

```json
"templates": {"text": "{{ template \"pulsus.text\" . }}\n{{ template \"footer\" . }}"}
```

The library template runs exactly as if it were written in the override: in Slack it is chat
markup, every value passes your redaction policy, and it shares the override's time and size
budget. When you save the contact point, every name it calls must exist in the defaults, the
library or the override itself, even in a branch the sample notification never reaches.

**Names.** Letters, digits, `.`, `_` and `-`, up to 100 characters, starting with a letter or digit. The
names of the default templates, anything starting `pulsus.`, `override.` or `defaults/`, and
`html` are reserved. No two entries may define the same name. An organisation has at most 100
entries, each up to 64 KiB and 512 KiB in all.

**In use.** A save or delete that would break something is refused with 409 `template_in_use` and
the list of what would break (`hint.refs`: contact point uids and entry names). For example,
deleting `footer` while a contact point calls it, removing a `define` another entry calls, or
adding an entry that defines a name a contact point defines for itself. Reading an entry
(`GET …/notification-templates/footer`) shows what calls it under `usedBy`, and what it calls under
`calls`.

**Preview a draft.** Add `library` to a template preview to try an entry before you save it:

```json
{"kind": "slack", "templates": {"text": "{{ template \"footer\" . }}"},
 "library": {"name": "footer", "body": "{{ define \"footer\" }}— {{ .CommonLabels.team }} 🔔{{ end }}"}}
```

The draft replaces the saved entry of that name (or is added) for this preview only. If the draft
would be refused at save, the preview lists each problem as an error with `"template": "library"`
(with its line and column for a syntax error) and renders with your saved library instead.

**When an entry is missing at send time** (for example an older server still running during an
upgrade), the part that calls it falls back to the default and the delivery history records
`template_fallback` `exec`; the notification is still sent.

### Links in messages

The links in a message open [the page of the alert](#the-page-of-an-alert) in PulsusIX, on any device, also when
you have never opened it there before.

- **Open in Alert Lens** (Slack, email), **Chart** (Teams, PagerDuty), the links of incident.io and Jira and the link of a push open the
  alert that the message was about. When a paused rule was resumed, or messages are damped, a message can be about an
  alert that has begun again since: the link then opens the one that fires now. They hold after the alert has ended, after it fired again, and after
  the rule was changed or deleted. In a digest each link opens its own alert.
- **More than one alert began in the minute of this link** can follow a push, whose link has room for whole minutes only.
  The alerts of that minute are listed: choose one.
- **The alert of this link wasn't found** means that it is older than the history that is kept, or that you
  don't have access to its rule. The page doesn't say which. It shows what else you can see of the rule at that time.
- **The alert of this link could not be read**: **Retry**, or **Open the rule**.
- **Rule** (Teams, PagerDuty) opens the rule at the usual time range, and so does the link of a webhook's
  `generatorURL`. **This alert rule can’t be opened** means that it was deleted, or that you don't have
  access to it.
- The link of a test push, or of a push about the alerting pipeline itself, opens the rule list.
- If the organisation has several tenants, the page opens in the tenant that the rule queries, or in your
  default one if you don't have that tenant.

Links in messages that you received earlier work in the same way.

### Push notifications

A push to a phone or a browser has room for one short line, so its message is composed for you
(there is no push template). The [push integration](#push) sends it; the template preview shows
the push of the sample notification (`outputs.push`).

A push is at most **178 characters**:

```text
● Fi…cal · 2.1%…est · ⊕ payments-api pod checkout-7f9 · Δ deploy 4512 (config: retry budget 0) · Chec…pi. https://dash.example.test/a/checkout-errors/00000000000000a1/hjamc.hjap9
```

- **What it shows**, in this order: the title, then from the RCA card the impact, `⊕` the probable
  origin, `Δ` the change and the causal sentence, separated by ` · `, then a link. Without an RCA
  card it is the title and the link, for example
  `● Firing (2): Checkout error rate · critical https://dash.example.test/a/…`.
- **What is cut first.** Every part keeps at least 8 characters. The room left goes first to the
  origin, then the change, the impact, the sentence and last the title. A part that does not fit
  keeps its beginning and its end around `…` (`deploy 4512 (c…etry budget 0)`), so both a service
  name's prefix and an ID's tail stay readable. The link is never cut.
- **Where the link goes.** It opens [the alert's own page](#the-page-of-an-alert). An old push still opens the
  alert it was about, even after that resolved and fired again. Opening it
  needs access to the rule ([links in messages](#links-in-messages)).
- **Masking.** Every part is masked by your redaction policy before it is measured. If your policy
  would change the link itself (for example a rule that masks your server's host name or a rule
  uid), the push is not sent and the delivery records `push link could not be preserved`
  (`redaction_failed` for a test); a link that cannot be built at all records `push link
  unavailable`.
- **Test sends** start with `[TEST] ` and link the alert rules page, as do the pipeline's own
  meta-alerts: they are not about one alert.

## Redaction: what is masked

Before a notification body is stored or sent, every string in it that comes from your rules, your
data or the contact point passes your organisation's redaction policy: label and annotation names
and values, group and common labels and annotations, the receiver name, the external URL, the
notification reason and each alert's `generatorURL`. Only the masked body is ever stored or sent.

The policy has two parts. The **built-in floor** always applies and cannot be turned off:

| What | Becomes |
|---|---|
| the whole value of a label or annotation named `password`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `authorization`, `cookie`, `session`, `private_key`, `ssn`, `credit_card` or `card_number` (any case) | `[redacted]` |
| access keys and tokens (for example `AKIA…`, `ghp_…`, `xoxb-…`, `pulsus_sa_…`, JWTs, PEM private keys), and random-looking values assigned to `password=`, `token:` and similar | `[redacted-secret]` |
| card numbers (with a valid check digit) | `[redacted-card]` |
| IBANs (with a valid check) | `[redacted-iban]` |
| any e-mail address inside a value (or a label name) | `[redacted-email]` |
| phone numbers written with `+` and a country code (on unless your organisation turns it off) | `[redacted-phone]` |

Your organisation's **redaction policy** adds to it: protected label and annotation names whose
whole value is masked (for example `customer_id`), IP addresses (off by default), and your own
patterns, each with its own mask such as `[redacted-customer-ref]`. An administrator edits it
through `GET` and `PUT /api/dash/v1/redaction-policy` and can try it on sample values with
`POST /api/dash/v1/redaction-policy/test` before saving; every change is audited. A saved policy
applies to every notification rendered after it, on every replica; a notification already
rendered is sent as it was. The document, its limits and the API are described in
[Redaction policy](../server/redaction.md); a page for it in the app is coming.

If two label names mask to the same text, the second is kept as `<name>#2`, then `#3`, so nothing
is silently dropped. Values PulsusIX generates itself are never masked: `version`, the statuses,
fingerprints, times, counts, `idempotencyKey` and `groupKey`.

Redaction fails closed. If the saved policy cannot be used (for example it was edited by hand into
something this version cannot read) or cannot be applied, the notification ends **failed** with
`redaction policy failed`, and nothing is sent. If the policy cannot be read for a moment, the
notification waits and is retried (`redaction policy unavailable`), still sending nothing until it
can be redacted. Both show in the contact point's health.

Secrets in contact points (the webhook URL, secret headers, passwords, tokens, the signing secret,
OAuth2 client secrets, client certificates and keys)
are write-only: a read returns only whether one is set and, for values of 16 characters or more,
the last four characters (never for a [Teams](#microsoft-teams) URL, which ends in its signature;
[secret store](../server/secrets.md#wire-contract)). To change one, send
`{"value": "…"}`; to remove it, send `null`; leave it out or send back what you read to keep it.
Saving a contact point exactly as you read it changes nothing. A secret where the settings do not
use one (for example a token with basic authentication) is refused rather than stored.

## Alert state and history

### The History page

**Alerts › History** lists what alerted in the time range of the header, newest first. It needs
`alert.rule.read`, and shows the alerts of the rules you can read, deleted rules too.

One row is one alert from when it began to fire, had **no data** or got an **error**, until that
ended. If a firing alert loses its data source and fires again afterwards, that is three rows: an
acknowledgement belongs to one of them. A failing data source moves every alert of its rules to
Error, so an outage lists one Error row per alert, and a firing one after it.

| A row says | Which means |
|---|---|
| **● Firing**, **⊘ No data**, **✖ Error**, lit | it is so now; the colour is the severity's, strongest at SEV1 |
| **✓ Resolved 12:11** | it ended by itself. Nothing else is called resolved |
| **Data stopped**, **Became No data**, **Became Error**, **Rule paused**, **Rule deleted**, **Back to pending** | what ended it. You find these under **Interrupted**. **Data stopped** is a firing alert whose data was gone [for an hour](#missing-data): what it opened outside is still open |
| **Before 17 Nov 2026**, **over 3 d** | it began before the history that is kept |
| **Acknowledged** | when somebody acknowledged this very alert; a dash when nobody did |

In a narrow window each alert is a few lines instead of a row with columns, and **When** is left out.

The labels that tell a rule's alerts apart come first; **2 more** shows the rest. **When** shows where the alert lies in the
range. A click on a row, or Enter, opens [the alert's own page](#the-page-of-an-alert).

- **Filters**: the state, the severity it had when it began, a rule, labels (is, is not) and a text in
  titles and label values (`/` goes to the search). They are in the address, so a link or a reload
  keeps them. A search without a match goes back in steps and says how far it looked: **Keep
  searching** goes on to the next match. A rule or a shorter range is faster.
- **It follows by itself** while the range ends now, within 5 s. While you have scrolled down or use
  the list, new alerts wait behind **3 new alerts · Show**; no row moves under your eyes. An alert
  that no longer matches the filters stays, greyed out, until you leave; **Was firing** says what it
  was when last seen.
- **What it doesn't know, it says.** *Alerting did not run 02:00–05:00* stands where those hours are:
  alerts may be missing there (an outage within an hour isn't seen). **Alerting has not run since …**
  means that all you see is as of then. *1 rule is overdue for a check, so its alerts may be
  missing* means that the others run and this one doesn't. *No alerts from … to …* is said only when nothing is
  unknown.
- The crossed-out bell at the end of a running alert [silences it](#silence-an-alert), when your role may.
- **Share** at the end of a row copies a link to that alert ([sharing](#share-an-alert)). **Share view** beside the
  search copies one to the list as you see it: its filters, and its times as fixed times.
- **Keyboard**: ↑ ↓ Home End move from row to row, Enter opens one, → goes to its Silence and its Share and ← back, Space shows
  all its labels, and Back brings you to the row you left.

### The page of an alert

It says, from the top:

- **What it is**: firing and for how long, or what ended it. It is green only when the alert ended by
  itself; any other end is named, and **See what followed** opens the alert that came of it. Below that the
  value when it began, the rule's condition then, its summary and runbook as they are now, and the labels.
  **Older** and **Newer** are the alerts of the same series. **It alerted again at 12:43**, at the top, means that this one is
  over and a newer one came after it: **Open that alert** leads there.
- **Acknowledge** (and **Undo**) while it runs. When the alert has changed since the page was read, nothing is
  acknowledged and the page says so. It needs `alert.ack`. **Silence** beside it [silences this alert](#silence-an-alert).
- **Its chart**: what the rule queried, by the version it had when the alert began, with the time of the
  alert, its series set off, and when messages reached people. The page opens with the whole alert in view;
  zoom or pick another range as anywhere, and **Whole alert** brings it back.
- **What happened**: pending, firing, acknowledged, silenced, flapping, and its end, to the second.
- **Notifications**: every message that told somebody of this alert, and what became of it. *Replaced by a
  newer message* and *the receiver changed* are no failures: the message wasn't needed any more. *Sent for the
  alert since 11:40* means that people know this alert by an earlier start: the rule was paused and resumed,
  or its messages are damped. *Last told at 10:00, before the rule was paused* means that nobody was told
  again. *Waiting: the rule is paused* is sent after the rule goes on, or never. *It isn't known whether it
  arrived* means that the connection was lost while it was sent, or that the receiver didn't answer in time: it
  may be there all the same, and sometimes nothing had been sent yet. It says so also when a newer message replaced it afterwards. The newest 20 are listed; **Show older** brings
  the rest. *No notification names this alert* doesn't prove that nobody knows: a message can leave alerts out.
- **Charts and rule**: the panels the rule is linked to, on boards you can open, and the rule itself.

A running alert goes on by itself.

### Share an alert

**Share**, on the page of an alert and on each row of the History page, copies a link to that alert and says **Copied**.
Both copy the same link.

- It opens that very alert with the whole of it in view, tomorrow too, after it has fired again, and after the
  rule was renamed or deleted.
- It holds no title, label or value, only which alert it is. A colleague who opens it needs access to the rule; without
  it they learn nothing.
- When the browser refuses to copy, as on a page without https, the link is shown, selected: copy it by hand.
- An alert older than the history that is kept says so. A link to one that began before the kept history stops
  working once the alert is over.

### Through the API

Every read needs `alert.rule.read`
([alert state and history API](../server/alert-history-api.md)).

- **Current alerts.** `GET /api/dash/v1/alerting/instances` lists the alerts of the organisation's
  live rules: each alert's state, since when, its flags (`acked`, `silenced`, `maintenance`,
  `flapping`, `stale`), its data status, its last value and evaluation, and its labels. By default
  it shows every state but **normal**; filter by rule, by state, and by label (`labels=env=prod`
  or `labels=env!=prod`). An alert has an opaque `instance` id, stable for the rule; one alert,
  with the last notification sent for it, is `GET …/rules/{uid}/instances/{instance}`.
- **History.** `GET …/rules/{uid}/history` lists a rule's state changes and flag changes, newest
  first, over a window (the last 24 hours unless `from` and `to` are given, at most 400 days), for
  the whole rule or one alert, with a summary on the first page: how many times it **fired**
  (entered firing), how many times it started **flapping**, how many firing episodes were
  **acked** and the mean time to acknowledge (**MTTA**, below), and its last evaluation. History
  stays readable after a rule is deleted. It is kept 13 months by default; an administrator can
  choose 3, 6, 13, 25 or 37 months for the organisation (`PUT /api/dash/v1/retention/alert_history`).
  A shorter choice hides older history at once. A longer one keeps history from then on: history
  that had already expired is not restored.
- **Evaluation health.** The hourly counts of each rule's evaluations, errors, late and missed
  ticks (behind the alerting status and the rule's evaluation health) are kept 30 days by default;
  an administrator can choose 90 days for the organisation
  (`PUT /api/dash/v1/retention/eval_health` with `{"class": 90}`), and back to 30 the same way.
- **What was sent.** `GET …/rules/{uid}/notifications` lists, for each alert, every notification
  that actually carried it: sent as firing or resolved, through which contact point and
  integration, and the outcome (`retrying`, `delivered`, `failed` or `expired`) with the number of
  attempts. An alert dropped by an integration's `maxAlerts` or by the body size limit is not
  listed for that notification. Test sends are never listed. The attempts of one notification are
  `GET …/alerting/jobs/{job}/attempts`.

Pages are cut by an opaque `nextCursor`: follow it until there is none (a page can be short when a
label filter matches few alerts). After a pause, an alert shows **paused** from the rule's next
evaluation; after a resume, the first evaluation decides its state again.

### The state at a past time

`GET /api/dash/v1/alerting/state-at?t=<ms>` answers which alerts were open at a moment in the past
and how they looked then: every alert that was not **normal** at `t`, with its state and since
when, its timers, flags, data status and labels as they were, and whether it was acked then and by
whom. Add `rule=<uid>` (up to 50) to look at some rules only. The answer needs `alert.rule.read`.
The replay view in the app is not built yet.

Some things are as of `t` and some are not:

- **As they were.** The state, since when, the timers, the flags, the data status, the labels and
  the ack are read from what the evaluator wrote at or before `t`. A rule deleted after `t` still
  shows; a rule created after `t`, or deleted before it, does not.
- **The rule as it was.** The severity is the rule's at `t`, and you see a rule only if you could
  read it as it was at `t` (its team then).
- **Not shown.** The value and the last evaluation are not kept for every tick, so a past state has
  none.

**Why a moment can be refused.** Replay never guesses. When the stored history cannot show a
moment for certain, the answer is `422` with a reason, and nothing else:

| Reason | What it means |
|---|---|
| `alerts.stateAt.outOfRetention` | The moment is older than the history kept allows: the alert history (13 months by default) and the evaluation health (30 days by default, 90 days with that choice). `hint.oldest` is the oldest moment you can ask for now. |
| `beforeCoverage` | The moment is less than 48 hours after this version started recording what replay needs (after the upgrade, or for a new organisation). |
| `evaluatorGap` | Alerting did not evaluate for more than 21 hours around that moment (an outage, or an older version leading). |
| `ruleGap` | A rule you asked about was not evaluated for more than 21 hours around that moment: it was deleted and restored, it was stuck, or it runs less often than about every 21 hours. Leave it out with `rule=` to see the others. |
| `olderRelease` | An alert's state then was written by an older version, which did not record everything replay needs. A day after the upgrade, every open alert has been recorded again. |
| `alerts.stateAt.tooBroad` | The rules have too many history rows around that moment; name fewer rules. |

### Acknowledging an alert

Acknowledging says "someone is on it". `POST …/rules/{uid}/instances/{instance}/ack` acks one
alert, `…/unack` removes the ack; both need `alert.ack` and take no body, and answer the alert as
it now is. Only a **firing**, **nodata** or **error** alert can be acked (anything else is `409`).
Acking an alert that is already acked, or unacking one that is not, changes nothing.

**An ack lasts one episode.** An episode is one run of an alert in one state. When the alert
changes state (it resolves, fires again, or goes from firing to error), the ack no longer
applies: the new episode is not acked and can be acked again. So an ack never hides a later
problem.

Every ack and unack is recorded: a flag change in the alert's history with who did it, and an
entry in the audit log. Notifications are not affected: an ack does not stop or start a
notification. Every open alert view sees an ack within a second through the
[live alert feed](../server/alert-feed.md).

**MTTA** in a rule's history summary is the mean time from an episode's start to its first ack,
over the firing episodes that started in the window and were acked before its end; an unack and a
later ack do not move the first ack. It is absent when nothing was acked.

**Masking is for display only.** Labels, annotations, the rule title, contact point names and
attempt reasons are masked by the organisation's [redaction policy](#redaction-what-is-masked)
before they are shown, and the label filters compare the masks. Masking hides values on screen; it
does not stop someone who can read the rule from inferring a masked value, for example from the
order alerts are listed in or by trying values against the filter.

## Alerts on panels

A board shows the alert rules linked to each of its panels (#526): a badge and a list on every
panel, and on the chart, where it has a time axis, the alert lanes with their ⚠/✓ marks; on lines and bars also the alert
lines, the firing tint and the problem series ([on the chart](#on-the-chart)).

- **The badge.** A panel with linked rules has a badge in its header: the worst rule's state and,
  with more than one rule, their count, for example **● Firing 2**. Firing is coloured by the worst
  firing rule's severity (SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch); Error and NoData are
  grey; the other states are muted. **≠** means a link's query has changed since the rule was
  linked. The states, worst first: Firing, Error, NoData, Pending, Firing·Silenced, In maintenance,
  Paused, Normal. A rule whose last evaluation found no data shows NoData instead of Pending or Normal.
- **The list.** Press the badge, or choose **Alerts (n)** in the panel menu, to list every rule
  linked to the panel: its state, title, severity, condition (`⚠ SEV2 > 1.5 s · 5m`: above 1.5
  seconds for 5 minutes, in the panel's unit) and its link (**In sync**, **Not checked**, or what
  changed). **Edit** opens the rule on the panel ([below](#making-an-alert-on-a-panel));
  **Open rule** opens the rule page; **Compare** and **Re-sync…** open the link's window when the
  query changed ([drift, Compare and Re-sync](#drift-compare-and-re-sync)); **Detach** removes the link to this panel after asking (the rule keeps running, and its
  other links stay; see [who may detach](#who-may-add-edit-and-detach-rules)). A rule managed from
  its source says "This rule is managed from its source and can't be detached here."; without the
  right to edit the rule or the board the row says so. **History** lists the rule's alerts over the board's time
  range; with several rules, the one on top lists those of all of them. To silence an alert, use [the API](#silences) so far.
- **The Inspector.** Inspecting a panel shows the same rows in its **Alerts** section.
- **Refresh.** The board reads the rules once for the whole board and again every 15 seconds, and
  at once with **Refresh now**. A refresh or a zoom in keeps the alerts on screen while they are read again; another time range shows them once they are read. If the read fails, every badge and row is removed, an open list says
  **Alerts unavailable** and the board says **Alerts could not be loaded.**; the chart's lines,
  lanes and tint go too, and the plot takes its full height again. They return with the next read
  that succeeds. Rules you may not read are never shown.

### On the chart

**Which alerts a chart marks.** Those of the rules that are **linked to that panel** and that you may read: a rule
that was made on the panel or pinned to it. A rule that only asks the same query isn't marked on a board, so a chart
without a mark doesn't say that nothing alerted. [The History page](#the-history-page) has every alert, and
[Query](#alerts-in-query) marks the rules that ask the query on screen. To have a rule on a panel, pin it there.

A panel whose chart has a time axis draws its linked rules on it, apart from the panel's own display thresholds
(which stay dashed). Nothing is drawn while
the board is in **Edit** mode; full screen shows the same as the panel.

| Kind of chart | What it shows of its rules |
|---|---|
| Line | everything below |
| Bars (over time) | the same, with one exception: bars of several series are stacked, so the axis has their sum, which no condition compares. Then there is no alert line, and the chips stand at the top. With one series, or one isolated in the legend, the line is there at every range: a bar is one step of the query, or the highest of a few. Bars that count log lines have no line |
| Bar chart (by category) | the alert line across the bars at its value, and its chip where the bars leave room for it (without room there is the line alone). The line is there when a bar shows one value that its series had: the last, first, lowest or highest of the range. The first, lowest and highest needn't be the present one, so a bar can cross the line though nothing fires now. It has no time axis, so it can't show when an alert was raised: the badge says what fires now, and **History** has the rest. When its bars are means, sums or counts over the range there is no line, as the condition compares single values |
| Heatmap, state timeline | the lanes and the ⚠/✓ marks, in rows of their own under the plot, so that they hide no cell: a click on a cell, its tooltip and a selection work to the last row. There is no alert line and no chip, as these axes don't show the value that a condition compares: the badge leads to the rules. On a heatmap the firing tint lies behind the cells, seen where a cell is empty; a state timeline has none, as its rows have the same colours. A very low panel keeps its room for the cells and shows no lanes and no marks, also when you come to it from an alert: then the line over the board and the badge say what there is, and full screen shows the marks |
| Stat, gauge, bar gauge, bullet, pie, table, histogram, logs, map | the badge in the header, with its list and **History** |

- **Alert lines.** A threshold rule is a solid line at its value on the left axis, in its severity's
  colour (SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch), with a small notch at the plot's right
  edge; a range rule draws a line at each bound. A value off the axis draws no line, and the axis is
  never widened to show it. With more than three such rules only the lines of those that fire now are drawn (at most three), and
  the line of a chip while you point at it. At most 8 rules have a line and a chip; **+n more** under the last chip lists the
  rest.
- **The chip.** Each rule has one chip at the right edge, for example `⚠ SEV2 > 1.5 s · 5m`: at its
  line, or at the edge its value is off with **↑** or **↓** (a range around the whole plot shows
  **↑↓** at the top). Chips that would overlap are moved down. Pressing a chip opens the panel's
  alert list at that rule. Chips take at most half the height of the plot, and a very narrow chart has none; the lines
  stay, and the badge leads to every rule.
- **Range areas and the firing tint.** A range rule's inside (or its two outside sides) is shaded in
  its severity's colour behind the series. Each interval when a rule was firing tints the plot
  behind the series, in the worst firing severity's colour; the series keep their colours over it.
- **Alert lanes.** Under the plot, one 4 px lane per rule shows its history in the board's window:
  Firing solid, Firing·Silenced paler with 🔇, In maintenance paler with a top edge and 🛠, Pending
  hatched grey, NoData and Error hatched, Unknown dotted. Three rules have a lane each; from four
  rules the fourth lane, labelled **+n**, shows the worst state of all the others at each moment.
  ⚠, a badge in the severity's colour, marks each start of firing and ✓ each resolution, along the bottom of the plot (on a heatmap and a state timeline under it). Cues and marks
  too close together are grouped (`🔇3 🛠1`), never dropped: a chart with hundreds of alerts shows at most 16 marks, each for all
  that lie there.
- **From a mark to its alert.** Press a span (a little under it counts too), its ⚠ or its ✓: the
  [alert's page](#the-page-of-an-alert) opens. When several alerts lie there, choose one from the list (↑ ↓, Enter,
  Esc); a long list ends with **All in History**. A pending or unknown time opens the panel's rules. A finger reaches a little
  further than a mouse, over all lanes at once; a tap higher in the plot is the chart's as ever. Dragging the chart zooms and pans as ever, also when it begins on a
  mark. *The history has no alert at this time* can follow a mark at the edge of the history that is kept.
- **From an alert to its chart.** On an alert's page, **Charts and rule** opens the board at the alert's time, goes to
  the panel (and opens its section) and marks the alert there with a bracket. A line over the board names the
  alert, leads back to it, and closes with **×**. **Back** returns to the alert as well.
- **Details.** Hovering a lane span or a mark shows in the chart's tooltip a line such as "checkout p99 · Firing · since 12:40 · 3
  firing" ("12:22–12:31" when it ended, "already firing at 12:00" when it started before the
  window; a time on another day has its date). A ⚠ says "Firing 12:22–12:31" of an alert that is over, "Firing since
  12:40" of one that fires, and "Began to fire 12:22" when its end isn't known. Then follow "Press for the alert", and "History incomplete" when the history was cut short.
- **Problem series.** The series a firing, silenced or in-maintenance rule found a problem on are
  drawn again over the others, and lead their ties in the legend with a ⚠ (only when the rule's
  series can be told apart; never while a series is selected or hovered).
- **Keyboard.** The lanes are one tab stop, **Alert timeline**: ←/→ move through a lane's spans in
  time, ↑/↓ move between lanes, **Enter** opens the alert of the span, or the choice (**Esc**
  returns to the same span); at a pending or unknown span it opens the rules at that rule. **Esc** clears. A screen reader reads each span, for example "checkout
  p99, Firing, since 12:40, 3 firing".

## Alerts in Query

The PromQL and LogQL pages draw the alert rules that cover the query they show (#647, ALR-040), as a board panel draws
its linked rules ([on the chart](#on-the-chart)), on a line, bars, a heatmap and a state timeline: each what its kind
shows there. Under a line, ⚠ stands before each problem series in the table. A bar chart by category and a pie have the badge
and its list without marks; a stat shows neither.

- **Which rules.** A rule covers the query when one of its queries (any of A to D) is the same
  query: the same language and exactly the same text, byte for byte. The rule must query the tenant
  you are in; a rule without a tenant queries the organisation's first tenant. Every covered rule
  you may read is shown, however many; rules you may not read never are. Nothing compares
  variables (`{service="$service"}` does not cover `{service="checkout"}`, so **Open in Query**
  from a board panel with variables shows no rule), the rate chip, or label filters, and an
  expression such as `A / B` is never the page's query.
- **The line or the note.** The alert line is drawn only when the rule's threshold compares the
  query you see. When it compares another of the rule's queries (an error ratio `C = A / B` whose A
  you are looking at), the rule keeps its lane, tint and marks but draws no line, and its lane and
  list row say **Threshold on query C** (or **Threshold on another query of this rule**). No query
  text of the rule is shown.
- **The badge and the list.** The badge sits in the Result toolbar after **Rank by** (on Query ›
  LogQL, in a row above a metric chart). Pressing it lists the covering rules: state, title,
  severity, condition chip in the chart's unit, **Matches ref B** when your query is the rule's B
  rather than its A, the note above, **Open rule** and **History**. A lane span or a mark opens its alert, as on a board; a chart chip opens the list at
  its rule; **Esc** closes it and returns to where you were.
- **Only for the result on screen.** Typing in the editor reads nothing. While a run is pending
  (another query, the same query again, or a new time range), or after it failed and the old chart
  is still shown, every alert band, line, lane and badge is hidden at once; they come back when the
  new result arrives; choosing another kind of chart can run the query again. A stat and the 3D view read and show none.
- **Refresh.** The rules are read once per query and window and again every 15 seconds. If a read
  fails, everything is removed and the toolbar shows **Alerts unavailable** (its tooltip says they
  return with the next read that succeeds).

### Making an alert on a panel

- **Add alert…** in the panel menu opens the panel's alert window: the panel's chart on the left
  and the rule on the right. The rule starts as the panel: every query (A, B, C = `A / B` …) at the
  panel's step, the board's variables as they are set now (a value, values, or **All**) and the
  board's filters, with a threshold just above the largest value the panel shows (rounded to two
  significant digits) on its expression, else its first query. The title is the panel's as you see it: where that has a
  variable, "Errors of checkout", or "Errors of All". It keeps that name, whatever is picked later. The owner
  team is the one you last used in this browser. The chip at the top names the board, the panel,
  the queries and the board version the alert links to; when you edit a rule it also says the
  link's state, with **Compare** and **Re-sync…** when it drifted.
- **All of a variable.** If All means [the values in the list](boards.md#what-all-means), the window says what the alert watches:
  - "Watches every value of Pod, new ones too. Its number can differ from the panel's." So a pod that starts tomorrow is watched
    as well. Tick **Only today's 12 values** to keep to those that are listed now.
  - "Watches the 12 values of Pod there are now. New ones aren't watched." This is the only way where a query of the panel uses the
    variable otherwise than as `label=~"$pod"`: every value of the label would mean something else there.

  With more than 200 values in the list the first is the only way, and where it isn't possible **Add alert…** and **Promote** are
  refused: pick some values. They are refused too while the list has no value.
- **A text field above the board.** The alert keeps [the text](boards.md#text-variables) that stands in it now, and the window says which: "Search: watches the text
  “timeout”. What is typed later isn't watched." An empty field: "Search: watches with an empty text." The **Variables** of the
  window list it too, `q = “timeout”`, or `q matches “a|b”` for a regular expression, also when you edit the rule later, and so
  does the rule's own page, over its queries. **Promote** says the same.
- **Create alert** in the Inspector of a board point opens the same window on the series you
  inspected: its query (B, say, when B drew it), a threshold over that series' values, its
  `entity_id` as an **Entity** chip and **Only this series**, which adds its labels to the filters
  after the board's (20 filters at most).
- **Promote thresholds to alerts…** (on a panel with display thresholds) lists each step: its
  state, the rule it makes ("CPU · failing above 95 %") and its severity (Failing SEV1, Degraded
  SEV2, Watch SEV4). Every step but Watch is checked. Choose the query (on a panel with more than
  one), **For** (5m) and the owner team, then **Create alerts (n)**: all of them are made, or none.
  Thresholds in percent are promoted as the values that they are of the panel's Min and Max, since a rule compares values; without
  both the entry is off and says so. The [thresholds of single tiles](boards.md#thresholds) aren't offered.
- **Edit** in a panel's list (or in the Inspector's Alerts) opens the rule in the same window.
  **Save rule** (Mod+S) saves the next version with its links unchanged; **Esc** or **Cancel**
  closes it and drops your changes without asking.

An alert links to the saved board: while the panel has unsaved changes, **Add alert…**, **Promote**
and the Inspector's **Create alert** say "Save the board first: an alert links to a saved panel".
A log list has no values to alert on (use a LogQL metric query), and a panel whose variables are
still loading waits for them. Saving the alert never changes the board.

**When the answer is lost.** If saving gets no answer (the network dropped, the server failed),
the window says "No answer yet. Your changes are held until it is known." and keeps your changes,
read only. **Retry** sends exactly the same thing again: if the first attempt was saved, the
server answers with that alert instead of making a second one. **Stop retrying** gives up. After 23
hours, or if your computer's clock jumps, or if a retry is refused, the window says "We couldn't
confirm whether this alert was saved.": **Check alerts** opens the rules list filtered by the
title in a new tab, and **Discard and start over** returns to the alert as it opened. If the alert
was saved but you can no longer see it (your access changed), the window says "Saved, but you no
longer have access to view it". A reload forgets a save whose answer was lost: check the rules
list.

### The backtest on the chart

The alert window's chart is the rule's **backtest**: the rule's condition query over the last 1, 7
or 30 days (7 by default, ending when you opened the window), and what the rule would have done.
It runs once the rule has an owner team (it reads as that team), and the alert line shows once the
condition has a value.

- **The chart.** A line or bars panel keeps its own look (style, unit, axes, display thresholds).
  Any other kind (a stat, a gauge, a heatmap, a table…) is shown as a line in the panel's colours
  and unit, captioned **Backtest shown over time**: those views have no value axis over time to
  carry the alert line. While the backtest loads you see the panel's own chart. A window too long
  for the rule's interval (more than 50 000 steps; 30 days at 30 s) cannot be chosen. With more
  than 500 series, the first 500 are simulated, and the chart says so.
- **While it loads.** "Running the backtest… 12 of 29" counts the pieces read; 7 days can take some
  seconds. No figure shows before the last piece is in. Changing the query or closing the window
  stops the reading.
- **How exact it is.** The rule itself reads raw samples; a backtest reads a longer history, which
  the data source may answer from averages. That can hide a short peak, and it can also add a
  firing. 1 d and 7 d are read in short pieces, and one recent hour is checked against raw data: if
  it differs, the chart says "Simulated on averaged data: the rule itself can fire more or less often
  than shown." No note is no proof: that hour can be quiet, or its check can fail. 30 d is the least
  exact, and always says "Over 30 days this may use averaged data…".
- **The alert line.** The rule's threshold is a solid line in its severity's colour with a chip at
  the right ("⚠ SEV2 > 1.8 s · 5m"); a range has two lines and a band between them. Drag the notch
  at the right end to move it; it moves in steps of a hundredth of the axis's range. Or focus the
  notch (Tab) and press ↑ or ↓: each press moves it by exactly 1 % of the axis's range, Shift by
  10 %. Esc during a drag puts it back. Letting go (or each key) sets the threshold in the drawer, so
  **Save rule** saves it and **Esc** drops it. The axis never moves with the line.
- **The lanes.** Under the chart, **Fired** shows when the saved rule actually fired in the window
  (Unknown hatched; "The rule's firing history could not be read" if it cannot be read), and
  **Would fire** when it would have fired at the line's value, hatched, with ⚠ at each start. A
  screen reader reads them as the table "Alert lane".
- **The figures.** In the drawer: **Would have fired · 12** (in the severity's colour), **Matched
  incidents · 2/2**, **Pages / month · 3.4** and **Median lead · 4m**. A figure that cannot be known
  shows "—": matched incidents and lead time while there is no incident history ("No incident
  history to match against"), and pages while the routing is still being read.
- **While you drag.** The figures and lanes follow the line without asking the server again: only
  a change of the query, its interval or filters, or the window reads again; the threshold, For,
  keep firing, severity, routing and notifications are simulated in the browser. Until the result
  for the value you are on is ready, the figures and lanes are dimmed ("updating"); they never show
  another value's numbers as current. A screen reader hears the new figures once, half a second
  after you stop.
- **Switching rules.** When the panel has linked rules, **Rule** in the drawer lists them (and New
  alert). With unsaved changes it asks "Discard changes to ‹title›?" (**Keep editing**,
  **Discard and switch**).
- **When it cannot run.** "The backtest could not run" (the read or the simulation failed: Save
  still works). A piece that takes over 10 s, or that a busy data source refuses, is asked for once
  more; the second time the message says which it was, and **Retry** reads only what is missing.
  A rule whose query is that slow still runs (the rule itself may take up to 30 s); only its backtest
  doesn't.
  Also "The query answered no series in this window", and for anomaly and composite
  rules "No backtest for this condition yet". An SLO burn rule also waits for the history before
  its window ([SLO burn in the backtest](#slo-burn-in-the-backtest)).

#### SLO burn in the backtest

An SLO burn rule's first ticks in the window need the ratios before it: a `6h` long window at the
window's first tick averages the 6 hours before. So the backtest reads a **lead** before the
window as well, from the same query and on the same schedule, and the rule's burn windows run over
the lead and the window together, exactly as the evaluator's do over its buffer. The figures,
lanes and chart cover the window only; the chart shows the ratio series, with no alert line and
no handle (a burn rule has no threshold).

- **How much.** The lead is the smallest of 1h, 6h, 1d, 3d and 7d that covers the longest window
  and is at most 10 000 intervals; when none is, it is the longest window itself. The Page preset
  reads 6h, the Ticket preset 3d. It does not count towards the 50 000 steps of the window.
- **Editing the windows.** A change of a factor, the objective, a short window or a long window
  that the lead read already covers re-runs the backtest in the browser with no new read. A
  longer long window reads the lead again, once, after you stop typing for 0.4 s; the window
  itself is not read again. Until that read is in, the backtest says "Running the
  backtest…" rather than showing figures over too little history.
- **Series.** A series the lead read answers but the window does not is left out; a series with no
  lead starts its windows at the window's first tick, as a new series does on the evaluator.

**Promote** shows the same chart for the chosen query, with one line and one lane per checked step
("failing above 95 %"), each draggable on its own, and "would fire n×" beside each step.

**Drag to create.** On a board's line or bars panel with display thresholds, hover the chart (or
Tab to it) to see a hollow notch at the right end of each threshold. Drag it, or focus it and press
↑ or ↓, to move a dashed copy; let go or press Enter to be asked **Create alert at 1.7 s**, which
opens the alert window with a threshold at that value in the thresholds' direction. Esc or Cancel
drops it. The board itself is never changed. Where Add alert is refused (unsaved board, a log list,
variables loading), Create is disabled with the reason. Not in Edit mode.

**Limits.** At most 50 000 steps and 500 series per backtest. For a change or an SLO burn rule the 500
also apply to the history before the window: with many short-lived series, firings can be missing.
The chart then says "The first 500 series are simulated". Large backtests (over 500 000 series ×
steps) run in up to four background workers; the page then needs its normal security headers (a
copy of the data is kept per worker without them, using about twice the memory).

## Test sends

A test send of an integration sends a real notification marked as a test (`alertname` `TEST`,
`notificationReason` `test`, and a title and text that start with `[TEST] `: Slack's message and
the email's subject and the Teams card's title start with it too) through the same path as every notification, and answers within the
contact point's timeout with only the receiver's HTTP status (for email, the SMTP code), the kind of content it answered,
the answer's length, the latency and the result class (for example `timeout`, `tls`, or
`oauth2_token` when the webhook's OAuth2 token request failed), never the answer's text. A test the server's network rules refused says which rule
([below](#when-a-test-is-refused)). If the receiver has not answered by the timeout, the answer is `pending` with the
job id, and the test is never sent later than that. One test per integration runs at a time. The
route is `POST …/contact-points/{uid}/integrations/{integration}/test`
([contact points API](../server/contact-points.md#test-send)).

In the app, each integration has **Send test**. It tests what is saved, so with unsaved changes the
button is **Save and send test**. The answer is in words, with the status, the kind of answer and
its length under it:

| The answer | What to do |
|---|---|
| Sent, and it answered | look for the message marked TEST. Teams only accepts the card at this point: if none appears, see the flow's run history |
| Refused the credential (401, 403; SMTP 535) | replace the URL, token or password |
| The address no longer exists (404, 410) | create a new webhook and replace the URL |
| PagerDuty did not accept the event (400) | copy the integration key again and replace it |
| incident.io accepted it | look for the alert marked TEST on the source's page. If nobody was paged, check your alert route |
| incident.io refused it (402) | the incident.io account has no credits left: nobody is paged until that is fixed |
| Jira works | nothing: the test's ticket was made and closed |
| Jira did not take the ticket: a field is missing or not allowed | correct the field, or add it under **Extra fields** ([Jira](#jira)) |
| Jira could not move the ticket to its resolved status | check the status's name, the workflow and the account's permissions, and close the test's ticket in Jira |
| Jira refused the sign-in (401) | check the token, and with Jira Cloud its email: tokens expire |
| Jira did not allow it (403) | check the token's scopes, `read:jira-user` too, and what the account may do in the project |
| The test ticket is still open, or may be | look for a ticket marked TEST in Jira and close it |
| Limiting requests (429) | wait a minute |
| No answer within the timeout | it may still have arrived: look before you try again |
| This server blocks this address, only allows listed hosts, needs https, or sending is off | the operator's network rules refused it: [when a test is refused](#when-a-test-is-refused) |
| Could not be sent | the server had a fault, or runs an earlier release that does not name the [egress rule](../operations/alerting.md#egress-denied) |

"This tested the saved settings" means you changed the form while the test ran. "Someone saved" a
newer version means the test may have used theirs: **Reload** shows their version, and asks first if
you have unsaved changes.

### When a test is refused

The operator decides which addresses notifications may go to. When those rules refuse a test, nothing
is sent, the result class is `internal`, and `reason` names the rule. The host is that of the
integration's URL or mail server; for a webhook with OAuth2 it can also be that of the token URL:

| `reason` | What was blocked | What to do |
|---|---|---|
| `egress_address` | the host is at an address the rules block: usually a private one, such as `10.x` or `192.168.x` | use a public address, or ask the operator to allow it with `egress.exceptions` ([how](../operations/alerting.md#allowing-a-blocked-address)) |
| `egress_host` | only listed hosts may be used, and this one is not listed | ask the operator to add it to `egress.allow_hosts` |
| `egress_scheme` | the URL is `http` and must be `https`, also when it was accepted before | use an `https` URL |
| `egress_mode` | the operator has turned all outbound notifications off | ask the operator |

The answer never repeats your URL, and never says which address the host has or which range blocked
it. A real notification refused by the same rules
shows in the contact point's [health](#when-a-contact-point-is-refused).

## When alerting itself fails

Pulsus Dash watches its own alerting. If rules stop being evaluated, no server leads alerting, the
queue of alerts stops moving, or a contact point keeps failing, it tells your organisation's
**fallback contact point**. Mark one contact point as the fallback with `"isFallback": true` (one
per organisation; a second is refused with `fallback_taken`). Pick one that fails independently of
your usual one: another channel or another provider, so a broken Slack token cannot silence you.

| Alert (`pulsus_meta`) | Raised when | Resolves when |
|---|---|---|
| `rule_not_evaluating` | a rule (not paused) has gone 2 of its intervals without being evaluated | it is evaluated again, paused or deleted |
| `evaluation_stalled` | 10 or more rules, or half of 4 or more, are not evaluating, or no server leads alerting | every rule is evaluated and a server leads |
| `no_leader` | no server has led alerting for more than 30 seconds (your organisation is the installation's first) | a server leads again |
| `outbox_stalled` | alerts have waited more than a minute to be grouped into notifications | the queue moves again |
| `dispatch_stalled` | notifications have not been decided for 2 minutes | they are decided again |
| `integration_failing` | an integration of a contact point failed 3 notifications in a row, or fewer than half of its notifications in the last 15 minutes were delivered | it has been healthy for 10 minutes |
| `rate_limits_inactive` | your contact points have a [rate limit or email digest](#rate-limits-and-digests) that is not enforced: an older server joined (`deactivated`), or the upgrade has been pending for 10 minutes | every server obeys the limits again |
| `audit_copy_behind` | the [copy of the audit log](audit-log.md#the-copy-in-your-logs) has waited for more than an hour (your organisation is the installation's first) | nothing has waited that long |

A pipeline notification looks like any other: `alertname` `PipelineHealth`, the label
`pulsus_meta` with the kind, `severity` `critical` or `warning`, and labels naming what failed
(`rule_uid`; `contact_point` and `integration`; or `scope`). Details such as `why` (`consecutive`
or `ratio`) are annotations.

**Cadence.** Each integration of the fallback gets the first notification at once, then at most one
every 5 minutes while something changes, and a reminder every 4 hours while anything still fires.
Each notification carries everything current (at most 50 alerts; `truncated` in the common
annotations says how many more), resolutions included with their end time, and they arrive in
order. If one cannot be delivered, the next carries the same alerts again: nothing is lost. A
webhook with `maxAlerts` gets at most that many alerts per notification, the rest in the following
ones. An alert that resolves and fires again is sent as its resolution, then a new firing. If a
notification may have reached the receiver but its outcome was lost, the resolution is still sent
when the alert clears.

**No fallback.** Without a fallback, or with all its integrations disabled, nothing can be sent;
the alerting status shows why (`pipeline.blocked`) and every alert is sent once a fallback can
receive it. The fallback never receives an alert about itself: a dead fallback is caught by the
[heartbeat](#the-heartbeat-a-dead-mans-switch).

**Changing the fallback.** The new fallback gets a first notification with every active alert;
choosing the same fallback again later starts afresh too. A
notification already on its way to the old one may still arrive there; nothing new does.

The same alerts, and what each integration has received, are in the alerting status
(`GET /api/dash/v1/alerting/status`, its `pipeline` member).

### The heartbeat (a dead-man's switch)

Pipeline alerts need a working pipeline to reach you. The **heartbeat** covers the rest: while
alerting works end to end, a receiver outside Pulsus Dash gets a **Watchdog** notification about
every 52 seconds (never more than 60 s apart). When anything on the way stops (the server leading
alerting, the queue, the notification dispatcher, the database, the delivery workers), the
notifications stop, and the receiver raises its own alarm. Nothing pings the receiver except a
notification that went through every stage.

1. Create a check in an external dead-man's-switch service (a "cron" or "heartbeat" monitor) with a
   **period of 60 seconds and a grace of 2 minutes**. It gives you a URL that expects a ping.
2. Create a contact point with a webhook integration to that URL and `"isHeartbeat": true`. One
   per organisation (a second is refused with `heartbeat_taken`). It cannot also be the fallback
   (`contact.isHeartbeat.fallback`).

The heartbeat contact point receives only Watchdog notifications: `alertname` `Watchdog`, labels
`pulsus_system` `heartbeat` and `severity` `none`, always firing, with the `tick` and the `target`
time as annotations. Policies, silences and pauses never apply to it, and it never gets your
alerts. A PUT without `isHeartbeat` keeps the flag; `"isHeartbeat": false` clears it.

When the receiver alarms, alerting stopped somewhere for longer than about 2 minutes: see the
[runbook](../operations/alerting.md#heartbeat-runbook). If a heartbeat notification fails (for
example the receiver answers an error), the heartbeat contact point's integration counts as
failing like any other and the fallback is told (`integration_failing`); a heartbeat that could
not be sent in time is simply not sent, and shows only as the receiver's alarm.

The alerting status shows the heartbeat under `pipeline.heartbeat`: the contact point, whether it
can send, the last tick and enqueue, the next send, and `blocked` (`no_destination` when no
integration is enabled; `stale` when the last tick came too late to schedule). Your operators may
also run a **deployment heartbeat** for the whole installation (`pipeline.deploymentHeartbeat`); it
is the contact point `dash-deployment-heartbeat`, managed by the installation, and cannot be edited
here.

## Available now and coming

| Capability | Status |
|---|---|
| Rule store and API: create, read, save with versions, delete, list and search, links stored | available ([alert rules API](../server/alert-rules-api.md)) |
| Evaluation of `threshold` and `absence` rules on PromQL and LogQL, on one fenced leader with failover | available |
| States, [missing data](#missing-data) and failing queries, `for`, keep-firing, the Resolved hold, flapping and damping | available |
| Delivery engine and the generic webhook, with retries, idempotency keys, signing and redaction | available |
| Notifications: firing, NoData and Error alerts sent to the default contact point, one group per rule, 10 s / 5 min / 4 h, resolved notifications, no duplicate across failover | available ([when a notification is sent](#when-a-notification-is-sent)) |
| Notification policy tree: routing to contact points, label grouping, per-route timings, Try it | available, in the app and through the API ([where an alert goes](#where-an-alert-goes)) |
| Built-in redaction floor and the organisation's redaction policy (API; audited) | available ([redaction policy](../server/redaction.md)) |
| Contact points: the list, the editor with a form per kind, write-only secrets, health, test send, and what uses one before a delete | available ([setting up a contact point](#setting-up-a-contact-point), [API](../server/contact-points.md)) |
| Contact points: the counts of the last 7 days | available ([is a contact point working](#is-a-contact-point-working)) |
| Contact points: choosing and previewing a template | coming, [#766](https://github.com/digitalis-io/pulsus-dash/issues/766) |
| Pausing and resuming a rule | available ([pausing a rule](#pausing-a-rule)) |
| Notification templates: defaults with the RCA card, contact point title and text overrides, preview | available ([notification templates](#notification-templates)) |
| A shared template library | available ([template library](#template-library)) |
| The preview of a rule's notification for a backtested or past firing, in the rule editor | available ([preview a notification](#preview-a-notification)) |
| Push message and its compact Alert Lens link (shown in the template preview) | available ([push notifications](#push-notifications)) |
| Push notifications to phones and browsers (Web Push delivery, through the API) | available ([push](#push)) |
| The app's push subscription screen and service worker, ack from a push | coming, epic [#16](https://github.com/digitalis-io/pulsus-dash/issues/16) |
| Slack (incoming webhook) and email (SMTP relay) integrations | available ([Slack](#slack), [email](#email)) |
| Microsoft Teams (one-way, through a Workflows webhook) | available ([Microsoft Teams](#microsoft-teams)) |
| PagerDuty (Events API v2, one-way: trigger and resolve per alert group) | available ([PagerDuty](#pagerduty)) |
| incident.io (HTTP alert source, one-way: one alert per alert group) | available ([incident.io](#incidentio)) |
| Jira and Jira Service Management tickets (one-way: one ticket per alert group) | available ([Jira](#jira)) |
| ServiceNow Event Management, through the generic webhook | documented, untried ([ServiceNow events](#servicenow-events)) |
| ServiceNow incidents | coming, [#833](https://github.com/digitalis-io/pulsus-dash/issues/833) |
| Two-way sync with PagerDuty and incident.io (acknowledge and resolve from there) | coming (ALR-058) |
| Per-receiver rate limits, host limits and the email digest | available ([rate limits and digests](#rate-limits-and-digests)) |
| The Slack app (threads, buttons) and the Teams app (buttons) | designed (ALR-057), not yet scheduled |
| Webhook mTLS client certificates and OAuth2 client credentials | available ([client certificates](#client-certificates-mutual-tls), [OAuth2](#oauth2-client-credentials)) |
| A webhook proxy with destination pinning | coming, [#750](https://github.com/digitalis-io/pulsus-dash/issues/750) |
| Inhibition, a contact point's used-by and confirmed delete, YAML import and export of the policy (API) | available ([inhibition](#inhibition-one-root-cause-one-page), [importing a route block](#importing-a-route-block), [what uses a contact point](#what-uses-a-contact-point)) |
| The Routing page: the routes, what a change moves, Try it, import and export; what uses a contact point | available ([where an alert goes](#where-an-alert-goes), [what uses a contact point](#what-uses-a-contact-point)) |
| The alert history in the app: what alerted, with filters, live; a page per alert, a link to share, the links in messages that open it, and the way from a chart's marks to the alert and back | available ([the History page](#the-history-page), [the page of an alert](#the-page-of-an-alert), [share an alert](#share-an-alert)) |
| Alert state and history API: current alerts, history with its summary, what was sent per alert, attempts; the rule list's state and last evaluation | available ([alert state and history](#alert-state-and-history)) |
| Acknowledgement per episode, the live alert feed (API) and MTTA | available ([acknowledging an alert](#acknowledging-an-alert)) |
| Historical replay: the state of every alert at a past time (API) | available ([the state at a past time](#the-state-at-a-past-time)); the replay view in the app is coming |
| More history views in the app (rule history, per-instance grid, transition explorer) | coming, [#13](https://github.com/digitalis-io/pulsus-dash/issues/13) |
| Evaluation watchdog and pipeline meta-alerts to the fallback contact point | available ([when alerting itself fails](#when-alerting-itself-fails)) |
| Heartbeat (dead-man's switch), per organisation and for the deployment | available ([the heartbeat](#the-heartbeat-a-dead-mans-switch)) |
| The alert pack (self-alerts on leader and clock problems) | coming, [#659](https://github.com/digitalis-io/pulsus-dash/issues/659) |
| Backtest, on the chart and in the standalone editor, with its figures, alert line and lane | available ([on the chart](#the-backtest-on-the-chart), [in the editor](#the-backtest-in-the-editor)) |
| Incidents: alerts on one entity grouped into `INC-n`, feeding the backtest's recall and lead time | available ([incidents](#incidents)) |
| Incidents across related entities: probable origin and merging | available in the server ([origins, roles and merges](#origins-roles-and-merges)); the incident list and page in the app are not scheduled |
| Paging the owner of an incident's origin | the setting and its fallback ([page the owning team](#page-the-owning-team)); connecting owners to contact points is not planned ([#723](https://github.com/digitalis-io/pulsus-dash/issues/723)) |
| Link states, the Unlinked and Drifted filters, and the pin, drift and re-sync API | available ([link states](#link-states)) |
| Drift, Compare and Re-sync screens | available ([drift, Compare and Re-sync](#drift-compare-and-re-sync)) |
| SLO burn conditions: author, evaluate, notify | available ([SLO burn conditions](#slo-burn-conditions)) |
| The backtest of SLO burn rules on the chart | available ([SLO burn in the backtest](#slo-burn-in-the-backtest)) |
| Anomaly conditions, fan-out label checks | coming, [#525](https://github.com/digitalis-io/pulsus-dash/issues/525) |
| Linked rules on board panels: badge, list, menu, Inspector, detach | available ([alerts on panels](#alerts-on-panels)) |
| The alert lines, lanes, ⚠/✓ marks and firing tint on line and bars panels, the lanes and marks on heatmaps and state timelines, the problem series on line panels, the alert line on bar charts | available ([on the chart](#on-the-chart)) |
| The same in Query | available ([alerts in Query](#alerts-in-query)) |
| The same in 3D | coming |
| Authoring on the chart: Add alert, Create alert from the Inspector (boards and Query), Promote thresholds, Edit in the panel's window | available ([making an alert on a panel](#making-an-alert-on-a-panel)) |
| The backtest on the chart, the threshold handle, lanes, the rule switcher, drag to create, and the Re-sync figures | available ([the backtest on the chart](#the-backtest-on-the-chart)) |
| Drift, Compare and Re-sync on the chart | available ([drift, Compare and Re-sync](#drift-compare-and-re-sync)) |
| Rules list and the standalone rule editor: conditions, preview at the rule's step, labels, annotations, notifications, pin and detach | available ([writing a rule in the app](#writing-a-rule-in-the-app)) |
| Pin a rule as a new panel | available ([pin and detach](#pin-and-detach)) |
| Rule list filters: board, team, folder, kind, severity, with the owner team and board count | available ([finding rules](#finding-rules)) |
| Rules as code: export, the Rule as YAML card, the managed badge and lock | available ([rules as code](#rules-as-code)) |
| Importing rules from YAML, restoring a deleted rule | available ([importing rules](#importing-rules)) |
| Git sync, Terraform and Propose change | designed ([T11](../../designs/technical/T11-postgres-schema.md) §4.9), not yet scheduled |
| Who may add, edit and link rules | available, by role ([who may](#who-may-add-edit-and-detach-rules)); per team or folder is not built |
| Silences and planned work: from an alert or a rule, planned and repeating ones with the week, the list | available ([silences](#silences)) |
| Silences on the alerts themselves: in the history, on charts, in messages; from a board or a folder | being built |
| Quiet hours of a receiver | being built |
| Other rule kinds (entity templates, journey, composite), SLO objects and TraceQL rules | designed ([07](../../designs/product/07-alerting.md) §3.1), not yet scheduled |
