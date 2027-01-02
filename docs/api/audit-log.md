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
  "diff": {"name": "terraform", "role": "admin"}
}
```

| Field | |
|---|---|
| `id` | The entry's time in microseconds. No other entry has it |
| `actor` | Who: a `user`, a `service_account`, `local` (everybody, while sign-in is off), the `system`, or `nobody` for a [refused](#refused-attempts) password or token. With an access token there is a `token` too |
| `address` | The network address it came from. Absent for commands and for what the server does by itself, in entries from before it was kept, and where the server isn't told of [its proxies](../operations/sign-in.md#servertrusted_proxies) |
| `action`, `change` | What was done, and what kind of change that is ([below](#actions)) |
| `resource` | What it is about: its `kind`, its `id` then, its `name` **now**, and whether it still `exists`, which isn't said of an `annotation`, `secret`, `data_key` and `alert_instance`. No `name`: it has none, or nobody can tell which thing it was. The names of rules and incidents are masked as in their lists, so a rule's name can read `[redacted-…]` while its `diff` has the title in full, as the rule's own page does |
| `resource.subject` | Of a board, folder, contact point or saved query its own id. A `uid` can go to another thing after a deletion; this can't |
| `resource.owner` | Of a board, folder or saved query whose Personal area it is in now, or was in when it was deleted, with `id` and `name`. Only they can open it. Absent for what is in Shared |
| `version`, `facts` | Of a board the version that was made, and what it changed, as in [its history](boards.md). Nothing in `facts` is masked, as in the board itself: an e-mail address in a panel's title is there in full |
| `values` | A few parts of the diff that say the most: the role of a user from and to, until when a silence lasts, how often something was [refused](#refused-attempts) |
| `hasDiff`, `diff` | Exactly what changed, as a [JSON Patch](https://www.rfc-editor.org/rfc/rfc6902) or an object. Only the single entry and the export have it, the list doesn't. E-mail addresses read `[redacted-email]`. The labels in the scope of a silence are masked as [the silence](silences.md#masked) shows them, and an alert that it names reads `[redacted-hash]` |
| `withheld` | `true`: it is about a silence, and the redaction policy that masks it can't be used. Then there is no `facts`, `values` and `diff`; save that policy again to mend it |

**Personal areas are in it too**, in full: who did what to which board, folder or saved query, what it is called and what was changed. Entries from before the log told that have no `diff` (`hasDiff` is `false`), but the name now and, of a board, the `facts`. To open such a thing is still its owner's alone.

## Ask for less

All parameters hold together.

| Parameter | |
|---|---|
| `actor`, `token` | The id of a user or service account, or of an access token |
| `change`, `kind` | One of [those below](#actions). Repeat it for more than one: `change=delete&change=restore` |
| `resource` | One thing, as `kind:id`, such as `alert_rule:r-1`. Of a board, folder, contact point or saved query the one that has the uid now, in whichever area, not an earlier one |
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

## All of it as a file

```sh
api "$PULSUSIX/api/dash/v1/audit/export?format=jsonl&from=$HOUR_AGO" -o audit-log.jsonl
tail -n 1 audit-log.jsonl
```

```json
{"end": true, "entries": 1234}
```

- **`format=jsonl`** has an entry on each line, as the single entry above with its `diff`, and a last line that says how many there are.
- **`format=csv`** is a table for a spreadsheet: `id`, `time`, `actor_kind`, `actor_id`, `actor`, `token_id`, `token`, `address`, `action`, `change`, `resource_kind`, `resource_id`, `subject`, `resource` (its name), `owner` (its name),
  `version`, `request_id`, `diff`. Its last line is `end` and the number of entries: `end,1234,,,`. A cell that begins with `=`, `+`, `-`, `@`, a tab or a return gets a `'` in front, so that nothing that somebody typed runs as a formula.
  So does one of the first four behind a `;`, a tab or a line break inside a cell, as many spreadsheets split there. To read exactly what was typed, take `jsonl`. Import the table with a comma as the separator.
