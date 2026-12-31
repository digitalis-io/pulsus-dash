# Silences

These examples use `$PULSUSIX`, `api`, `$NOW` and `$HOUR_AGO` from [Start here](start-here.md).

While a **silence** lasts, nobody is told about the alerts that it covers. The alerts themselves go on: they are in the lists, in the history and
in incidents as always. A silence always ends by itself. It can begin now, begin later, or come back every night.

| To | You need |
|---|---|
| read silences | `viewer` |
| preview, make, change, extend and end them, also those of others | `responder` |

## Silence one alert

Take an alert that fires, and say why and for how long:

```sh
api "$PULSUSIX/api/dash/v1/alerting/instances?state=firing" > firing.json
jq '.items[0] | {scope: {alerts: [{rule, instance}]}, schedule: {minutes: 120}, reason: "Disk is being swapped"}' firing.json > silence.json
api "$PULSUSIX/api/dash/v1/alerting/silences" -H 'Content-Type: application/json' --data-binary @silence.json > made.json
jq '{silence: (.silence | {uid, etag, state, window, muting}), onTheirWay}' made.json
```

```json
{
  "silence": {
    "uid": "m2k8d4x7w1q9z5",
    "etag": "1",
    "state": "active",
    "window": {"start": 1798362000000, "end": 1798369200000},
    "muting": 1
  },
  "onTheirWay": 0
}
```

- `muting` is how many alerts it covers now.
- Once you have the answer, no more messages are decided about these alerts. `onTheirWay` are messages that had been decided before: they still arrive.
  `null` means that so many wait that they couldn't be counted in time. The silence is saved all the same.
- An on-call incident that was open stays open. If the alert ends during the silence, its end is still sent. If it still fires when the silence is over,
  it is told again.

End it when you are done earlier:

```sh
SILENCE=$(jq -r .silence.uid made.json)
api -X POST "$PULSUSIX/api/dash/v1/alerting/silences/$SILENCE/end" -d '{"which": "all"}' | jq '{state, changed}'
```

```json
{"state": "ended", "changed": true}
```

You can send this again: a silence that is over stays so, and `changed` is `false`.

## What to silence

`scope` says it. **An alert must satisfy every part that you give.** In a part any entry will do, but all `conditions` must hold.

| Part | Covers |
|---|---|
| `"rules": ["k3v9x2m7q1p4z8"]` | all alerts of these rules |
| `"folders": ["shop"]` | the rules in these folders and below |
| `"boards": ["checkout"]` | the rules linked to panels of these boards |
| `"conditions": [{"label": "server", "op": "is", "values": ["db-1", "db-2"]}]` | alerts by their labels. `op` is `is`, `isNot` or `startsWith` |
| `"alerts": [{"rule": "…", "instance": "…"}]` | these alerts alone |
| `"everything": true` | all alerts. No other part can stand beside it |

- **In doubt an alert is sent.** One that lacks a label satisfies no condition on it, not even `isNot`. So a condition on `server` doesn't cover the
  alert that a rule sends when it gets no data at all: that one has no server.
