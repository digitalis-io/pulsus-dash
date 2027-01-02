# A copy of the audit log at a PulsusDB

`pulsus-dash serve` can send each entry of the [audit log](../api/audit-log.md) as a log line to a PulsusDB, as a rule the one with your other logs. So you can search who did what beside everything else, let an alert rule look at it, and
keep a second trace of it outside the database. It is **off** unless you turn it on. PostgreSQL stays the original, and no change ever waits for the copy or fails by it.

**Whoever may query that tenant reads the copy,** viewers too: who did what, when and from which network address, with the names of boards, folders and saved queries in Personal areas. The audit page itself is for administrators alone. Nothing
narrows a tenant's logs by stream yet, so choose the tenant by who may read it.

## Turning it on

Every server must run this release first, and the database needs [migration 60](../server/database.md#schema-migration-60).

```yaml
audit_copy:
  enabled: true
  url: https://pulsusdb.example:3100
  tenant: main
  credentials_ref: file:/var/run/secrets/pulsusdb/audit
  max_age: 168h
```

| Key | Default | Rule |
|---|---|---|
| `audit_copy.enabled` | `false` | needs `url` and `tenant` |
| `audit_copy.url` | `""` | the base URL of the PulsusDB: `http` or `https`, no credentials, query or fragment |
| `audit_copy.tenant` | none | has to be there when it is on, since everybody who may query this tenant reads who did what, from where, with the names of Personal boards. `""` sends no tenant. Letters, digits, `_`, `.` and `-`, at most 150 |
| `audit_copy.database` | `""` | another database of that PulsusDB; the same letters |
| `audit_copy.credentials_ref` | `""` | a [secret reference](../server/README.md#secret-references-t19-010) to `user:password`, of a user who may write. `serve` and `config check` exit 2 if it can't be read |
| `audit_copy.max_age` | `168h` | 1 h to 8760 h: entries older than this aren't sent ([below](#what-is-never-sent)) |

Each has its variable, such as `PULSUS_DASH_AUDIT_COPY_ENABLED=true`; none can be set in the app. Give every server the same, as each of them sends. A restart applies them. A release before this one refuses the keys, so take them out before you go back to it.

It begins with the next entry: what was written before isn't sent. Turned off and on again it goes on where it was, as far back as `max_age`.

**A copy of the database for tests** must not run with `audit_copy` on, or its entries get among the real ones.

## A line

The stream is `{service_name="pulsus-dash-audit"}`, with no other label. Everything else is JSON in the line, for `| json`:

```json
{"at":"2026-12-27T09:00:00.123456Z","who":"Ada","text":"Deleted the board Checkout","owner":"Ada","action":"board.delete","change":"delete",
 "who_kind":"user","who_id":"…","token":"ci","token_id":"…","address":"192.0.2.7",
 "kind":"board","name":"Checkout","resource":"checkout","subject":"…","version":12,
 "has_diff":true,"request_id":"…","id":"1798362000123456","org":"…","hash":"a5d17f02…"}
```

| Field | What it is |
|---|---|
| `id`, `at` | The entry's id and time, as in the [API](../api/audit-log.md). **A line that comes twice is known by its `id`**, and not by the line's time |
| `org` | The id of the organisation |
| `text` | The sentence of the audit page, without who and in whose area: those are `who` and `owner` |
| `action`, `change` | What was done, and what kind of change that is |
| `who`, `who_kind`, `who_id` | The person, service account, `System` or `Local user`; `who_kind` is `nobody` for a refused attempt |
| `token`, `token_id` | The access token that it was done with |
| `address` | The network address, if [it is known](audit-log.md#network-addresses) |
| `kind`, `name`, `resource`, `subject`, `version` | What it was done to: its kind, its name at the moment of sending, its uid, its id, and the version of a board |
| `owner` | In whose Personal area it is |
| `values` | What the sentence on the audit page needs beside that, such as the new role |
| `count` | Of refused attempts: how many, which is also in `values` |
| `facts` | Of a board: which panels and settings changed, at most 50. Over 4 KB they are left out, and `facts_left_out` is true |
| `has_diff` | The exact change is on the audit page; the line doesn't have it |
| `request_id` | The request, as in the server's log |
| `hash` | The entry's hash, for [the check](#has-the-log-been-changed) |

A field that is empty isn't there. Passwords, the texts of tokens and secrets, e-mail addresses, and what your redaction policy covers in the names of rules and incidents aren't in it. By the hash somebody can confirm a guess of what is masked in an entry. That is
accepted: masking is for what is shown.

By a bare `| json` every line is a series of its own in a metric query, since `id` and `hash` are never the same. Name the fields: `| json action="action", name="name", who="who"`.

## How it is sent

One server at a time sends, whichever gets to it first: `POST /v1/logs` (OTLP, protobuf), at most 500 entries or 512 KB, and one batch a second. An entry arrives within seconds. At some 1 KB for each entry that is little; while somebody tries passwords it is at most some 50 MB a day for each server.

**Each entry comes at least once.** It comes twice if the source took it and the answer was lost or cut off, if the database couldn't note that it was taken, if a server died at that moment, if it stood still for more than a minute, or if another server takes over, or the same one starts anew, while [a line that is refused](#what-is-never-sent) is being told from the others: then once more for each that does. The source keeps both lines, so a rule that adds up may count them twice.

Entries have the time at which they were written. One that is more than a minute ahead of the database's clock gets the time of sending, and its own stays in `at`: a rule would look past it otherwise.

## Alert rules

[audit-copy-rules.yaml](audit-copy-rules.yaml) has two rules, ready to import: **Alerts › Rules › Import**. They come in paused, in the top folder and for the team `operations`; change that and the limits as you like, and turn them on.

| Rule | Fires | Until |
|---|---|---|
| A board was deleted (`audit-board-deleted`) | within about a minute, once for each board and person: the label `name` is the board, `who` the person | 5 minutes after |
| Many refused sign-ins (`audit-refused-sign-ins`) | when more than 20 sign-ins were refused within 5 minutes, at all servers together. Refused ones are summed up every minute, so it takes 2 to 3 minutes | there are 20 or fewer |

- They look at the tenant of the rules' own logs, so `audit_copy.tenant` and `audit_copy.database` have to be the same.
- A rule looks back 5 minutes and no further: what arrives later, after the source was away, sets off nothing.
- The Personal boards that are deleted with a person are one entry of their own, `user.boards_delete`, and not in the first rule.
- The first rule's labels are names of boards and people, **also of Personal boards**. So they go to whoever gets its notifications, and into the alert history: choose the contact point with that in mind.
- A line that comes twice counts twice, so the second rule can fire a little early.
- Neither the copy nor an alert that fires or ends writes an entry, so a rule can't set itself off. But acknowledging does: in a rule over **all** entries whose receiver acknowledges by itself, leave those out with `change!="alert"`.

## When it doesn't arrive

**A copy that stands still looks like a quiet night:** no lines, and no alert. It is said in three places:

- **The audit page** ([for administrators](../user/audit-log.md#the-copy-in-your-logs)) has a line above the list, and none while the copy is off: up to when everything is copied, how many entries wait, since when it fails, why and what to do, and how many were never sent. It has neither the address nor the tenant.
- **After an hour** the [pipeline watchdog](alerting.md#pipeline-meta-alerts) sends `audit_copy_behind` to the fallback contact point, if there is one, with `since` and `reason`, and says when it is over. Old entries alone are no reason, as they may be on their way after a start:
  a server must also have seen the copy stand at the same entry for 20 minutes. **Give every server the same `audit_copy.enabled`.** One without the copy, or of the release before, ends the warning that another raised, so for as long as the copy stands still the contact point may get a message every 5 minutes, end and beginning in turn.
  Two standstills it never tells, or in turns: servers that all restart more often than every 20 minutes, and a source that takes a little now and then while the copy falls behind. The alarm on `dash_audit_copy_behind_seconds` has both.
- **Metrics and the log.** Set an alarm on these, which each server has on its [admin listener](../server/alerting-status.md#the-admin-listener):

| Metric | What it is | Alarm |
|---|---|---|
| `dash_audit_copy_behind_seconds` | how long the oldest entry that wasn't sent has waited, or how long nothing could be sent; 0 if none waits. It grows on while the server can't read how far it is | above 900 |
| `dash_audit_copy_entries_total{result}` | entries `sent` and `skipped`, by the server that did it | any increase of `skipped` |
| `dash_audit_copy_requests_total{result}` | requests `taken`, `partly`, `refused`, `unavailable` and `misconfigured`, and attempts that came to no request, `failed` | |
| `dash_alerting_clock_offset_seconds` | the database's clock less this server's | beyond 60 either way |

`serve` logs, never with the address:

| Message | What it means |
|---|---|
| `audit_copy_waits` | It isn't sent, and why (`error`, below). At most once an hour |
| `audit_copy_sent` | It goes on again |
| `audit_copy_skipped` | So many entries (`count`) from one time to another are never sent, and `why`: `max_age` or `refused` |
| `audit_copy_clock` | Entries are of a time to come: a server's clock is ahead |

| `error` | What happens | Look at |
|---|---|---|
| `the source's certificate isn't trusted` | as below | the certificate of the PulsusDB or of what is in front of it: its name, its end, and that the system of the servers trusts who issued it |
| `the source can't be reached`, `… doesn't answer in time`, `… answers 429`, `… 503` | again after 5 s, then twice as long each time up to 5 min, or as long as the source asks for, up to 15 min | the source, the network |
| `the source answers 401`, `403` | again every 5 min | the credentials: the user must be allowed to write |
| `the source answers 404`, `405`, `415`, `307`, or `… 200, but not as one that takes log lines` | again every 5 min | the address: a PulsusDB that takes writes, without a path of a route, and what is in front of it. A redirect isn't followed, and only an answer in OTLP's own form counts. If it passes the lines on all the same but answers in its own way (202, or JSON), they are stored again with each try, every 5 minutes: turn the copy off until that is mended |
| `the source answers 400`, `422`, `413`, or `the source took none of the lines` | the request is halved until one line is refused alone, and [that one is skipped](#what-is-never-sent) once one after it is taken. If this stays in the log none is, and nothing is skipped: again as in the first row | the source's own log, its limits for a line |
| `the entry … can't be masked: …`, with its id | again as in the first row: what a line can't have now it could never get later. **All entries after it wait as well,** sign-ins and all, until this is mended or the entry is older than `max_age`; then it is skipped and counted, and the rest goes on | save the redaction policy anew. Or a server of a newer release wrote an entry that this one can't read: finish the update |

The wait is kept in the database and holds for all servers, also after a restart.

## What is never sent

- **Too old.** A PulsusDB takes a line that is older than it keeps logs, answers that all is well, and drops it. Nobody sees that here, so **set `max_age` below the time for which the source keeps logs.** Older entries are skipped in one step and counted, up to 100,000 at a time; `or_more` says that there may be more, and with a `count` of 1 that counting them took too long. The default of 7 days
  is also how long the source may be away without a loss. The audit log itself has them all.
- **Refused.** If the source refuses a line by itself, the entries after it are tried one by one, at most 10. Once one of them is taken it isn't the source but the line: it is tried once more and then skipped, counted, and named in the log by its id (`ids`). Until then it waits, so the newest entry waits for the next one, and so do all if more than 10 in a row are refused: until they are taken, or older than `max_age`. All this goes at the pace of one request a second, and a round that is broken off is gone on with in the next.
- **Not taken.** When the source takes a request but not some of its lines, those are skipped and counted, and the log has the first and the last id of the request. They can't be sent again, as the others would double.

**Clocks.** An entry is never of an earlier time than the one before it. So one server whose clock is ahead moves the entries of all to that time until it has come. One whose clock is more than 5 minutes behind writes entries, on a quiet log, that are already past what a rule looks at. Keep the clocks in step (NTP).

**How long the lines stay** is up to the source. If you have to delete names after some time, set it there.

## Has the log been changed?

Each line has the hash of its entry, and each hash covers all entries before it. Take the `hash` of one recent line and ask:

```sh
pulsus-dash audit check --config /etc/pulsus-dash.yaml --expect a5d17f02…
```

It [finds](audit-log.md#is-the-log-as-it-was-written) an entry that was changed, removed or put in after that line was sent, even if all hashes were written anew. It doesn't find a change in the seconds before the sending, one by somebody who can write to both places, or one of entries that are too old by now. Whoever may write
to the tenant can add false lines: two different lines with one `id` are a sign of that.

## Stopping

Set `audit_copy.enabled` to `false` and restart. What was sent stays at the source. A server that stops gives a request under way 3 seconds to end, so that it isn't sent twice. If it takes longer it is cut off: the next server begins up to a minute later, and sends that batch again.

## Designs

[ENT-019](../../designs/product/11-enterprise.md#ent-019--siem-export), [T11-017](../../designs/technical/T11-postgres-schema.md), [T19-011](../../designs/technical/T19-deployment.md), [T18 §4.9](../../designs/technical/T18-security.md),
[ADR-0106](../../designs/adr/0106-the-audit-log-tells-everything-to-administrators.md).
