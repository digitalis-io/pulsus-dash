# The audit log as lines

`pulsus-dash serve` can write each entry of the [audit log](../api/audit-log.md) as one line, into its own log or into a file. The log collector on the machine takes it from there, as it takes every other log. So you can search who did what beside everything else, and let an alert rule look at it. It is **off** unless you turn it on. PostgreSQL has the original, and no change ever waits for a line or fails by it.

**Whoever may read the lines reads who did what,** when and from which network address, with the names of boards, folders and saved queries, and of a saved board the titles of its panels, sections and variables, and its title, time range and zone before and after, **also in Personal areas**: on the machine, and wherever the collector sends them. The audit page itself is for administrators alone. So choose by that where the collector sends them: a line of the audit log is known by [its mark](#a-line), and can go to another tenant than the rest.

## Turning it on

Every server must run this release first, and the database needs [migration 60](../server/database.md#schema-migration-60).

```yaml
log:
  audit: stream
```

| `log.audit` | Where the lines go |
|---|---|
| `""` (default) | nowhere |
| `stream` | into the server's own log (standard error): for the journal, and for containers. They have the form of its other lines, `log.format`, and come whatever `log.level` is |
| an absolute path, such as `/var/log/pulsus-dash/audit.log` | to the end of that file, always as JSON. The folder must be there, and the server's user must be able to read and write in it |

The variable is `PULSUS_DASH_LOG_AUDIT`. A restart applies it. Give every server the same, and a collector to each: one server at a time writes, whichever gets to it first, **on its own machine**. A release before this one refuses the key, so take it out before you go back to it.

It begins with the next entry: what was written before gets no line. Turned off and on again it goes on where it was. To leave out what came in between, run `TRUNCATE audit_line_cursors;` as the owner of the database while it is off; `DELETE` removes nothing there, and doesn't say so.

**A copy of the database for tests** has the same entries to come: don't collect its lines among the real ones.

### A file and its rotation

The server makes the file with the mode `0600`, so only its own user reads it. If the collector runs as another one, let the rotation make the file for both; a mode that is there stays. The file is opened for each batch, so after a rotation the server goes on in a new one by itself. For example:

```
/var/log/pulsus-dash/audit.log {
  daily
  rotate 14
  compress
  delaycompress
  missingok
  create 0640 pulsus-dash logcollector
}
```

Leave out `copytruncate`: what is written between its copy and its cut is lost.

## A line

```json
{"time":"2026-12-27T09:00:00.123456Z","who":"Ada","text":"Deleted the board Checkout","owner":"Ada","level":"INFO","msg":"audit","action":"board.delete","change":"delete",
 "who_kind":"user","who_id":"…","token":"ci","token_id":"…","address":"192.0.2.7",
 "kind":"board","name":"Checkout","resource":"checkout","subject":"…","version":12,
 "has_diff":true,"request_id":"…","id":"1798362000123456","org":"…","hash":"a5d17f02…"}
```

| Field | What it is |
|---|---|
| `msg` | Always `audit`, and of no other line of the server: **the mark of the audit log** |
| `id`, `time` | The entry's id and time, as in the [API](../api/audit-log.md). **A line that comes twice is known by its `id`** |
| `who`, `who_kind`, `who_id` | The person, service account, `System` or `Local user`; `who_kind` is `nobody` for a refused attempt |
| `text` | The sentence of the audit page, without who and in whose area: those are `who` and `owner` |
| `owner` | In whose Personal area it is |
| `action`, `change` | What was done, and what kind of change that is |
| `token`, `token_id` | The access token that it was done with |
| `address` | The network address, if [it is known](audit-log.md#network-addresses) |
| `kind`, `name`, `resource`, `subject`, `version` | What it was done to: its kind, its name at the moment of writing, its uid, its id, and the version of a board |
| `values` | What the sentence on the audit page needs beside that, such as the new role |
| `count` | Of refused attempts: how many, which is also in `values` |
| `facts` | Of a board: the short facts of its history, at most 50: which panels, sections, variables and settings changed, by their titles, and the old and the new title, time range, zone or kind (`from`, `to`) |
| `left_out` | `facts`, `values` or the rest of a long name isn't there, so that the line stays short |
| `withheld` | Something of it can't be masked now, as the redaction policy can't be used or a newer release wrote the entry. It isn't in the line |
| `has_diff` | The exact change is on the audit page; the line doesn't have it |
| `request_id`, `org` | The request, as in the server's log; the id of the organisation |
| `hash` | The entry's hash, for [the check](audit-log.md#is-the-log-as-it-was-written): `pulsus-dash audit check --expect HASH` with that of one recent line also finds a log that was written anew as a whole |

A field that is empty isn't there. Passwords, the texts of tokens and secrets, e-mail addresses, and what your redaction policy covers in the names of rules and incidents aren't in it, nor what looks like a login or a token in a name, as in the server's other lines. By the hash somebody can confirm a guess of what is masked. That is accepted: masking is for what is shown.

**No line is longer than 15 KB,** since container runtimes cut a longer one after 16 KB and the journal after 48 KB. The journal also drops lines of a service that writes more than 10,000 in 30 seconds, so there are at most 200 entries a second. If you have set its `RateLimitBurst` lower, set it back for this service.

## The collector

These are examples to begin with: fit the names, addresses and the login to yours. Give the lines a label of their own or of the server, and leave the line itself as it is. The time that they get is then that at which the collector reads them, a few seconds after the entry's own, which is in `time`. So after a standstill an alert rule still sees what comes late.

**OpenTelemetry Collector,** from the file or from the journal:

```yaml
extensions:
  file_storage: {directory: /var/lib/otelcol}   # where it goes on after a restart

receivers:
  filelog/audit:
    include: [/var/log/pulsus-dash/audit.log, /var/log/pulsus-dash/audit.log.1]
    start_at: beginning
    storage: file_storage
    retry_on_failure: {enabled: true, max_elapsed_time: 0}   # waits while the queue below is full
  journald/pulsus-dash:                          # instead, with log.audit: stream
    units: [pulsus-dash.service]
    storage: file_storage
    retry_on_failure: {enabled: true, max_elapsed_time: 0}
    operators:
      - {type: move, from: body.MESSAGE, to: body}   # the server's line alone

processors:
  resource/pulsus-dash:
    attributes: [{key: service.name, value: pulsus-dash, action: upsert}]

exporters:
  otlp_http/logs:                                # otlphttp in older releases
    endpoint: https://pulsusdb.example:3100
    headers: {X-Scope-OrgID: main}
    retry_on_failure: {max_elapsed_time: 0}      # tries until the lines are taken
    sending_queue: {storage: file_storage}       # what waits is on the disk

service:
  extensions: [file_storage]
  pipelines:
    logs: {receivers: [filelog/audit], processors: [resource/pulsus-dash], exporters: [otlp_http/logs]}
```

**Your log collector, if it has `scrape_configs`** and pushes to the log API of the source:

```yaml
clients:
  - url: https://pulsusdb.example:3100/…         # the push address of your source
    backoff_config: {max_retries: 0}             # tries until the lines are taken
scrape_configs:
  - job_name: pulsus-dash-audit
    static_configs:
      - targets: [localhost]
        labels: {service_name: pulsus-dash, __path__: /var/log/pulsus-dash/audit.log}
  - job_name: pulsus-dash                        # instead, with log.audit: stream
    journal:
      labels: {service_name: pulsus-dash}
    relabel_configs:
      - {source_labels: [__journal__systemd_unit], regex: pulsus-dash\.service, action: keep}
```

**As they come, both lose lines when the store is away for long.** The first gives up after 5 minutes and has what waits only in memory, so a restart loses it too; the second gives up after 10 tries, some 8 minutes. They have noted the lines as read by then, and nothing here sends them again. So keep the settings for the tries and the queue that are in the examples. Lines that the store refuses are lost all the same: see the collector's own log. The original is in PostgreSQL.

In containers take `stream`, and what collects the logs of your other containers.

## Finding them

On **Query › LogQL**, with the labels that your collector gives:

```logql
{service_name="pulsus-dash"} | json msg="msg", action="action", who="who" | msg="audit" | who="Ada"
```

With `log.format: text` and `stream` write `logfmt` for `json`. In a query that counts, name the fields as here: by a bare `| json` every line is a series of its own, since `id` and `hash` are never the same.

## Alert rules

[audit-lines-rules.yaml](audit-lines-rules.yaml) has two rules. **First put the labels of your collector in place of `{service_name="pulsus-dash"}`,** then **Alerts › Rules › Import**. They come in paused, in the top folder and for the team `operations`; change that and the limits as you like, and turn them on.

| Rule | Fires | Until |
|---|---|---|
| A board was deleted (`audit-board-deleted`) | within about a minute, once for each board and person: the label `name` is the board, `who` the person | 5 minutes after |
| Many refused sign-ins (`audit-refused-sign-ins`) | when more than 20 sign-ins were refused within 5 minutes, at all servers together. Refused ones are summed up every minute, so it takes 2 to 3 minutes | there are 20 or fewer |

- They look at the tenant of the organisation's data source, so the lines have to be there.
- The Personal boards that are deleted with a person are one entry of their own, `user.boards_delete`, and not in the first rule.
- The first rule's labels are names of boards and people, **also of Personal boards**. They go to whoever gets its notifications, and into the alert history.
- A line that comes twice counts twice, so the second rule can fire a little early.
- No line and no alert that fires or ends makes an entry, so a rule can't set itself off. But acknowledging does: in a rule over **all** entries whose receiver acknowledges by itself, leave those out with `change!="alert"`.

## When something goes wrong

- **Every entry gets its line, and a few get two:** if a server dies or loses the database after the writing and before it could note that, or the writing of up to 200 lines takes longer than a minute and another server has begun on them meanwhile, they are written again, perhaps on another machine. `id` tells.
- **A server dies or hangs while it writes:** the others, or the same one after its start, go on up to a minute later. Nothing else waits for it, and a server that hangs there stops all the same.
- **The server can't write,** or can't read the log: it says `audit_lines_wait` with the `error`, at most once an hour, and tries every 5 seconds; `audit_lines_written` says that this server writes again. What a full disk had taken of a batch is removed from the file; a collector that had read that already may, by its settings for a file that got shorter, send the whole file again (`id` tells) or pass over the beginning of what comes next. So don't let the disk fill up. Meanwhile another server that can write does. All that waited comes then, as long as the audit log [is kept](../user/audit-log.md#how-long-it-is-kept).
- **The collector stands still:** the server doesn't know. The lines stay in the file or the journal, as long as your rotation or the journal keeps them, and the original is in PostgreSQL: read it on the audit page, or export it there. No lines looks like a quiet night, so watch the collector itself.

| Metric, on each server's [admin listener](../server/alerting-status.md#the-admin-listener) | What it is | Alarm |
|---|---|---|
| `dash_audit_lines_waiting` | entries that have no line yet, counted up to 10,000, by any server | above 0 for 15 minutes |
| `dash_audit_lines_last_written_timestamp_seconds` | when this server last wrote lines; 0 if it hasn't since its start | |

## Designs

[ENT-019](../../designs/product/11-enterprise.md#ent-019--siem-export), [T11-017](../../designs/technical/T11-postgres-schema.md), [ADR-0107](../../designs/adr/0107-the-audit-log-goes-out-as-lines.md).
