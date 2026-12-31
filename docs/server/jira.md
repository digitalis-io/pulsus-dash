# Jira integration

The Jira integration (kind `jira`, `server/internal/notify/jira`, #757, ALR-055) keeps **one ticket per alert group**
in Jira Cloud or Data Center, Jira Service Management (JSM) included. The first message makes the ticket, an alert
that joins the group adds a comment, and the group's end moves the ticket to its resolved status. It is one-way:
what people do in Jira does not come back.

How a second ticket is avoided is on [its own page](tickets.md). The order and the refusals are
[PagerDuty's](pagerduty.md): the latest notification wins, there are no digests, `sendResolved: false` and the
heartbeat are refused (`contact.delivery.sendResolved.jira`, `contact.isHeartbeat.jira`).

Design: T16 §4.9 (*Jira, as built*), T16-014, T16-015, T16-019, T16-022 and T16-028 in
[T16](../../designs/technical/T16-alert-evaluator.md); ALR-055, ALR-060, ALR-061, ALR-062, ALR-067 and ALR-068 in
[07](../../designs/product/07-alerting.md); T18-021 and T18-030 in
[T18](../../designs/technical/T18-security.md);
[ADR-0088](../../designs/adr/0088-a-tickets-create-is-stamped-before-it-is-sent.md).

## Settings

```json
{"uid": "tickets", "kind": "jira", "settings": {
  "deployment": "cloud", "url": "https://your-site.example.test", "email": "alerts@example.test",
  "token": {"value": "<the account's API token>"},
  "project": "OPS", "issueType": "Task", "resolvedStatus": "Done",
  "extraFields": [{"key": "customfield_10042", "value": "{\"value\": \"Platform\"}"}]}}
```

| Pointer | Rule | Error key |
|---|---|---|
| `/deployment` | `cloud` (default) or `datacenter` | `contact.deployment.invalid` |
| `/url` | required; `https` (or `http` with `egress.allow_http`), no query and no fragment. A path is allowed: a Data Center context path, or `https://api.atlassian.com/ex/jira/<cloud ID>` for a Cloud token with scopes | `contact.url.invalid` |
| `/email` | the token's account: required for `cloud`, refused for `datacenter`; at most 254 bytes, no colon | `contact.email.invalid` |
| `/token` | required; a secret (secret key `token`): 1 to 1,024 visible ASCII characters. Cloud: an API token; Data Center: a personal access token | `contact.token.invalid` |
| `/project` | required; the project's key: capitals, digits and `_` | `contact.project.invalid` |
| `/issueType`, `/resolvedStatus` | required; 1 to 255 characters, as the project names them | `contact.issueType.invalid`, `contact.resolvedStatus.invalid` |
| `/priority` | `auto` (default): from the severity; `none`: not sent | `contact.priority.invalid` |
| `/extraFields/n/key` | at most 20, each once: `customfield_<digits>` or a field's name in letters. Not `project`, `issuetype`, `summary`, `description` or `labels`; `priority` only with `/priority` `none` | `contact.extraFields.key.invalid` |
| `/extraFields/n/value` | 1 to 1,024 bytes. What parses as JSON is sent as JSON, anything else as text (`"5"` in quotes stays text) | `contact.extraFields.value.invalid` |

**The token belongs to its site and account.** `binding`, which only the server writes, is a hash of the URL, the
deployment and the email. A save that keeps the token while one of them changes is refused with
`contact.secret.rebind_required` at `/token`; a test or a send with settings that no longer match is refused too.

## What a person reads

| Part | Value |
|---|---|
| Summary | the notification title, on one line of at most 255 characters. The default is `pulsus.ticket_title`: the rules that fire and the severity, without a state or a count, which would soon be wrong |
| Description | the notification text, then how the ticket will be kept. At most 30,000 characters |
| Label | `pulsus-` and the first 32 digits of the group's incident key: **the mark**. A lost ticket is found by it, so leave it on the ticket |
| Priority, with `auto` | critical `Highest`, error `High`, warning `Medium`, info `Low`, from the worst severity when the ticket is made |
| Comment, a new alert | "New alert in this group. 3 firing now." and the text |
| Comment, an alert that still fires at the end of a [silence](silences.md) | "Still firing after a silence. 3 firing now in this group." and the text. With a new alert in the same message it is the line above |
| Comment, when the history could not be read ([news](tickets.md#news)) | "3 firing now in this group." and the text |
| Comment, the end | "All alerts of this group have ended." and the text; for a group that was re-routed or emptied, that it no longer reports here |

A repeat adds nothing, nor does a change between firing, NoData and Error, and nothing that a person can edit is overwritten. The text is rendered in the
[wiki mode](templates.md#the-wiki-mode).

**Redaction** (T16-019). The summary and the texts are the template engine's redacted outputs, and the severity
passes the policy under its key. The extra fields are the contact point's own settings and are sent as they are.

The stored body holds the whole create request and the comment; at the send one of them is used. The goldens are in
`server/internal/notify/jira/testdata/`.

## The requests

REST API v2, under `<url>/rest/api/2`; Cloud with Basic authentication (`email:token`), Data Center with the token as
the bearer. All go through the [egress policy](egress.md), without redirects, within one timeout. At most 64 KiB of an
answer is read, and none of Jira's text is kept.

| Call | Request |
|---|---|
| Search for the mark | `POST /search/jql` (Cloud) or `/search` (Data Center): `labels = "<mark>" AND statusCategory != Done ORDER BY created DESC` |
| Read the ticket | `GET /issue/<id>?fields=status`. Done: the status's category is `done`, or it is the resolved status |
| Make it | `POST /issue` |
| Comment | `POST /issue/<id>/comment` |
| Close | `GET /issue/<id>/transitions`, then `POST` the first that leads to the resolved status |
| Prove the sign-in | `GET /myself` |

**A dead token.** Jira Cloud treats one as an anonymous caller: a ticket is then 404, a search empty, and a list of
transitions empty. So before any of these counts, `/myself` must answer 200, which it never does for an anonymous
caller. Otherwise its answer is the error, and the ticket's id stays. A create that is refused with 400, 403 or 404
asks too, before a field is named. One proof serves the whole send. A test asks first, so a token without the scope for
it fails there and not months later.

One message is one attempt of at most six requests. The attempt's row keeps the status of the request that decided.
A retry starts at the state that it finds, so after a lost answer a comment may appear twice.

| Answer | Outcome (T16-014) | Reason |
|---|---|---|
| 400 that names a field | failed | `ticket_field:<field>`: one of Jira's own fields or `customfield_<digits>`, never Jira's text |
| 400 else, 401, 403, 404 on a create, 413, 422 | failed | |
| no transition to the resolved status, or a 400 to it | failed; the comment is added all the same | `ticket_not_closed` |
| 409 | `retrying` | `conflict` |
| 429 | `rate_limited`, after `Retry-After` or the backoff | |
| 408, 5xx, a timeout, a lost connection | `retrying`; after a create, [the hold](tickets.md#the-stamp) comes first | |

The two ticket reasons are in the attempt's `reason`. The API gives them as `reason` `ticket_field` with `field`, or
`ticket_not_closed`, in a test's answer and in the [7-day record](contact-points.md#health).

## The life of a ticket

| What happens | The ticket |
|---|---|
| A group starts to fire | is made |
| Another alert joins | gets a comment |
| Some alerts end, a repeat, or a change between firing, NoData and Error | is unchanged |
| All end; the group is re-routed or emptied | gets a comment and is moved to the resolved status |
| The group fires again later | a **new** ticket |
| A silence covers an alert that was told | stays as it is. If the alert still fires at the end, it gets a comment; if it ends in the silence and nothing else fires, the ticket is closed as usual |
| Closed or deleted by hand while the alert fires | is left alone. When a new alert joins, or at the end of a silence on an alert that still fires, a new ticket |
| Moved to another project | is followed by its id |
| The URL is changed, or the integration disabled, removed or deleted | stays open: the form says so |

## Test send

A test proves the sign-in, makes a real ticket marked `[TEST]` with the priority Low, and moves it to the resolved
status: 204 when all went well. It keeps no row in `notify_tickets`. When the ticket was made and a later request failed,
the answer has the `reason` `ticket_open` beside its class and status: the ticket is still open.

## Limits, and what is not verified

- One way. One ticket per alert group. A closed ticket is not reopened: how depends on the workflow.
- No JSM request type, no lists read from Jira, no private CA per integration (use the server's trust store), no OAuth.
- An account that loses *Browse projects*, or a ticket hidden by issue security, looks like a deleted ticket: the
  sign-in is still valid. Each new alert then tries a new ticket, and the end counts as delivered while the old one
  stays open.
- Tests run against a stand-in (`notifytest.JiraSites`) written after the published API. **No real account was used.**
  Not verified against the service:
  - what a create answers to a dead token (the stand-in answers 401, or 400 naming the project; both are handled);
  - that a dead token gets 404 on a ticket, as users report (the proof is right either way);
  - how long the search takes to show a new ticket;
  - whether `&#92;`, `&#93;`, `&#124;` and `\` read well in Cloud's editor, and directly behind an address;
  - Jira's length limits, and status names in another language;
  - whether JSM shows our comments to customers.
