# The audit log

Who changed what, and when: every change of a board, a rule, a user or a setting, every sign-in and every silence. Nobody can change or delete an entry. The log keeps 13 months, or [longer](#how-long-it-is-kept).

These examples use `$PULSUSIX`, `api` and `$HOUR_AGO` from [Start here](start-here.md). Only administrators may read the log: a person with that role, or a
[service account](access.md) with it.

## The last changes

```sh
api "$PULSUSIX/api/dash/v1/audit?from=$HOUR_AGO&limit=3" |
  jq -c '.items[] | {at, by: .actor.name, action, kind: .resource.kind, id: .resource.id}'
```

```json
{"at": "2026-12-27T09:00:00.123456Z", "by": "terraform", "action": "board.update", "kind": "board", "id": "checkout"}
```

One entry in full, here the last service account that was made:

```sh
ENTRY=$(api "$PULSUSIX/api/dash/v1/audit?from=$HOUR_AGO&kind=service_account&change=create&limit=1" | jq -r '.items[0].id')
api "$PULSUSIX/api/dash/v1/audit/$ENTRY" | jq .
```

```json
{
  "id": "1798362000123456",
  "at": "2026-12-27T09:00:00.123456Z",
  "actor": {"kind": "system", "name": "System"},
  "action": "service_account.create",
  "change": "create",
  "resource": {"kind": "service_account", "id": "0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01", "name": "terraform", "exists": true},
  "hasDiff": true,
  "withheld": false,
  "diff": {"role": "admin"}
}
```

| Field | |
|---|---|
| `id` | The entry's time in microseconds. No other entry has it |
| `actor` | Who: a `user`, a `service_account`, `local` (everybody, while sign-in is off), the `system`, or `nobody` for a [refused](#refused-attempts) password or token. With an access token there is a `token` too |
| `address` | The network address it came from. Absent for commands and for what the server does by itself, in entries from before it was kept, and where the server isn't told of [its proxies](../operations/sign-in.md#servertrusted_proxies) |
| `action`, `change` | What was done, and what kind of change that is ([below](#actions)) |
| `resource` | What it is about: its `kind`, its `id` then, its `name` **now**, and whether it still `exists`, which isn't said of an `annotation`, `secret`, `data_key` and `alert_instance`. No `name`: it has none, or nobody can tell which thing it was. The names of rules and incidents are masked as in their lists |
| `resource.subject` | Of a board, folder, contact point or saved query its own id. A `uid` can go to another thing after a deletion; this can't |
| `version`, `facts` | Of a board the version that was made, and what it changed, as in [its history](boards.md). Nothing in `facts` is masked, as in the board itself: an e-mail address in a panel's title is there in full |
| `values` | A few parts of the diff that say the most: the role of a user from and to, until when a silence lasts, how often something was [refused](#refused-attempts) |
| `hasDiff`, `diff` | Exactly what changed, as a [JSON Patch](https://www.rfc-editor.org/rfc/rfc6902) or an object. Only the single entry has it, the list doesn't. E-mail addresses read `[redacted-email]`. The labels in the scope of a silence are masked as [the silence](silences.md#masked) shows them, and an alert that it names reads `[redacted-hash]` |
| `withheld` | `true`: it is about a board, folder or saved query that isn't in Shared now, or nobody can tell. Then there is no name, `facts`, `values` and `diff`, **for its owner too**. So it is with a silence while the redaction policy can't be used; save that policy again to mend it |

## Ask for less

All parameters hold together.

| Parameter | |
|---|---|
| `actor`, `token` | The id of a user or service account, or of an access token |
| `change`, `kind` | One of [those below](#actions). Repeat it for more than one: `change=delete&change=restore` |
| `resource` | One thing, as `kind:id`, such as `alert_rule:r-1`. Of a board, folder, contact point or saved query the one in Shared that has the uid now, not an earlier one |
| `subject` | The same by `resource.subject` |
| `from`, `to` | In milliseconds: from this time on, and before that time |
| `limit` | 1 to 200; 50 without it |

What was deleted in the last hour:

```sh
api "$PULSUSIX/api/dash/v1/audit?from=$HOUR_AGO&change=delete" | jq '{more, n: (.items | length)}'
```

```json
{"more": false, "n": 0}
```

**Always send `from`.** Without it the server looks through all months that are kept. Where they are many and its disk is slow, the first try can end after 5 seconds with a 503 and
`hint.reason` `audit.slow`. Ask for a shorter time then, or once more.

## Read on

`more` is `true` if there are older entries. Ask again with `before`, the `id` of the last one, and the same parameters. No entry comes twice, also while new ones are written:

```sh
PAGE="$PULSUSIX/api/dash/v1/audit?from=$HOUR_AGO&limit=100" BEFORE=
while :; do
  api "$PAGE$BEFORE" > page.json
  jq -r '.items[] | [.at, .actor.name, .action, .resource.id] | @tsv' page.json >> changes.tsv
  [ "$(jq .more page.json)" = true ] || break
  BEFORE="&before=$(jq -r '.items[-1].id' page.json)"
done
```

## Actions

An action is the kind of thing and what was done to it: `board.update`, `silence.end`. The [OpenAPI document](../../api/openapi.yaml) has all of them as `AuditAction`.

| `change` | What is in it |
|---|---|
| `create`, `change`, `delete`, `restore` | Boards, folders, saved queries, alert rules, contact points, templates, the notification policy, annotations, users, service accounts, tokens, secrets and settings |
| `alert` | Silences, acknowledgements, incidents, test messages |
| `access` | Signing in and out, turning sign-in on and off, [refused attempts](#refused-attempts) |
| `system` | What the server does by itself with its keys and with old data |

`kind` is one of `board`, `folder`, `saved_query`, `alert_rule`, `alert_instance`, `silence`, `incident`, `contact_point`, `notification_template`, `notification_policy`, `annotation`, `user`,
`service_account`, `token`, `secret`, `data_key`, `redaction_policy`, `retention_policy` and `organisation`.

## Refused attempts

`sign_in.refused`, `token.refused` and `access.refused` (the role wasn't enough) each sum up some minutes: one entry for each of the ten people or tokens with the most refusals, those that only came too soon last, and one for all others. They are written every 5 minutes by each server.

```sh
api "$PULSUSIX/api/dash/v1/audit?from=$HOUR_AGO&change=access" |
  jq '{more, refused: [.items[] | select(.action | endswith(".refused")) | .values.count] | add // 0}'
```

```json
{"more": false, "refused": 412}
```

The `values` of such an entry, here 412 attempts for one user from one address:

```text
{"count": 412, "from": 1798361700000, "to": 1798361990000, "reasons": {"failed": 9, "throttled": 403},
 "addresses": [{"address": "192.0.2.7", "atLeast": 412}], "moreAddresses": false}
```

| `values` | |
|---|---|
| `count`, `from`, `to` | How many, and when the first and the last were, in milliseconds |
| `reasons` | How many of each. For `access.refused` it is the missing permission, or `token.not_allowed` |
| `addresses` | At most ten that the most came from. At least `atLeast` came from it. An IPv6 address stands for its `/64` |
| `moreAddresses` | `true`: there were other addresses too |
| `others` | The entry is of this many people or tokens together |

`resource` is the user or the token that was tried. Without an `id` and `others` it is one that nobody has; what was typed isn't kept. The `actor` of `access.refused` is who was refused.

## How long it is kept

13 months, unless an administrator has chosen 25, 37, 61 or 84. Any program that may read the log can see it, if its role is `admin`:

```sh
api "$PULSUSIX/api/dash/v1/retention" | jq '.domains[] | select(.domain == "audit") | {class, unit, floor}'
```

```json
{"class": 13, "unit": "month", "floor": "2025-11-27T09:00:00Z"}
```

`PUT /api/dash/v1/retention/audit` with `{"class": 37}` changes it. **No access token may do that**, whatever its role: only a person who is signed in.

- **Longer** holds from now on. What had gone doesn't come back.
- **Shorter** is first refused with a 409, `retention.audit.confirm`. `hint` says what would go: all older than `floor`, which are so many `entries` (`more`: that many and more). Nothing has changed yet. To do it, send the text in `hint.confirm` as `"confirm"` beside the class. It holds for a day and for what you were told: if somebody has changed the class since, you are asked again.
- **For 7 days a shorter time can be taken back.** The entries are hidden at once, but not deleted until `backUntil` in the answer. Choose the longer time again before then, and they are all there, whatever was chosen in between.
- The change is an entry too, `retention_policy.update`, with the months from and to.

## Refusals

| Status | `message_key` or `hint.reason` | Meaning |
|---|---|---|
| 400 | `audit.<parameter>.invalid` | That parameter is wrong |
| 403 | `audit.read` | Only an administrator may read the log |
| 403 | `token.not_allowed` | An access token can't change how long the log is kept |
| 409 | `retention.audit.confirm` | A shorter time needs the `confirm` of this answer's `hint` |
| 404 | | No entry has this id, or it is older than the log is kept |
| 503 | `audit.slow` | It took more than 5 seconds: ask for a shorter time |