- An empty scope is refused. It never means "everything".
- Folders and boards must be in Shared. What a folder holds is looked up each time: a rule that is moved into it is covered from then on.
- A label with values that are masked, such as an e-mail address, can't be used in a condition (`silence.label.masked`). Name the alerts instead.
  The same goes for `[redacted]` and the like as a value: [see below](#masked).

These are the labels that alerts have now, and the values of one of them, with the number of alerts:

```sh
api "$PULSUSIX/api/dash/v1/alerting/silences/labels" | jq -c '.items[]'
api "$PULSUSIX/api/dash/v1/alerting/silences/labels?name=job" | jq -c '.items[]'
```

```json
{"value": "alertname", "alerts": 1}
{"value": "job", "alerts": 1}
```

## Look before you save

A preview takes the same body, writes nothing and says what the silence would cover:

```sh
jq -n --argjson from "$((NOW + 86400000))" '{
  scope: {conditions: [{label: "job", op: "is", values: ["api"]}]},
  schedule: {from: $from, until: ($from + 4 * 3600000)},
  reason: "Database upgrade"
}' > upgrade.json
api "$PULSUSIX/api/dash/v1/alerting/silences/preview" -H 'Content-Type: application/json' --data-binary @upgrade.json > preview.json
jq '{covers, unsure: .unsure.count, confirmRules, windows, heldBack, warnings, alerts: [.items[] | {ruleTitle, labels}]}' preview.json
```

```json
{
  "covers": {"alerts": 1, "rules": 1, "firing": 1, "pending": 0, "nodata": 0, "error": 0},
  "unsure": 0,
  "confirmRules": 1,
  "windows": [{"start": 1798448400000, "end": 1798462800000}],
  "heldBack": 0,
  "warnings": [],
  "alerts": [{"ruleTitle": "Checkout errors", "labels": {"job": "api"}}]
}
```

- The counts are of now, also when the silence begins later. `alerts` are those that people would be told about; `pending` ones are extra. `items` has at most 100 of
  them, the counts are exact.
- `heldBack` are alerts that the silence doesn't cover but that [an inhibition rule](../server/alert-routing.md) holds back because of one that it does. They stay held back.

| Warning | It means |
|---|---|
| `nothingNow` | It covers no alert now. That is normal before planned work; otherwise look at your scope |
| `ruleLevelNotCovered` | A rule that gets no data, or fails, is still told about: its own alert lacks a label that you ask for |
| `unsureRules` | Of some rules nobody can say now whether it covers them, see below |
| `otherRules` | It may also cover alerts of rules that you may not read. They are in none of the counts |
| `broad` | It covers a lot. You have to confirm it, see below |
| `overlaps` | Another silence covers some of these alerts already |

**Rules that can't be judged now.** Your condition is on the label `server`, and a rule looks for something that isn't there while all is well: errors, say, or full disks. Its query gives nothing now, so
nobody knows which servers its alerts will name. When it fires, the silence may cover it. With `isNot` that is nearly every such rule. `unsure` says how many there are, and `rules` in it names the first 100:

```sh
jq -c '.unsure | {count, rules: [.rules[] | {uid, title}]}' preview.json
```

```json
{"count": 0, "rules": []}
```

They aren't in `covers.rules`. With `is` or `startsWith` you have named what is covered, so nothing more is asked of you. With `isNot` alone you have only named what isn't: then these rules count as covered, and you confirm them
too. If you don't mean them, name your rules, folders or boards beside the condition. Rules whose series are there, healthy or not, are always judged. The
answer to a save has `unsure` too.

**Confirm the count.** Send the preview's `confirmRules`: the rules that it covers, and with `isNot` alone those that can't be judged too. If there are more by now, the silence is refused with 409 and the reason
`silence.confirm`, and `hint` has the present numbers (`confirmRules`, `unsure` of them, and `alerts`):

```sh
SILENCE="upgrade-$(date +%s)"
jq --arg uid "$SILENCE" --slurpfile p preview.json '. + {uid: $uid, confirmRules: $p[0].confirmRules}' upgrade.json > confirmed.json
api "$PULSUSIX/api/dash/v1/alerting/silences" -H 'Content-Type: application/json' --data-binary @confirmed.json | jq '.silence | {uid, state, window}'
```

```json
{"uid": "upgrade-1798362000", "state": "planned", "window": {"start": 1798448400000, "end": 1798462800000}}
```

A **broad** silence is always refused without `confirmRules`. Broad is: everything; 25 rules or more; half of the rules that aren't paused, from three on; or 50 alerts that fire now. Rules that can't be judged count only with `isNot` alone, as above.

**Choose a `uid`** as here (up to 40 lower case letters, digits and `-`), and you can send the request again when you got no answer: 409 with the reason `silence.uid.taken`
says that it is there.

## When

`schedule` has one of three forms:

| Form | Meaning |
|---|---|
| `{"minutes": 120}` | from now, for two hours. By the server's clock, so yours may be wrong |
| `{"from": 1798448400000, "until": 1798462800000}` | from one time until another. Without `from`, from now |
| `{"repeat": {…}}` | every night, week or month, at local times of a zone |

Every Sunday night from two to four, for the next 90 days:

```sh
jq -n '{
  scope: {conditions: [{label: "job", op: "is", values: ["api"]}]},
  schedule: {repeat: {zone: "Europe/London", unit: "week", every: 1, weekdays: ["sun"],
    start: "02:00", end: "04:00", firstDay: (now | strftime("%Y-%m-%d")), lastDay: (now + 90 * 86400 | strftime("%Y-%m-%d"))}},
  reason: "Weekly backup"
}' > weekly.json
api "$PULSUSIX/api/dash/v1/alerting/silences" -H 'Content-Type: application/json' --data-binary @weekly.json > weekly-made.json
jq '.silence | {state, window, last}' weekly-made.json
```

```json
{"state": "planned", "window": {"start": 1798941600000, "end": 1798948800000}, "last": 1806199200000}
```

- `window` is the present or next time that it holds, and `last` the end of the last one.
- `unit` is `day`, `week` with `weekdays`, or `month` with `"monthDay": 15`, `"monthDay": "last"` or `"nth": {"week": 2, "weekday": "tue"}`. `every: 2` is every other one.
- An `end` before the `start` is on the next day. `endDay` says how many days later it ends, up to 6. A whole day is `00:00` to `24:00`.
- **Limits:** 30 days without a break, 7 days for each time of a repeating one, and a year ahead. Then make a new one.

## List, change, extend

```sh
api "$PULSUSIX/api/dash/v1/alerting/silences" | jq -c '.items[] | {uid, state, reason, by: .createdBy.name, last}'
```

```json
{"uid": "upgrade-1798362000", "state": "planned", "reason": "Database upgrade", "by": "guide", "last": 1798462800000}
```

- You get those that aren't over, the soonest to end first. `state=active` are those that hold messages back now; `state=ended` are the past ones. `rule=…` are those that
  cover a rule. For more there is a `nextCursor`.
- `refs` has the titles of the rules, folders and boards in the scope, and the labels of its alerts. `missing` means that it was deleted or isn't in Shared any more: it covers nothing then. Or you may not read it.
- `unreadable` is a silence that this release of the server can't read. It covers nothing: end it and make it again.

Extend one by an hour, counted from its present end:

```sh
api -X POST "$PULSUSIX/api/dash/v1/alerting/silences/$SILENCE/extend" -d '{"minutes": 60}' | jq '{etag, window}'
```

```json
{"etag": "2", "window": {"start": 1798448400000, "end": 1798466400000}}
```

Sent twice, it is an hour more. Send `If-Match` too if you may have to repeat it. Of a repeating silence change `lastDay` instead.

To change anything else, read the silence, and send `scope`, `schedule` and `reason` with `PUT` and `If-Match`, [as with a board](boards.md#change-a-board):

```sh
WEEKLY="$PULSUSIX/api/dash/v1/alerting/silences/$(jq -r .silence.uid weekly-made.json)"
api "$WEEKLY" > weekly-now.json
jq '{scope, schedule, reason} | .schedule.repeat.end = "05:00"' weekly-now.json > weekly-new.json
api -X PUT "$WEEKLY" -H "If-Match: $(jq .etag weekly-now.json)" -H 'Content-Type: application/json' --data-binary @weekly-new.json | jq '{changed, window: .silence.window}'
```

```json
{"changed": true, "window": {"start": 1798941600000, "end": 1798952400000}}
```

- When it holds now, it keeps its start and gets the new end. What you leave out of the scope or time is told about again within seconds.
- When it holds now and you move it to begin later, it ends now and begins again then. But times less than 15 minutes apart are one: moved to begin in 10 minutes, it goes on without a break. To stop it, end it.
- A new scope or schedule of a broad silence needs `confirmRules` again.
- A silence that is over can't be changed (`silence.ended`): make a new one from its `scope`.

<a id="masked"></a>**When the scope shows `[redacted]`:** the label has been masked since the silence was made. The silence still goes by the real value, but nobody sees it here. You can change the reason and the time: send the whole `scope` as you
read it. Any other change of the scope, and a new silence made from it, is refused with `silence.label.masked`, because `isNot "[redacted]"` would cover just what was left out. To change the scope, or to make a new
silence, put the alerts, rules or places that you mean in place of the condition, and look at a preview: without the condition the silence covers more.

End a repeating silence for tonight only with `{"which": "window"}`: it comes back next time. No later change makes it start again tonight. End all of it, and the planned one, like this:

```sh
for s in "$WEEKLY" "$PULSUSIX/api/dash/v1/alerting/silences/$SILENCE"; do
  api -X POST "$s/end" -d '{"which": "all"}' | jq -c '{state, changed}'
done
```

```json
{"state": "ended", "changed": true}
{"state": "ended", "changed": true}
```

## In a deployment script

Make the silence before, end it after, and let its end be the safety net when the script dies:

```sh
DEPLOY="deploy-$(date +%s)-1"
jq -n --arg uid "$DEPLOY" '{uid: $uid, scope: {conditions: [{label: "job", op: "is", values: ["api"]}]},
  schedule: {minutes: 30}, reason: "Deployment of the API", confirmRules: 5}' |
  api "$PULSUSIX/api/dash/v1/alerting/silences" -H 'Content-Type: application/json' --data-binary @- > /dev/null
# … deploy …
api -X POST "$PULSUSIX/api/dash/v1/alerting/silences/$DEPLOY/end" -d '{"which": "all"}' | jq .state
```

```json
"ended"
```

With `confirmRules: 5` the script stops when the condition covers more than five rules one day. Rules without a series now don't stop it, because the condition is an `is`.

**If you manage silences as code:** use `from` and `until`, which come back as you sent them; `minutes` comes back as the `from` and `until` that it stood for. Give your own `uid`. There is no
delete: end all of it, and it is kept as `ended`. A `uid` can't be used again.

## Refusals

A refusal writes nothing. For 400 and 422 the reason is in `fields[].message_key` with its place in `pointer`, for 409 in `hint.reason`:

| Status | Reason | Meaning |
|---|---|---|
| 400 | `silence.schema.invalid` | A member that doesn't exist, is `null` or of a wrong form |
| 409 | `silence.confirm` | It covers, or may cover, more rules than you confirmed, or is broad and you confirmed nothing |
| 409 | `silence.uid.taken` | There is one with this `uid` |
| 409 | `stale` | Somebody changed it since you read it; `current` is the present one |
| 409 | `silence.ended`, `silence.repeats`, `silence.unreadable` | It is over; it repeats, so it can't be extended; it can only be ended |
| 422 | `silence.scope.empty` | Nothing is named |
| 422 | `silence.unknown` | A rule, folder, board or alert that doesn't exist, isn't in Shared, or that you may not read |
| 422 | `silence.label.masked` | A condition on a label with masked values, or with a mask such as `[redacted]` for a value |
| 422 | `silence.reason` | The reason needs 3 to 500 characters |
| 422 | `silence.end.missing`, `silence.no_window`, `silence.times_equal`, `silence.zone` | There is no end; no time is left; begin and end are the same; no such time zone |
| 422 | `silence.too_long`, `silence.too_far`, `silence.limit` | Over the limits above; `silence.limit` is 500 silences that aren't over, or 400 times ahead of one |
| 503 | `store_unavailable` | The server is busy deciding messages, or its database doesn't answer. Try again |

Not even a silence of everything covers messages about alerting itself, the heartbeat and test messages.
