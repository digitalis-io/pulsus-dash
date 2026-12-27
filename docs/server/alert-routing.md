# Alert routing: the notification policy tree

Each organisation has one **notification policy**: a versioned tree that routes every alert to
receivers (contact points) and groups alerts into notifications (#575, ALR-072, ALR-074), with its
inhibition rules (#635). The
[dispatcher](alert-dispatcher.md) routes by it; the routing simulator routes by the same compiled
tree (`policy.Compiled.Route`), so a simulation is what the dispatcher does. The code is
`internal/alerting/policy` (model, parser, validation, compiled tree, service) and
`internal/gateway/policies.go` (the routes). The app's screen is **Alerts › Routing**
([Alerts](../client/alerts.md#routing-764)).

This page is item 6d of the [alerting reading order](alerting.md#reading-order). The user's view
is [Alerting](../user/alerting.md#routing-notifications); the operator's is
[Operating alerting](../operations/alerting.md#upgrading-to-schema-17).

Design: [ADR-0077](../../designs/adr/0077-policy-groups-by-receiver-and-label-set.md) (groups by
receiver and label set, the dispatcher-assigned cutover and its chunked form, durations,
inhibition),
[ADR-0076](../../designs/adr/0076-notification-episodes-and-lineages.md) (episodes, lineages),
[ADR-0080](../../designs/adr/0080-incident-groups-wait-for-the-grouper.md) (incident groups),
[T16](../../designs/technical/T16-alert-evaluator.md) §4.8 and §4.8.1 (T16-013, T16-025, T16-029),
[T11](../../designs/technical/T11-postgres-schema.md) §4.6.

## The tree

```json
{
  "receiver": "ops-pager",
  "groupBy": ["alertname", "service"],
  "groupWait": "10s", "groupInterval": "5m", "repeatInterval": "4h",
  "routes": [
    {"name": "database", "matchers": [{"name": "team", "op": "=", "value": "db"}],
     "receiver": "db-pager", "groupWait": "30s", "continue": true, "routes": []},
    {"name": "noise", "matchers": [{"name": "severity", "op": "=~", "value": "info|debug"}],
     "groupBy": [], "repeatInterval": "1d"}
  ]
}
```

| Rule | Semantics |
|---|---|
| Walk | The root matches every alert. Its children are tried in order; the first that matches wins unless it has `continue: true`, which lets the later siblings try too. A matched node descends into its own children; when none of them matches, the node itself is the match. One alert can match several nodes (with `continue`). |
| Matchers | All of a node's matchers must hold. `=` and `!=` compare the value; `=~` and `!~` are RE2 regexes anchored at both ends (`^(?:v)$`). A missing label reads `""`, so `env=""` matches alerts without `env`. |
| Inheritance | `receiver`, `groupBy` and the three timings are inherited from the parent when unset; `matchers` and `continue` never are. The root's unset settings are the defaults: `groupBy ["alertname"]`, `10s`, `5m`, `4h` (T16-025). A root without `receiver` routes to `@default`, the organisation's default contact point. |
| `groupBy` | Label names; a label an alert lacks is left out of its group labels. `["..."]` groups by every routing label and cannot be mixed with names. `["@incident"]` makes one group per incident and receiver ([below](#routing-by-incident)); it cannot be mixed with names either. `[]` makes one group per receiver. |
| Routing labels | The alert's series labels plus `alertname` (the rule title), `pulsus_rule_uid`, `alertstate=firing`, `pulsus_state` (`firing`, `nodata` or `error`) and, unless the series has one, the rule's `severity`, read when an episode opens and at a switch. |

**Durations** are `<int><unit>` terms in the order `y` (365 days), `w`, `d`, `h`, `m`, `s`, `ms`,
each unit at most once: `1h30m`, `500ms`, `2w`. They are exact and stored as written. Each is at
most 365 days; `groupInterval` is at least `1s`, and the effective `repeatInterval` of every node is
at least its effective `groupInterval` (ADR-0077).

### Limits and errors

A refused tree is a 400 with `fields: [{pointer, message_key}]`, sorted by pointer:

| Limit | Value | Key |
|---|---|---|
| Body | 1 MiB | 413 `policy.limits.size` |
| Routes; depth | at most 500 routes; 12 levels below the root | `policy.limits.routes`; `policy.limits.depth` |
| Matchers | at most 32 per route | `policy.limits.matchers` |
| Matcher name; value | `^[a-zA-Z_][a-zA-Z0-9_]{0,127}$`; at most 1024 bytes, no NUL | `policy.matcher.name`; `policy.matcher.value` |
| Regex | at most 512 bytes and valid RE2; at most 2 000 instructions; 100 000 per tree | `policy.matcher.regex`; `policy.matcher.too_complex`; `policy.limits.regex_total` |
| `groupBy` | at most 32 distinct label names, or exactly `["..."]`, or exactly `["@incident"]` | `policy.group_by.invalid` |
| Durations | syntax; range and floors | `policy.duration.invalid`; `policy.duration.range` |
| Root | no `matchers` or `continue` | `policy.root.invalid` |
| Receiver | a live contact point uid | `policy.receiver.unknown` |
| Shape | an unknown or case-variant member, a repeated member, `null`, a wrong type, a name over 64 characters | `policy.schema.invalid` |
| Inhibition rules | at most 100 | `policy.limits.inhibit` |
| A rule's sides | at most 32 matchers each, checked as a route's | `policy.limits.matchers` and the matcher keys |
| A rule's `equal` | at most 32 distinct label names | `policy.inhibit.equal` |
| A rule's `name` | at most 64 characters | `policy.inhibit.name` |

### Ids and keys

| Key | Definition |
|---|---|
| matcher set | `{` + the matchers' texts `name op "value"` (the value quoted as Go's `strconv.Quote`), sorted bytewise, joined by `,` + `}` |
| route key | the parent's key + `/` + the set (`#n` appended for the n-th earlier sibling with the same set); the root's is `{}` |
| route id | `r` + 16 hex of SHA-256(`"rk1\x00"` ‖ route key): reordering matchers keeps it; adding a sibling with a new set changes no other id |
| receiver reference | the matched node's inherited `receiver` uid, or `@default` |
| group key | `r1|<ref>|{k="v",…}`, the group labels sorted and quoted; the interim route's `default:{rule="<uuid>"}` has no `|`, so the two never collide |
| incident group key | `r1|<ref>|@incident=<incident id>` (#694): an incident's group at a reference |
| rule fallback key | `r1|<ref>|@rule=<rule id>` (#694): an episode at an incident node without an incident |
| group hash | SHA-256(`"g2\x00"` ‖ group key) |
| wire fingerprint | in a routed group, 16 hex of SHA-256(`"fp1"` ‖ rule id ‖ labels hash), so two rules with the same series labels differ; a legacy group keeps 16 hex of the labels hash |
| inhibition rule id | `i` + 16 hex of SHA-256(`"ik1\x00"` ‖ source set ‖ `"\x00"` ‖ target set ‖ `"\x00"` ‖ the sorted `equal` names joined by `,`), `#n` appended for the n-th earlier rule with the same key (#635) |

Neither incident key contains `|{`, so they never collide with a label group's key. A group is a
**(receiver reference, group labels)** pair: a group keeps its key, its lineage and
its notifications as long as its reference and labels do. `@default` and an explicit uid naming
the same contact point are two groups.

## Inhibition rules

An inhibition rule (#635, ALR-072) stops a **target** alert from paging while a **source** alert
is active. The rules are part of the policy document (`inhibitRules`), so they are saved,
versioned, audited, imported and switched to with the tree:

```json
{"inhibitRules": [{"name": "node down mutes its pods",
  "sourceMatchers": [{"name": "alertname", "op": "=", "value": "NodeDown"}],
  "targetMatchers": [{"name": "severity", "op": "=~", "value": "warning|info"}],
  "equal": ["node"]}]}
```

| Rule | Semantics |
|---|---|
| Target | The alert matches every `targetMatchers` matcher (`[]` matches every alert). |
| Source | An active episode of the organisation (any group, any state) that matches every `sourceMatchers` matcher and has the target's value for each `equal` label (a missing label reads `""`). |
| Two-sided | When the target matches `sourceMatchers` too, sources that also match `targetMatchers` are skipped: an alert never inhibits itself, and a set of alerts that are all sources and targets never mutes itself. |
| Result | The first rule (in order) with a source inhibits; the reported source is the one with the lowest alert key. |
| Labels | A source's and a target's labels are their routing labels, with the rule's title and severity **in effect at the deadline** (below). |
| Silences | Not sources (unlike some other systems), nor are paused rules' copies until they resume. |

`Compiled.Inhibits` is the one inhibitor: the dispatcher calls it at each deadline and the
simulator calls it too, so the two agree (`itest:routing-simulator-parity`).

**At a deadline W** the dispatcher reads the sources in effect at W from `inhibit_sources` (every
episode's labels and state, versioned over time by the ingest), drops the sources of rules deleted
at W, and labels each with its rule's head in effect at W (the version of greatest number whose
`effective_at` is at or before W). A target that is inhibited is not paged; one already sent is
**carried**: kept as sent, not listed as firing, and resolved when it ends. Details are on the
[dispatcher's page](alert-dispatcher.md#inhibition).

## Used-by

`GET /api/dash/v1/alerting/contact-points/{uid}/used-by` (ALR-063) lists what uses a contact
point: the routes of the routed and head versions that place alerts under it, and the rules that
use it. See [contact points](contact-points.md#used-by-and-a-confirmed-delete) for the answer
and the confirmed delete.

| Part | Rule |
|---|---|
| Routes | Every node (the root too) whose placement reference is the contact point: its uid, an owner node's `@owner:<uid>`, and while it is the organisation's default, `@default` and `@owner:@default` (`viaDefault`). At version 0, the built-in root. |
| Rules | The first basis that applies: **observed** (a `rule_routes` row: the dispatcher placed the rule's alert at a listed route of the routed version), **predicted** (the routing walk reaches a listed node through matchers on labels the rule fixes), **possible** (it reaches one only through a matcher on a label the rule does not fix). |
| Known labels | The rule's spec `labels` (they override the query's), `alertname`, `pulsus_rule_uid`, `alertstate=firing`. Everything else is unknown, `severity` unless the spec's `labels` set it and `pulsus_state` included. A matcher on an unknown label is unknown; a definite failure, or an earlier non-`continue` sibling that definitely matches, excludes a node. |
| Scope | A caller who does not read every rule (T16-036) sees only the rules it reads: `scope: "readable"`, no `groups`, `complete: false`; unreadable rules are never listed or counted. |
| Digest | `sha256:` + SHA-256(`"ub1\n"` ‖ scope ‖ the sorted `routeId@version` ‖ the sorted visible `uid:basis` ‖ `deletable`): what a delete confirms. |

## YAML import and export

A route block written for other alerting systems imports into the tree (#635, T16-025):

| YAML | Tree |
|---|---|
| `receiver` | A live contact point by uid, else the one with that name (else 422 `policy.import.receiver_unknown`, or `…receiver_ambiguous` for two). The root's receiver naming the default contact point is stored as no receiver (`@default`). |
| `group_by` | As written; an omitted root `group_by` is `[]` (one group per receiver). |
| `group_wait`, `group_interval`, `repeat_interval` | The text as written (checked as the API's durations); an omitted root timing stays unset: the root then waits 10 s, 5 min and 4 h (T16-025). |
| `matchers`, `match`, `match_re` | Matchers: `name op value` strings (`=`, `!=`, `=~`, `!~`; a value double-quoted with escapes, or bare), several per item in braces `{a="b", c="d"}`; `match` as `=`, `match_re` as `=~`, each sorted by name; anything else is `policy.import.matcher`. |
| `continue`, `routes`, `name`, `owner_of_origin` | As the tree's (`name` and `owner_of_origin` are this product's fields; the export writes them when set). |
| `inhibit_rules` | `source_matchers`, `target_matchers`, `equal`, `name`, and the older `source_match(_re)` and `target_match(_re)`. |
| `mute_time_intervals`, `active_time_intervals`, any other key | 422 `policy.import.unsupported` at its pointer. |
| Top level | `route` (with `inhibit_rules`), or a bare route block. Other top-level keys (`global`, `receivers`, …) are not imported and are listed in `ignored`. |
| Reader | One plain YAML document: anchors, aliases, repeated keys, other tags or several documents are 400 `policy.import.yaml` with the line. |

The converted tree is validated as a save is; every refused field comes back in a 422
`{error: {fields: [{pointer, message_key, line}]}}` with the document line it came from.

The **export** (`GET …/notification-policy/export[?version=routed|head]`) writes the head (or the
routed version) back as `route:` and `inhibit_rules:`: the root's receiver is the default contact
point's uid when it has none, only the fields set are written, durations as stored. Importing an
export changes nothing (`changed: false`), except for two roots: one without `groupBy`, which groups by
`alertname`, is written without `group_by` and read as `[]`; and one that names today's default contact
point by its uid is read as "the default".

The Routing page (#764) uses the dry run only: it shows the tree the dry run answers, then saves that
tree with `PUT …/notification-policy?newRoutes=asWritten`, which is audited as
`notification_policy.update`. A commit converts the file again, and the same file can then give another
tree: a root `receiver` that names today's default contact point is stored as "the default".

## The API

The routes are organisation-scoped and check the permission below ([Authorization](authorization.md)).

| Route | Permission | |
|---|---|---|
| `GET /api/dash/v1/alerting/notification-policy` | `alert.policy.read` | `{policy, version, etag, routedVersion, updatedAt?, updatedBy?, builtIn}` and `ETag`. Before the first save, version 0 is the built-in interim route (`groupBy ["pulsus_rule_uid"]`, `10s`/`5m`/`4h`, the default contact point) with `builtIn: true`. `routedVersion` is the version the dispatcher routes by. Each route carries its read-only `id`. |
| `PUT …/notification-policy` | `alert.policy.write` | `If-Match: "<version>"` (`"0"` for the first save; required: 428 without, 400 for a weak or malformed tag). `?newRoutes=asWritten` stores the tree as sent, without the [new-route default](#the-api); any other value is 400. 200 `{policy, changed}`; an unchanged tree writes nothing (`changed: false`); 409 `{error, current}` when the head moved; 400; 413; 503. |
| `POST /api/dash/v1/alerting/routing/simulate` | `alert.policy.read` | `{labels: 1 to 64 pairs, version?: "routed" (default) | "head", policy?: <tree>, sources?: [labels]}` → `{version, draft, matches: [{routeId, at, routePath, name, receiver: {ref, uid, name, missing}, groupBy, groupLabels, groupKey, timings: {groupWaitMs, groupIntervalMs, repeatIntervalMs}}], trace: [{routeId, at, depth, evaluated, matched, continue, failed?: {matcher, value}}], inhibition: {scope, note?, inhibitedBy: {id, name, source} | null, rules: [{ruleId, name, targetMatched, targetFailed?, inhibits}]}}`, `Cache-Control: no-store`. `at` is the route's place: the child indexes from the root (`[]` is the root). A draft `policy` is validated as a save is (errors under `/policy`). At version 0 `groupKey` is the interim route's key of the rule named by `pulsus_rule_uid` (`null` without one, or for a value no rule uid can be: not `^[a-z0-9-]{1,40}$`). `sources` (at most 1 000 label sets of 1 to 64 pairs; else 400 `policy.simulate.sources`) replace the live sources; without them the live ones are used (in effect now, labelled with the rules' heads in effect now). A caller who does not read every rule gets `scope: "readable"` and the note "Sources outside your rule scope were not evaluated": the answer is computed from the sources of the rules it reads only, so nothing in it depends on a source it cannot read (T16-036). |
| `POST /api/dash/v1/alerting/routing/destinations` | `alert.policy.read` | Where the rules' alerts go, and what a draft moves ([below](#destinations)). |
| `POST …/notification-policy/import?dryRun=true\|false` | dry run `alert.policy.read`; commit `alert.policy.write` | `application/yaml` body of at most 1 MiB (413; another media type 415). A commit needs `If-Match` (428, 409 stale). 200 `{dryRun, policy, changed, version, diff: {routes, inhibitRules}, ignored, receivers: [{name, uid}]}`; 400 `policy.import.yaml` with `line`; 422 fields with `line`. A commit is a save without the new-route default, audited as `notification_policy.import`. |
| `GET …/notification-policy/export[?version=routed\|head]` | `alert.policy.read` | `application/yaml` with the version's `ETag`; `head` by default. |
| `GET …/contact-points/{uid}/used-by` | `alert.contact.read` | The used-by answer ([above](#used-by)); 404. |

```sh
# Read the head and its ETag.
curl -s -D- "$BASE/api/dash/v1/alerting/notification-policy"
# The first save.
curl -s -X PUT -H 'If-Match: "0"' -H 'Content-Type: application/json' \
  --data '{"groupBy":["alertname","service"],"routes":[{"name":"db","matchers":[{"name":"team","op":"=","value":"db"}],"receiver":"db-pager"}]}' \
  "$BASE/api/dash/v1/alerting/notification-policy"
# Where would this alert go, under the saved head?
curl -s -X POST -H 'Content-Type: application/json' \
  --data '{"version":"head","labels":{"alertname":"Checkout errors","team":"db","service":"checkout"}}' \
  "$BASE/api/dash/v1/alerting/routing/simulate"
```

**The save.** One organisation transaction: the routing advisory lock
(`hashtextextended('pulsus.routing:' || org, 0)`); a head other than `If-Match` is a 409; the tree
is parsed and validated, its receivers against the live contact points; a tree equal to the head
writes nothing; version `head + 1` is inserted (a concurrent insert is a 409); the save is audited
as `notification_policy.create` (the first) or `notification_policy.update` with
`{from, to, routes: {added, removed, changed}, inhibitRules: {added, removed, changed}}` (ids
only, never values); versions below
`min(head − 99, routedVersion)` are pruned. The save never writes the dispatcher's state: the
dispatcher picks the new version up at its next pass (below).

**The new-route default (#694).** A save through the API stores a route whose
id is not in the head (every route at a first save, version 0 having none) and whose `groupBy` is
unset with `groupBy: ["@incident"]`, before the unchanged-head check: new routes page once per
incident. The root, the routes already in the head (an existing `groupBy` unset stays inherited)
and every timing are kept as written (T16-025). Re-saving the head as read writes nothing. The
service option is `policy.Options.IncidentDefault` (`serve` sets it); the routing corpus
(`itest:routing-parity`) and a future import path save trees as written.

**Deleting a contact point** that a listed route of the routed or head version places alerts under
needs a caller who reads every rule and the confirmed used-by digest (#635, [contact
points](contact-points.md#used-by-and-a-confirmed-delete)). One that a version that can still send
(#771: every version from the one in use while a dispatcher works, else the one in use, a begun
switch's target and the newest) or a group's receiver reference names is still refused by the
`contact_points_in_use` trigger (SQLSTATE `PD409`), whichever binary deletes it; the API answers
409 with `hint.reason contact_point_in_use`, `hint.refs {versions, groups}` and `hint.sendingOff`. The trigger takes the same
routing lock, so a delete and a save naming the contact point serialise: exactly one commits.

**In a caller's transaction.** `Service.SimulateTx(ctx, tx, org, labels)` is the routed mode of
the simulator inside a transaction the caller holds: the [notification preview](alert-preview.md)
routes a backtested firing with it, in the same read-only snapshot it renders in, so a policy saved
or routed meanwhile never mixes with the templates it reads. `Simulate` runs the same code in its
own snapshot.

## Destinations

`POST …/routing/destinations` (#764) answers where rules send their alerts, with the dispatcher's
own matchers (`policy.Compiled`), so the app has none. The body is `{policy?, rule?}`, at most 1 MiB:

| Body | Answer |
|---|---|
| `{}` | `routes`: the head's root and routes, depth first, each with `at`, `routeId`, `contactPoint`, `nobody?` and the numbers of rules whose alerts `certain`ly or `possible`-ly come there; `labels`: the rules' label names and values as suggestions (50 of 50) |
| `{policy}` | the same for the draft (validated as a save is, errors under `/policy`), and the rules it changes: `moved`, `mayMove`, `nobody` and at most 200 `rules`, those reaching nobody first, then the moved, each by title |
| `{rule: {uid?, title, severity, labels}}` | that one rule, saved or not, with every route it can be placed at |

`version` is the head the answer is about, `routedVersion` the one alerts follow. A rule is
`{uid, title, labels, depends, now, next?}`: its known labels, the unknown ones that decide it, and
its destinations under the head and under the draft. In a list of changed rules a destination is
listed once per contact point, with its first route.

- **Known labels** are the rule's own, `alertname`, `pulsus_rule_uid`, `alertstate=firing` and
  `severity` (the label, else the rule's: a series that brings its own can differ). An empty title or
  severity, or no uid, is unknown; so is `pulsus_state`. A destination that rests on an unknown label
  is not `certain`.
- **Moved**: every placement is certain in both trees and the contact points differ. **May move**: one
  is uncertain and the two trees, reduced to what the rule's alerts can reach, differ. That may name a
  rule that stays, and never misses one that moves (`TestRuleMovesNeverMissed`), except where a
  series' own `severity`, which wins at dispatch, differs from the rule's.
- **`nobody`** is `no_default`, `missing` or `no_integration` (none enabled). For the owner of the
  origin it is about the fallback.
- **Counted** are the live rules the caller reads (`scope: "readable"` when not all, T16-036); paused
  rules count, rules with notify off do not (T16-029).
- One read-only snapshot, nothing stored or audited, `Cache-Control: no-store`. 400
  `policy.schema.invalid` at the pointer, 413, 503.

## Routing by incident

A node grouping by `["@incident"]` (#694, ALR-074, SCN-006,
[ADR-0080](../../designs/adr/0080-incident-groups-wait-for-the-grouper.md)) sends one notification
per incident and receiver: 14 related alerts of 5 rules on one entity page once. The incident is
the [incident grouper](incidents.md)'s; the [dispatcher](alert-dispatcher.md#routing-by-incident)
waits for the grouper, at most 150 s, then places the episode:

- in its incident's group at the receiver reference, keyed once per (incident, reference) and
  recorded (`incident_routes`), labels `{incident: "INC-n"}`;
- without an incident (a NoData or Error alert never grouped, a deleted rule, or the grouper stalled
  past 150 s), in its rule's fallback group `r1|<ref>|@rule=<rule id>`, recorded; when its incident
  later gets its first group at that reference, it adopts the earliest such fallback group, so
  an incident still has one group per reference.

Placement is sticky: an episode does not move when its incident changes. The timings are the
node's as usual (an imported `groupWait: 30s` waits 30 s, T16-025). The payload carries the
incident's number only (`incident: {id}`), and templates see it as `.Incident.ID`
([templates](templates.md#the-data-model)).

### Merges

When the grouper merges an incident into another (#693, T16-042,
[origins and merges](incidents.md#merges)), routing does not move: nothing is sent for the merge,
and the groups already placed for the merged incident keep their keys (ADR-0077 §3, ADR-0080), so
nobody is paged again. A later episode of an alert that moved to the survivor is placed by its
latest Enter stamp: in the merged incident's group until it re-enters, then in the survivor's. A new
alert joining the survivor uses the survivor's record as before. A human-resolved incident and one
with a sticky member are never merged.

**The simulator** cannot know the incident: an incident node's match shows `groupKey
"r1|<ref>|@incident"` and no group labels. The backtest's group routing (`RouteSets`) counts an
incident node as one group per reference, with the same key.

**The residual.** A new alert whose Enter the grouper did not group within 150 s pages in its rule's
fallback group even when its incident already has a group (`dash_alerting_incident_route_fallback_total{reason="hold_expired"}`).

**The roll.** A previous-release leader cannot load a tree with `@incident` (its validation refuses
the value), so it routes nothing for that organisation until the upgrade completes; save
`@incident` trees once every replica runs this release
([operating](../operations/alerting.md#incident-routing)).

## Routing to the owner of the origin

`ownerOfOrigin: true` on the root or a route (#703 part 1, ALR-073, T16 §4.8.2,
[ADR-0083](../../designs/adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md))
pages the team that owns the incident's origin entity instead of the route's `receiver`:

```json
{ "receiver": "fallback", "groupBy": ["@incident"], "ownerOfOrigin": true, "routes": [] }
```

- **The field.** A boolean, inherited like the timings; the root's default is `false`, and a child
  may set `false` to turn it off below. An effective `true` needs the effective `groupBy`
  `["@incident"]`, else the save is refused with `<node>/ownerOfOrigin
  policy.owner_of_origin.needs_incident` (also for a child that inherits `true` and sets
  `groupBy: ["job"]`). `null` or a non-boolean is `policy.schema.invalid`.
- **Keys.** The node's groups are placed under the reference `@owner:<receiver>`:
  `r1|@owner:fallback|@incident=<incident id>`, and `r1|@owner:fallback|@rule=<rule id>` for a
  rule fallback group. A contact point uid never starts with `@`, so these keys never collide with
  a plain one. The receiver named by `receiver` (here `fallback`) is the **fallback**; it cannot be
  deleted while such a group exists (`409 contact_point_in_use`).
- **The chain.** At each notification the dispatcher asks the ownership seam for the owner of, in
  order: the incident's origin entity (stage 1, [origins](incidents.md#merges)), the alert's entity
  (the `entity_id` label of the earliest alert still firing), and pages the first owner whose
  contact point exists; otherwise the fallback. **The first page fixes the entity**: later origins
  and merges never move the page (T16-042). If the owner of the fixed entity changes, the new owner
  gets a `first` notification with the current firing set and the old owner gets nothing more (no
  resolve either); work already queued for the old owner is refused at the send gate
  ([delivery](alert-delivery.md#the-send-gate)).
- **Until part 2.** The ownership seam is not wired in `serve` yet (#723 maps teams to contact
  points): every owner-of-origin group pages its fallback today, under its `@owner:` key.
- **The simulator** shows `ownerOfOrigin: true` on the match, the fallback as `receiver`, and the
  key `r1|@owner:<receiver>|@incident`; the notification preview renders for the fallback. The
  backtest's group routing keys such a node the same way.
- **The roll.** A previous release's leader refuses a tree with `ownerOfOrigin` (its strict parser)
  and routes nothing for that organisation; save such trees once every replica runs schema 37
  ([operating](../operations/alerting.md#owner-of-origin-routing)).

## How the dispatcher applies a version

The full rules are in the [dispatcher](alert-dispatcher.md#routing); in short:

- **Cutover.** At the start of a pass, an organisation whose head is ahead of its routed version
  gets a boundary B (the leader's clock) and E_B (its newest outbox event id). Until the switch,
  ingest folds only events up to E_B and flushes take only deadlines before B, under the routed
  version. When nothing up to E_B is pending and no deadline before B is left, one fenced
  transaction re-places every open episode under the new version and records it with
  `switched_at = B`. If pre-B work is left at the end of the pass (a failed or still-due group), B
  is dropped (`dash_alerting_policy_cutover_deferred_total`) and a fresh one is assigned next pass.
  Over 2 000 open alert keys the switch is a **chunked cut** (#635): durable, in fenced chunks of
  2 000 keys, the organisation frozen meanwhile, resumed by the next leader with the same B, E_B,
  target and rule heads, and equal to an atomic switch at its first chunk
  ([dispatcher](alert-dispatcher.md#the-chunked-cut)). With no dispatcher at work and nothing going
  by the routed version, the delete of a contact point makes the switch itself (#771).
- **Sticky placement.** An episode is placed when it opens and at a switch only. At a switch, a
  copy in a group whose reference the new version still routes to is kept (with its lineage: no
  re-page); references it no longer routes to are withdrawn silently; new references get copies.
  At the first save the interim route's groups are reference `@default`, so a tree that still
  sends to the default moves nothing.
- **Merged timings.** A group's interval and repeat are the shortest of every route placing a
  copy there; an undecided group's first deadline is lowered to the shortest wait.
- **Per-rule notify.** A rule switched to `notify: false` and back is a fresh `first` for that
  rule's members, in the group's lineage (T16-029).

## Fixtures

`wire/fixtures/routing/*.json` hold 17 trees and 196 cases (labels → the expected references,
route names, group labels and timings), captured once from the reference routing semantics and
stored as data with their SHA-256s in its `README.md`; they are never regenerated from this
code. The trees set the root's `groupBy` and timings. Files 14 to 17 (#635) add inhibition rules,
each case's sources (`active`) and its expected first inhibiting rule (`inhibitedBy`, or `null`).

## Tests

Unit (`go test ./internal/alerting/policy`): `TestValidateTree` (one row per refusal code and the
limits' edges), `TestDurationsLossless`, `TestPolicyKeysGolden` (independently computed vectors),
`TestRoutingFixtures` and `TestFixturesNotGenerated`, `TestRouteDeterministicProperty` (2 000
random trees); `TestPolicyFirstPutGateway` in `internal/gateway`.

Incident groups (#694): `TestValidateIncidentGroupBy`, `TestRouteIncidentMatch`, `TestIncidentKeys`
(unit); `TestSaveNewRouteDefaultsIncident` and `TestSimulateIncidentRoute` (itests); the
dispatcher's are on [its page](alert-dispatcher.md#tests).

Owner of origin (#703, `itest:route-owner-of-origin`): `TestValidateOwnerOfOrigin`,
`TestCompileOwnerRef` (unit), `TestPolicyOwnerOfOriginWire` (`internal/gateway`),
`TestSimulateOwnerRoute` (itest), `TestContactInUseOwnerRef` (`internal/alerting/contacts`), and
`TestSimulatorParity`'s owner case; the dispatcher's and the send gate's are on their pages.

Itests (PG 15 and 16): `TestPolicySaveAndGet`, `TestPolicySaveConcurrent`, `TestPolicyRLS`
(`internal/alerting/policy`); `TestContactPointInUse` (`internal/alerting/contacts`);
`itest:routing-parity` (`TestRoutingParity`: every fixture tree saved, switched and delivered) and
`itest:routing-simulator-parity` (`TestSimulatorParity`) in `internal/alerting/dispatch`; the
dispatcher's routing itests are listed on its page.

Inhibition, used-by and import (#635): `TestValidateInhibit`, `TestInhibitsTable`,
`TestInhibitIDsGolden`, `TestImportConvert` (unit, `internal/alerting/policy`);
`TestImportGateway` (`internal/gateway`); `TestImportRoundTrip` (`itest:policy-yaml-roundtrip`,
`internal/alerting/policy`); `TestSimulatorInhibitParity` (`itest:routing-simulator-parity`),
`TestSimulatorScopedSource`, `TestInhibitRLS` and `TestImportedTimingsDeliver`
(`internal/alerting/dispatch`); the used-by tests (`itest:contact-point-used-by`) are on the
[contact points page](contact-points.md#tests).

Destinations (#764): `TestRulePlacements`, `TestPlacementsAgreeWithRoute` and
`TestRuleMovesNeverMissed` (2 000 random trees each), `TestTraceAt`, `TestLabelSuggestions` (unit);
`TestDestinationsGateway`, `TestSaveAsWrittenGateway` (`internal/gateway`);
`TestDestinationsMoves`, `TestDestinationsNobody`, `TestDestinationsScope`, `TestSaveAsWritten`
(itests); `TestDestinationsMatchDispatcher` (`internal/alerting/dispatch`: over the captured trees,
the destinations are where the dispatcher delivers).

Benches (report-only): `bench:policy-route` is `BenchmarkDestinations` (2 000 rules under two trees
of 500 routes, most matchers unknown; budget 500 ms), `BenchmarkPolicyRoute` (one alert through 500 routes
with regexes; budget 50 µs) and `BenchmarkPolicyInhibit` (one target under 100 inhibition rules over
20 000 sources; budget 50 µs); `bench:policy-cutover` is `TestPolicyCutoverBench` in
`internal/alerting/dispatch`, an itest run with `DASH_BENCH=1` (the pass that switches 20 000 open
episodes in 200 groups; budget 1 s).