- All parameters of [Ask for less](#ask-for-less) hold, but not `limit`. What is withheld or masked in an entry is so in the file.
- **The export is an entry too**, `audit.export`, with its format and filter. It isn't in its own file, nor is anything that came later.

- **With `resource`** it stays with the thing that had the uid when the export began.

**Look whether the file is whole: its last line says so**, whatever is between you and the server. If an export can't be finished that line is missing:

```sh
tail -n 1 audit-log.jsonl | grep -q '^{"end":true,' || echo "audit-log.jsonl isn't whole"
```

Of a `csv` file it begins with `end,`. The connection is cut too, so as a rule `curl` fails and a browser says that the download failed; but a proxy may end the answer as if all were well. An export is cut after an hour, when its caller takes nothing for 30 seconds, when the server
stops, and when the token is revoked or the role taken away while it runs: each page asks again.

**To go on,** ask again with `before`, the `id` of the last whole entry you have. The last one may be there in part only: drop it, and take the one before. Of a board, folder, contact point or saved query send `subject` in place of `resource`, the `resource.subject` of an entry you have: the uid may have gone to another thing meanwhile. Read the `id` from the file itself, since a spreadsheet may round a number that long.
Each server runs one export at a time; another one gets a 429 with `Retry-After`.

## Is it as it was written?

Each entry has a hash over what it says and over the hash of the one before. A check follows them from the oldest entry that is kept, up to 20,000 entries or 2 seconds at a time:

```sh
api -X POST "$PULSUSIX/api/dash/v1/audit/check"
```

```json
{"checked": 1234, "from": "2026-01-01T00:00:00.123456Z", "to": "2026-12-27T09:00:00.123456Z", "start": "first", "hash": "5f0c…"}
```

- **While `next` is there** the log goes on: ask again with `{"after": "<next>"}`. Without `next`, `broken`, `unclear` and `late` all of it is as it was written. What is written meanwhile is no fault.
- **`broken`** is the first fault, and nothing after it was looked at:

| `why` | What happened |
|---|---|
| `changed` | The entry `id` isn't as it was written |
| `gap` | Between `after` and `id` something is missing, or one of the two was put in. Without `after`, what came before the oldest is missing |
| `end` | The newest are missing, or some were put in at the end. `id` is the last one there |

- **`start`** is `first` if the oldest is the very first entry, and `continues` if it follows on from one that is [too old to be kept](#how-long-it-is-kept). If a later part has it too, the entry to go on after has become too old meanwhile: that part begins anew, so count from there.
- **`unclear`** has a `count`, and the `ids` of the first 20: nobody can tell whether these entries are as they were written. A release before kept the hash of numbers as they were sent, and the database writes some in another way: `1e-9` as `0.000000001`. The check tries the usual spellings.
  If none fits, either a number was sent in another one, or somebody changed the entry. The check goes on behind it. Entries of this release are never unclear.
- **`late`** has entries with a hash as the release before wrote it, more than 7 days after this one began to write. If a server of that release ran at that time, it is right. If none did, somebody put them in or changed them.

### Is it still the same log?

The check can't find somebody who owns the database and makes the rest fit: who writes all later hashes anew, takes the newest entries away and sets the log's end back, takes the oldest away and writes down a false beginning, or empties it with all that says it ever had entries.
**So keep `hash` and `to` of the last part somewhere else**, and ask for it at the next check. This one goes through all parts; put the hash that you kept into `KEPT`, or nothing the first time:

```sh
KEPT= AFTER= FOUND=
while :; do
  jq -n --arg after "$AFTER" --arg expect "$KEPT" '{after: $after, expect: $expect} | with_entries(select(.value != ""))' > ask.json
  api -X POST "$PULSUSIX/api/dash/v1/audit/check" -d @ask.json > part.json
  jq -c '{checked, broken, unclear, late}' part.json
  FOUND=$FOUND$(jq -r '.expected // ""' part.json)
  AFTER=$(jq -r '.next // ""' part.json)
  [ -n "$AFTER" ] || break
done
jq -c --arg found "$FOUND" '{to, hash, found: ($found != "")}' part.json
```

```json
{"checked": 1234, "broken": null, "unclear": null, "late": null}
{"to": "2026-12-27T09:00:00.123456Z", "hash": "5f0c…", "found": false}
```

`expected` is the `id` of the entry that has the hash, in the part that it is in: send `expect` with each part. Then all up to it is as it was that day. If no part has it, so that `found` is `false` with a `KEPT`, its entry is gone: because it is [too old](#how-long-it-is-kept) by now, or because the log was cut off or written anew. The time `to` that you kept tells which.

Three things no hash shows: a change in an entry that is hidden as too old, entries that the owner of the database hides by a policy of its own, and one that somebody with the application's own password added in the right way.

- It leaves no entry. Each server runs one check at a time; another one gets a 429 with `Retry-After`.

## The copy of the log

If the servers [send each entry to a PulsusDB](../operations/audit-copy.md) too, this says how that goes:

```sh
api "$PULSUSIX/api/dash/v1/audit/copy"
```

```json
{"on": true, "copiedTo": "2026-12-27T08:10:00.5Z", "waiting": {"count": 14, "since": "2026-12-27T08:12:00.25Z"},
 "failingSince": "2026-12-27T08:12:04Z", "reason": "slow", "skipped": 12}
```

- **`on`** is the setting of the server that answers. If it is false there is nothing else.
- **`copiedTo`** is the time of the last entry that was sent or skipped. Without `waiting` that is the newest one, however long ago it was. It isn't there while nothing was written since the copy began. If some were `skipped`, it may be one of those.
- **`waiting`** counts up to 1,000 entries; `orMore` says that there may be more.
- **`failingSince`** and **`reason`** are there while nothing can be sent: `away` (not reached, or the connection fails), `certificate` (it isn't trusted), `slow` (no answer in time), `busy` (too much to do, or a fault), `denied` (the user or the password), `address` (what answers takes no log lines), `refused` (it refuses the entries), `mask` (an entry can't be masked; `entry` is its id, and all after it wait), `other` (a fault of the servers).
- **`skipped`** is how many entries were never sent since the copy began, as they were too old or refused. This log has them.

Where the copy goes is never said.

## Actions

An action is the kind of thing and what was done to it: `board.update`, `silence.end`. The [OpenAPI document](../../api/openapi.yaml) has all of them as `AuditAction`.

| `change` | What is in it |
|---|---|
| `create`, `change`, `delete`, `restore` | Boards, folders, saved queries, alert rules, contact points, templates, the notification policy, annotations, users, service accounts, tokens, secrets and settings |
| `alert` | Silences, acknowledgements, incidents, test messages |
| `access` | Signing in and out, turning sign-in on and off, exports of this log, [refused attempts](#refused-attempts) |
| `system` | What the server does by itself with its keys and with old data |

`kind` is one of `board`, `folder`, `saved_query`, `alert_rule`, `alert_instance`, `silence`, `incident`, `contact_point`, `notification_template`, `notification_policy`, `annotation`, `user`,
`service_account`, `token`, `secret`, `data_key`, `redaction_policy`, `retention_policy` and `organisation`.

## Refused attempts

`sign_in.refused`, `token.refused` and `access.refused` (the role wasn't enough) each sum up a minute, or more if the log couldn't be written for a while: one entry for each of the ten people or tokens with the most refusals, those that only came too soon last, and one for all others. Each server writes them every minute, if there are any; `at` is when it did, `from` and `to` are the first and the last refusal.

```sh
api "$PULSUSIX/api/dash/v1/audit?from=$HOUR_AGO&change=access" |
  jq '{more, refused: [.items[] | select(.action | endswith(".refused")) | .values.count] | add // 0}'
```

```json
{"more": false, "refused": 412}
```

The `values` of such an entry, here 412 attempts for one user from one address:

```text
{"count": 412, "from": 1798361700000, "to": 1798361749000, "reasons": {"failed": 3, "throttled": 409},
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
- **Shorter** is first refused with a 409, `retention.audit.confirm`. `hint` says what would go: all older than `floor`, which are so many `entries` (`more`: that many and more). Nothing has changed yet. To do it, send the text in `hint.confirm` as `"confirm"` beside the class. It holds for a day and for what you were told: if somebody has changed the class since, you are asked again. If your class would now make it longer, the answer is a 409 `retention.audit.changed` with the class now in `hint.class`, and nothing has changed: send it without `confirm` if you still want it.
- **For 7 days a shorter time can be taken back.** The entries are hidden at once, but not deleted until `backUntil` in the answer. Choose the longer time again before then, and they are all there, whatever was chosen in between.
- The change is an entry too, `retention_policy.update`, with the months from and to.

## Refusals

| Status | `message_key` or `hint.reason` | Meaning |
|---|---|---|
| 400 | `audit.<parameter>.invalid` | That parameter is wrong |
| 403 | `audit.read` | Only an administrator may read the log |
| 403 | `token.not_allowed` | An access token can't change how long the log is kept |
| 409 | `retention.audit.confirm` | A shorter time needs the `confirm` of this answer's `hint` |
| 409 | `retention.audit.changed` | The `confirm` is for another time than the log is kept for now (`hint.class`) |
| 403 | `cross_origin` | The page of another site asked for an export |
| 404 | | No entry has this id, or it is older than the log is kept |
| 429 | `audit.export.busy` | Another export is running on this server: try again after `Retry-After` seconds |
| 400 | `audit.check.invalid` | The body of a check has something else than `after` and `expect` |
| 400 | `audit.expect.invalid` | `expect` isn't a hash: 64 digits in hex |
| 429 | `audit.check.busy` | Another check is running on this server |
| 503 | `audit.slow` | It took more than 5 seconds: ask for a shorter time |
