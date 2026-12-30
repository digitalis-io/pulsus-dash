# Contact points

A contact point is a place that alert messages go to: a chat channel, a mailbox, a paging service, or an address of your own (a webhook).
It has one or more **integrations**, one for each such place.

These examples use `$PULSUSIX` and `api` from [Start here](start-here.md). Reading needs the role `editor`, everything else `admin`.

## List

```sh
api "$PULSUSIX/api/dash/v1/alerting/contact-points" |
  jq '.items[] | {uid, name, isDefault, integrations: [.integrations[].kind]}'
```

`isDefault` marks the one that gets the alerts for which the notification policy names no other. Each also has its `etag`,
[the mark that a change or a delete asks for](start-here.md#change-something-without-overwriting-others).

## Create one

The address of a webhook or a chat channel is a secret: who knows it can post there. So read it from the keyboard or a secret store,
not from the command line:

```sh
read -rsp 'Webhook URL: ' HOOK_URL; echo
export HOOK_URL
jq -n '{
  name: "Shop on call",
  integrations: [{uid: "hook", kind: "webhook", settings: {url: {value: env.HOOK_URL}}}]
}' | api "$PULSUSIX/api/dash/v1/alerting/contact-points" -H 'Content-Type: application/json' --data-binary @- > contact.json
unset HOOK_URL
CONTACT=$(jq -r .uid contact.json)
jq '{uid, name, url: .integrations[0].settings.url}' contact.json
```

```json
{
  "uid": "a1b2c3d4e5f6g7",
  "name": "Shop on call",
  "url": {"set": true, "last4": "9f3c", "rotated_at": "2026-12-27T09:00:00Z"}
}
```

- **A secret is written as `{"value": "…"}` and never comes back.** An answer only says that it is set, and its last four characters where that is harmless.
- You can choose the `uid` yourself: up to 40 lower case letters, digits and `-`. If it is taken, the answer is 409 with the
  reason `uid_taken`. The uid of a deleted contact point is free: the new one goes on
  with the next `version`, and nothing else of the old one comes back, no secret either. Without a `uid` the server makes it up.
- The server sends only to public `https` addresses, unless whoever runs it has
  [allowed others](../server/egress.md).

The settings of each kind:

| `kind` | Goes to | Settings |
|---|---|---|
| `webhook` | An address of your own | [Generic webhook](../server/webhook.md) |
| `slack` | A Slack channel | [Slack](../server/slack.md) |
| `teams` | A Microsoft Teams channel | [Teams](../server/teams.md) |
| `email` | Mailboxes, through your mail server | [Email](../server/email.md) |
| `pagerduty` | PagerDuty | [PagerDuty](../server/pagerduty.md) |
| `incidentio` | incident.io | [incident.io](../server/incidentio.md) |
| `jira` | Tickets in Jira | [Jira](../server/jira.md) |
| `push` | A browser; set up on the page, not by scripts | [Push](../server/push.md) |

## Send a test message

```sh
api -X POST "$PULSUSIX/api/dash/v1/alerting/contact-points/$CONTACT/integrations/hook/test" | jq .
```

```json
{"outcome": "success", "integration": "hook", "kind": "webhook", "job": "01a2b6f4-…", "latencyMs": 84, "status": 200}
```

**This really sends a message**, marked as a test. **The status of the answer is 200 even if the message didn't arrive:** look at `outcome`.

| `outcome` | Meaning |
|---|---|
| `success` | The other side has accepted it |
| `failed` | It hasn't: see `class`, `reason` and `status` |
| `pending` | No answer in time. It may still arrive |

After a change, a script that sets up contact points can check them like this and stop when `outcome` isn't `success`.

## Change one

Here you may send back what you read, unlike with other things. The fields that can't be changed are ignored, and **a secret
stays as it is when you send back its state**:

```sh
URL="$PULSUSIX/api/dash/v1/alerting/contact-points/$CONTACT"
api "$URL" > contact.json
jq '.name = "Shop on call, day and night"' contact.json |
  api -X PUT "$URL" -H "If-Match: $(jq .etag contact.json)" -H 'Content-Type: application/json' --data-binary @- |
  jq '{changed, name: .contactPoint.name}'
```

```json
{"changed": true, "name": "Shop on call, day and night"}
```

To set a new secret, put `{"value": "…"}` in its place. An integration that you leave out is removed with its secrets.

## Where alerts go

The notification policy says which alerts go to which contact point. It is one document, a tree of routes; you read it, change it and save it as a whole:

```sh
POLICY="$PULSUSIX/api/dash/v1/alerting/notification-policy"
api "$POLICY" > policy.json
jq --arg to "$CONTACT" '.policy | .routes += [{
  name: "Shop", matchers: [{name: "team", op: "=", value: "shop"}], receiver: $to, groupBy: ["@incident"]
}]' policy.json > tree.json
api -X PUT "$POLICY" -H "If-Match: $(jq .etag policy.json)" -H 'Content-Type: application/json' --data-binary @tree.json |
  jq '{changed, version: .policy.version}'
```

```json
{"changed": true, "version": 1}
```

- **What you send is what is stored.** The same again, with the new mark, answers `"changed": false`.
- **A route without `groupBy` groups as the one above it, also a new one.** For one message per incident, as the page suggests for a new route, write `"groupBy": ["@incident"]`.
- All fields: [the developers' page](../server/alert-routing.md).

Here the route goes out again, since it would keep the contact point from being deleted:

```sh
jq '.policy' policy.json > tree.json
api -X PUT "$POLICY" -H "If-Match: $(api "$POLICY" | jq .etag)" -H 'Content-Type: application/json' --data-binary @tree.json | jq .changed
until api "$POLICY" | jq -e '.version == .routedVersion' > /dev/null; do sleep 1; done
```

A saved policy is in use a moment later: `routedVersion` says which one is. Until then a contact point that only the old one names can't be deleted (409, `contact_point_in_use`).

## Delete one

```sh
api -X DELETE "$URL" -H "If-Match: $(api "$URL" | jq .etag)"
```

If the notification policy sends alerts there, the answer is 428 with the code `confirm_required`, and `usedBy` names the routes and
rules. Change the policy first.
