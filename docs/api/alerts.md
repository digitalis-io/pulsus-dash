# Alerts and alert rules

These examples use `$PULSUSIX`, `api`, `$NOW` and `$HOUR_AGO` from [Start here](start-here.md).

A **rule** says when something is wrong. Each series that meets it is an **alert**, called an instance in the API. Alerts that belong together
form an **incident**. The words in full: [Alerting](../user/alerting.md#concepts).

| To | You need |
|---|---|
| read rules, alerts, incidents and history | `viewer` |
| acknowledge alerts, acknowledge and resolve incidents | `responder` |
| create, change, pause, import and delete rules | `editor` |

## What fires now

```sh
api "$PULSUSIX/api/dash/v1/alerting/instances?state=firing,nodata,error" > firing.json
jq '.items[] | {rule, ruleTitle, instance, state, severity, since, labels}' firing.json
```

```json
{
  "rule": "k3v9x2m7q1p4z8",
  "ruleTitle": "Checkout errors",
  "instance": "c6c11105aa064d5b8076de13d2f19e8d",
  "state": "firing",
  "severity": "SEV2",
  "since": 1798361700000,
  "labels": {"job": "api"}
}
```

`rule` is the uid of the rule and `ruleTitle` its title. To see the rules with their numbers of alerts instead, ask for the list of rules:

```sh
api "$PULSUSIX/api/dash/v1/alerting/rules?state=firing" | jq '.items[] | {uid, title, severity, firing: .counts.firing}'
```

```json
{"uid": "k3v9x2m7q1p4z8", "title": "Checkout errors", "severity": "SEV2", "firing": 1}
```

- Values in `labels` and in the title that look like secrets or personal data are masked.
- `state` can also be `pending` (true, but not for long enough yet), `resolved`, `paused` and `normal`. `nodata` and
  `error` mean that the rule could not be judged: don't leave them out of a check.
- Narrow it with `labels=job=api`, `labels=env!=test` or `rule=…`, each several times if you like.
- If there is a `nextCursor`, ask again with `cursor=…`. A page can be short, or empty, and still have one.
- To ask often, send the answer's `ETag` back as `If-None-Match`: when nothing has changed you get 304 without a body.

**An empty list is good news only if alerting works.** `GET /api/dash/v1/alerting/status` tells you:

```sh
api "$PULSUSIX/api/dash/v1/alerting/status" | jq '{leader: (.leader != null), last: .evaluation.lastEvalAt, errors: .evaluation.errors}'
```

```json
{"leader": true, "last": 1798361990000, "errors": 0}
```

## Acknowledge an alert

It tells the others that somebody is on it, and stands under your user's name:

```sh
RULE=$(jq -r '.items[0].rule' firing.json)
ALERT=$(jq -r '.items[0].instance' firing.json)
SINCE=$(jq -r '.items[0].since' firing.json)
api -X POST "$PULSUSIX/api/dash/v1/alerting/rules/$RULE/instances/$ALERT/ack?since=$SINCE" | jq '{state, flags}'
```

```json
{"state": "firing", "flags": ["acked"]}
```

- Send no body.
- With `since` you acknowledge the alert that you saw. If it has ended meanwhile, and perhaps begun again, the
  answer is 409 with the reason `alerts.ack.moved`. Without `since` the present one is taken, whichever that is.
- It holds until the alert changes its state. `…/unack` takes it back.

## Incidents

```sh
api "$PULSUSIX/api/dash/v1/alerting/incidents?status=open" > incidents.json
jq '.items[] | {id, title, severity, openedAt, activeAlertCount}' incidents.json
```

```json
{"id": "INC-12", "title": "Checkout errors", "severity": "SEV2", "openedAt": 1798361700000, "activeAlertCount": 1}
```

`GET …/incidents/{id}` has its alerts too. Acknowledge one, and resolve it when it is over:

```sh
INCIDENT=$(jq -r '.items[0].id' incidents.json)
api -X POST "$PULSUSIX/api/dash/v1/alerting/incidents/$INCIDENT/ack" | jq .status
api -X POST "$PULSUSIX/api/dash/v1/alerting/incidents/$INCIDENT/resolve" | jq .status
```

```json
"open"
"resolved"
```

An incident ends by itself when its alerts do. Resolving by hand doesn't stop an alert that still fires, and
acknowledging an incident doesn't acknowledge its alerts.

## Pause rules for maintenance

There are no silences or maintenance windows yet. What you can do is pause rules: a paused rule runs no query and sends no message.
Pause before the work, and keep a list of what you have paused:

```sh
RULES="$PULSUSIX/api/dash/v1/alerting/rules"
switch() {   # switch <uid> pause|resume <etag>
  api -X POST "$RULES/$1/$2" -H "If-Match: \"$3\"" | jq -c '{title: .rule.title, paused: .rule.paused}'
}
api "$RULES?team=shop&limit=200" | jq -r '.items[] | select(.paused | not) | "\(.uid) \(.etag)"' > paused.txt
while read -r uid etag; do switch "$uid" pause "$etag"; done < paused.txt
```

```json
{"title": "Checkout errors", "paused": true}
```

And after it:

```sh
while read -r uid _; do switch "$uid" resume "$(api "$RULES/$uid" | jq -r .etag)"; done < paused.txt
```

```json
{"title": "Checkout errors", "paused": false}
```

- Each rule in the list has its `etag`, so you needn't read it before you pause it. The pause moves the `etag`: read it again to resume.
- The list is in a file, so that you can still resume when the script stops halfway. Rules that somebody else had paused stay paused.
- **A forgotten pause is silent.** `rules?state=paused` lists the paused ones. Let a second job look for them.
- After resuming, an alert starts again from normal. One that is still firing then isn't sent again.
- `team`, `folder`, `kind`, `severity`, `board` and `q` choose the rules. With more than 200, follow `nextCursor`.

## Create a rule

```sh
KEY=$(uuidgen)
jq -n '{spec: {
  title: "Payments: too many errors",
  ownerTeam: "shop",
  kind: "threshold",
  queries: [{ref: "A", lang: "promql", text: "sum by (job) (rate(http_errors_total[5m]))"}],
  condition: {type: "threshold", ref: "A", op: "above", value: 5},
  interval: "1m", "for": "5m", severity: "SEV3",
  annotations: {summary: "Payments returns errors"}
}}' > rule.json
api "$PULSUSIX/api/dash/v1/alerting/rules?paused=true" -H "Idempotency-Key: $KEY" \
  -H 'Content-Type: application/json' --data-binary @rule.json > created.json
jq '{uid, version, paused}' created.json
```

```json
{"uid": "p7w4n1c8r5t2y6", "version": 1, "paused": true}
```

- If you don't get an answer, send the same again with the same `KEY`: there will still be one rule.
- `paused=true` lets you look at the rule in the browser before it can wake somebody.
- Without a `uid` the server chooses one. To choose it yourself, put `"uid": "…"` beside `spec`: up to 40 lower case letters, digits and `-`. If it is taken, the answer is 409 with the reason `uid_taken`.
- **The `uid` of a deleted rule brings that rule back** as its next version, with what you send. Its history goes on, but it starts anew: `for` counts from now, and what is firing is
  told again.
- An alert rule that was linked to a board doesn't follow when the board is deleted and [made again under its `uid`](boards.md#create-a-board): remove the link and add it again. A rule that is made after the deletion, with its link, finds the new board.
- To change a rule, send `{"spec": …}` with `PUT` and `If-Match`, just as [with a board](boards.md#change-a-board).
- All fields: [the developers' page](../server/alert-rules-api.md).

Delete it again:

```sh
api -X DELETE "$PULSUSIX/api/dash/v1/alerting/rules/$(jq -r .uid created.json)" -H "If-Match: $(jq .etag created.json)"
```

## Rules as YAML

To keep rules in a repository, or to bring them to another server, export them:

```sh
api "$PULSUSIX/api/dash/v1/alerting/rules/export?team=shop" > rules.yaml
```

The filters are those of the list. Without rules the file is empty.

An import has two steps. **First the dry run**, which writes nothing and says what would happen:

```sh
api "$PULSUSIX/api/dash/v1/alerting/rules/import?dryRun=true" \
  -H 'Content-Type: application/yaml' --data-binary @rules.yaml > report.json
jq '{committable, counts, refused: [.items[] | select(.action == "refused") | {uid, reason}]}' report.json
```

```json
{"committable": true, "counts": {"create": 0, "update": 0, "unchanged": 1, "restore": 0, "refused": 0}, "refused": []}
```

**Then the import**, with the same file and the report's `digest`:

```sh
api "$PULSUSIX/api/dash/v1/alerting/rules/import?dryRun=false&digest=$(jq -r .digest report.json)" \
  -H 'Content-Type: application/yaml' --data-binary @rules.yaml | jq .counts
```

- Either all rules are written or none. If anything has changed since the dry run, the answer is 409 with the reason `importChanged`: start again.
- **A rule is recognised by its `metadata.uid`.** Choose it yourself for a new one: up to 40 lower case letters, digits and `-`.
- **New rules start paused.** [Resume](#pause-rules-for-maintenance) them when you have looked at them.
- Importing the same file again changes nothing. A rule that isn't in the file any more is **not** deleted.
- A rule can't be moved to another folder by an import: that is refused with the reason `folderMove`.
- At most 500 rules and 16 MiB.

## What happened

All alerts in a time range, ended ones too:

```sh
api "$PULSUSIX/api/dash/v1/alerting/events?from=$HOUR_AGO&severity=SEV1,SEV2" > events.json
jq '.items[] | {rule: .rule.title, start, end, endedBy, labels}' events.json
```

```json
{"rule": "Checkout errors", "start": 1798361700000, "end": null, "endedBy": null, "labels": {"job": "api"}}
```

An alert that is still running has no `end`. With `nextCursor`, go on as above.

What happened to one rule's alerts, step by step, acknowledgements included, and which messages were sent:

```sh
api "$PULSUSIX/api/dash/v1/alerting/rules/$RULE/history?from=$HOUR_AGO" | jq '.items[] | {at, kind, from, to}'
api "$PULSUSIX/api/dash/v1/alerting/rules/$RULE/notifications?from=$HOUR_AGO" | jq '.items | length'
```

Both take the last 24 hours if you leave out `from`. The history also works for a deleted rule. It is kept for 13 months unless an administrator has
[chosen otherwise](../server/retention.md).
