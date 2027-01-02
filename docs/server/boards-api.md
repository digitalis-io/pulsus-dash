# Boards API

The server stores boards as versioned documents in Postgres and serves them over REST under
`/api/dash/v1`. Each save writes an immutable version and one audit event, with optimistic
concurrency through `ETag` and `If-Match`. The same API keeps the starred and recently viewed
boards of the principal. The contract is in `api/openapi.yaml` (tag `boards`), and the client's
TypeScript types are generated from it.

Boards belong to the organisation: every tenant binding of the organisation sees the same boards. A board
in a [Personal area](#shared-and-personal) is for its owner only.
Each route checks its permission first: `board.read` to look, `board.write` to change
([Authorization](authorization.md)). The user is the author of a version, the actor of the audit event, and the owner of the
starred and recent lists. While sign-in is off every request is the local principal, an administrator:
id `00000000-0000-0000-0000-000000000001`, kind `local`, shown as `Local user`.

The tables are described in [the database page](database.md#schema-migration-2), and the board
tags cache in [migration 4](database.md#schema-migration-4).

<a id="board-spec"></a>

## Board spec v47

A board is a JSON object, called the spec. The server stores it with `schema_version` 47. Version 2
(#64 Part B) adds the optional `vis.thresholds` and `vis.legend` to version 1; version 3 (#173
Part 1) adds the optional `vis.options` and the kinds `barchart` and `pie`; version 4 (#215) adds
the optional `tags`; version 5 (#198 Part 1) adds the widgets: `query` becomes optional, and the
kinds `text` and `clock` come with their options ([widgets](#widgets-text-and-clock-v5)); version 6
(#216 Part 1) adds the `boardList` widget and its options ([board list](#board-list-boardlist-v6));
version 7 (#234 Part 1) adds the `geomap` data kind and its options ([geomap](#geomap-geomap-v7));
version 8, the units version (#290), adds the optional `vis.unit` ([panel units](#panel-units-v8));
version 9, the variables version (#289), adds the optional `variables` ([board variables](#board-variables-v9));
version 10, the legend-name version (#204), adds the optional `vis.legendFormat`
([legend names](#legend-names-v10)); version 11, the legend-list version (#295), adds the legend
mode `list` with its optional `placement` and `value` ([list legends](#list-legends-v11));
version 12, the log-display version (#298), adds a Logs panel's options `wrap`, `order`,
`rowLabels` and `level` ([log display](#log-display-v12)); version 13, the refresh-zone version
(#294), adds the optional `refresh` and `timeZone` ([refresh and zone](#refresh-and-zone-v13));
version 14, the stat-instant version (#292), adds a stat's option `queryType`
([stat query type](#stat-query-type-v14));
version 15, the multi-query version (#204), adds a data panel's optional `queries`, A to D, in
place of its `query` ([multiple queries](#multiple-queries-v15));
version 16, the log-view version (#370), adds a Logs panel's options `minimap` and `prettify`
([log view](#log-view-v16)); version 17, the log-dedupe version (#372), adds a Logs panel's option
`dedupe` ([log dedupe](#log-dedupe-v17)); version 18, the state-timeline version (#170), adds the
data kind `stateTimeline` and its options ([state timeline](#state-timeline-statetimeline-v18));
version 19, the table version (#414), adds the kinds `table` and `bargauge` and their options
([tables](#tables-table-and-bargauge-v19)); version 20, the style version (#405), adds a line's
options `fillOpacity`, `gradientMode`, `stack` and `stackGroup`
([line fill and stacking](#line-fill-and-stacking-v20)); version 21, the histogram version (#208), adds
the data kind `histogram` and its options ([histogram](#histogram-v21)); version 22, the draw-style
version (#406), adds a line's options `drawStyle`, `lineWidth`, `lineStyle`, `dash`, `showPoints`,
`pointSize`, `transform`, `barWidth` and `barAlignment` ([line draw styles](#line-draw-styles-v22));
version 23, the interpolation version (#407), adds a line's options `lineInterpolation`, `nulls`,
`connectBelowMs` and `gapAboveMs` ([line interpolation and missing
data](#line-interpolation-and-missing-data-v23)); version 24, the axes version (#408), adds a
panel's optional `vis.axes` ([value axes](#value-axes-v24)); version 25, the table-instant version,
adds a table's option `queryType` ([table query type](#table-query-type-v25)); version 26, the
gauge version (#430), adds the kinds `gauge` and `bullet` with the options `target` and `bands`
([gauges](#gauges-gauge-and-bullet-v26)); version 27, the colour-by version (#484), adds a line's
option `colourBy` ([line colour by](#line-colour-by-v27)); version 28, the rank version (#543),
adds a PromQL query's and ref's optional `rankBy`, the stable top-k statistic
([stable top-k](../client/panels.md#stable-top-k-543)); version 29, the instant-kinds version
(#551), adds the option `queryType` to the kinds `barchart`, `pie`, `bargauge` and `histogram`
([bar chart, pie, bar gauge and histogram query
type](#bar-chart-pie-bar-gauge-and-histogram-query-type-v29)); version 30, the grouped-bars version
(#434), adds a bar chart's options `groupBy` and `groupMode` ([bar chart
groups](#bar-chart-groups-v30)); version 31, the field-config version (#421), adds a line's and
stat's `vis.fields` ([field configuration](#field-configuration-v31)); version 32, the tooltip
version (#583), adds a line's option `tooltip`, its tooltip's mode and sort ([line
tooltip](#line-tooltip-v32)); version 33, the log-patterns version (#376), adds a Logs panel's
options `mode` and `patternBaseline` ([log patterns](#log-patterns-v33)); version 34, the
series-style version (#565), adds `style` to a line's overrides ([a style per
series](#a-style-per-series-v34)); version 35, the pie-style version, adds a pie's option
`pieStyle` ([pie style](#pie-style-v35)); version 36, the table-fields version (#888), adds `vis.fields`
to a table, whose fields are its columns, and the date units of a column ([a table's
columns](#a-tables-columns-v36)); version 37, the min-step version (#888), adds a query's `dataInterval`
and a data panel's `minStep` ([minimum step and data interval](#minimum-step-and-data-interval-v37));
version 38, the all-listed version (#888), adds a variable's `allMode` ([board
variables](#board-variables-v9)); version 39, the tile-fields version (#565), adds `vis.fields` to the kinds
`gauge`, `bullet`, `bargauge`, `barchart` and `pie` ([tiles, bars and slices](#tiles-bars-and-slices-v39)); version 40, the
description version (#888), adds a panel's optional `description` ([below](#descriptions-v40)); version 41, the legend-table version (#888), adds a
legend table's `placement` and `columns` and the `sort` of a table or a list ([legend tables](#legend-tables-v41)); version 42, the
field-colour version (#888), adds a `colour` to the field configuration of a line, stat, bar gauge, bar chart and pie ([colours](#a-colour-of-its-own-v42)); version 43, the
field-mappings version (#423), adds value `mappings` to the field configuration of every kind that takes one ([value mappings](#value-mappings-v43)); version 44, the field-thresholds
version (#422), adds a field's own `thresholds`, and thresholds in percent ([thresholds of a field's own](#thresholds-of-a-fields-own-and-in-percent-v44)); version 45, the colour-by-value
version (#422), adds the `colour` by value of a bar gauge, and a `colour` for all of its bars ([colours](#a-colour-of-its-own-v42)); version 46, the text version (#888),
adds the variable kind `text` and its `pattern` ([board variables](#board-variables-v9)); version 47, the shown version, adds a data panel's `vis.shown`.
Each version is otherwise the same as the one before (see
[Versions and the upcaster](#versions-and-the-upcaster)).

```json
{
  "title": "Service overview",
  "time": { "from": "now-6h", "to": "now" },
  "tags": ["team:payments", "prod"],
  "panels": [
    {
      "id": "p-1",
      "title": "Request rate",
      "grid": { "x": 0, "y": 0, "w": 6, "h": 8 },
      "query": { "lang": "promql", "text": "sum(rate(http_requests_total[5m]))" },
      "vis": { "kind": "line" }
    }
  ],
  "sections": [
    { "id": "s-1", "title": "Latency", "collapsed": true, "panels": [] }
  ]
}
```

| Field | Type | Rule |
|---|---|---|
| `title` | string, required | not empty after trimming; at most 200 characters |
| `time` | object, optional | the saved time range: `from` and `to`, both required (IA-002). Omit the key for none; `null` is refused |
| `time.from`, `time.to` | string | `now`, `now/d`, `now-<n><unit>` (`n` 1–99999, unit `s`, `m`, `h`, `d` or `w`), or an RFC 3339 time with minutes, optional seconds and milliseconds, and `Z` or an offset |
| `tags` | array, optional (v4) | 0 to 16 unique tags, each `^[a-z0-9][a-z0-9_.:/-]{0,63}$` (the `AnnotationTag` of the annotations API). Their order is kept; `[]` is the same as no key (the canonical form drops it); `null` is refused. The list's search and tag filter match them ([listing and search](#listing-and-search)) |
| `panels` | array, required | the ungrouped panels, drawn above the sections |
| `sections` | array, required | at most 50 |
| `sections[].id` | string | `^[a-z0-9-]{1,40}$`, unique in the board |
| `sections[].title` | string | at most 200 characters |
| `sections[].collapsed` | boolean | a collapsed section renders and queries nothing |
| `sections[].panels` | array | the section's panels, in their own grid |
| `panels[].id` | string | `^[a-z0-9-]{1,40}$`, unique in the board (panels and sections share one namespace) |
| `panels[].title` | string | at most 200 characters |
| `panels[].description` | string, optional (v40) | 1 to 2 000 characters of Markdown ([below](#descriptions-v40)) |
| `panels[].grid` | object | `x` 0–11, `w` 1–12, `x + w` ≤ 12, `y` 0–9999, `h` 1–100, all integers. The grid has 12 columns; two panels of the same grid (the top level, or one section) must not overlap |
| `panels[].query` | object; required on a data panel unless it has `queries`, refused on a widget (v5) | `lang` `promql` or `logql`; `text` at most 16 384 bytes |
| `panels[].queries` | array, optional (v15) | 2 to 4 queries `{ref, lang, text, legendFormat?}` in place of `query` ([below](#multiple-queries-v15)); refused on a widget and on a `logs` panel |
| `panels[].vis` | object | `kind`: a data kind `auto`, `line`, `bars`, `heatmap`, `stat`, `logs`, `barchart`, `pie` or `geomap` (v7), or a widget `text` or `clock` (v5), or `boardList` (v6). The web client draws `barchart` (#173 Part 3b), `pie` (#175; [pies](../client/panels.md#pie-and-donut-175)) and `geomap` ([map panels](../client/boards.md#map-panels-234-part-1)); nor `text`, `clock` and `boardList` yet ([widgets](../client/widgets.md)) |
| `panels[].vis.thresholds` | object, optional | `direction` `above` or `below`, and `steps`: 1 to 8 objects of `value` (a number: 0, or 1e-9 ≤ \|value\| ≤ 1e15; no two equal), `state` (`watch`, `degraded` or `failing`) and `label` (at most 200 characters; `""` shows the value). Valid on every data kind; drawn on line, bars and stat. Refused on a widget |
| `panels[].vis.legend` | object, optional | `mode` `table`, `list` (v11) or `hidden`; absent means `table`. A `list` may set `placement` and `value` ([below](#list-legends-v11)). Refused on a widget |
| `panels[].vis.unit` | object, optional (v8) | the panel's unit, `PanelUnit`: `id` required, `suffix` with `custom` only ([below](#panel-units-v8)). Valid on every data kind; refused on a widget |
| `panels[].vis.legendFormat` | string, optional (v10) | the series name template, such as `{{instance}} select`: 1 to 256 code points ([below](#legend-names-v10)). Valid on every data kind; refused on a widget |
| `panels[].vis.shown` | string, optional (v47) | how many of its series the panel shows at first (VIZ-153): `top10`, `top20`, `top50`, `top100` or `range`; absent: all. Any other value is `board.shown.invalid`. Valid on every data kind, where a kind without such a choice shows all; refused on a widget (`board.json.unknownKey`) |
| `panels[].vis.options` | object, optional | the kind's options, every key optional (below). `{}` is valid on every kind; `null` is refused |

#### `vis.options` (v3)

Which keys a kind allows, their types and their values (T22 §6.1). Any other key is
`board.json.unknownKey`, whatever its value. The server reads the members of `vis` in any order:
`options` may come before `kind`.

| Key | Type | Values | Kinds |
|---|---|---|---|
| `reducer` | string | `last`, `first`, `mean`, `min`, `max`, `sum`, `count` | auto, barchart, geomap, pie, stat |
| `baselineOffset` | string | `1h`, `1d`, `7d`, `28d` | barchart, stat |
| `categoryBy` | string | `""` (use the effective label), or a label name `^[A-Za-z_][A-Za-z0-9_.]{0,99}$` | barchart, pie |
| `sort` | string | `valueDesc`, `valueAsc`, `label`, `none` (a board list has its own values, [below](#board-list-boardlist-v6)) | barchart, pie, stat |
| `orientation` | string | `horizontal`, `vertical`; on stat also `auto` | barchart, stat |
| `valueLabels` | boolean | | barchart |
| `min`, `max` | number | \|v\| ≤ 1e15; when both are set, `min` < `max` | barchart, stat |
| `donut` | boolean | | pie |
| `pieStyle` | string | `clean`, `dial`, `raised`, `3d` ([pie style](#pie-style-v35)) | pie |
| `labels` | string | `percent`, `value`, `name`, `none` (a geomap has its own values, [below](#geomap-geomap-v7)) | geomap, pie |
| `parts` | boolean | | auto, pie |
| `layout` | string | `single`, `grid` (the web client draws a `single` stat of several series as a grid, #174) | stat |
| `colourMode` | string | `value`, `background`, `none` | stat |
| `textMode` | string | `auto`, `value`, `valueAndName`, `name`; not `value` with `layout` `grid` | stat |
| `graphMode` | string | `sparkline`, `none` | stat |

`line`, `bars`, `heatmap` and `logs` allow no key. Depth options (`perspective`, `projection`,
`depth`, `tilt`, `shadow`, `3d`) are never allowed (T22-002). The keys are held in one table on
each side (`internal/spec/shape.go`, `client/src/boards/options.ts`), and both suites compare it
with `api/fixtures/board-spec/option-keys.json`: each key's type, the members of the object keys
(`zones` items and `countdown`: required strings; the geomap's `location`, `size` and `view`: typed,
each required or optional, in `objectMembers`), the keys that may be `null` (`nullable`) and the
keys of each kind.

#### Widgets: `text` and `clock` (v5)

A widget is a panel without a query (T24-002, T24-003): a `text` panel shows Markdown or code, a
`clock` panel shows the time in up to 12 zones. A widget has no `query` (one is refused with
`board.panel.query.forbidden`), and every data panel needs one (`board.panel.query.required`).
`thresholds` and `legend` are refused on a widget (`board.json.unknownKey`). Its `vis.options`
keys, every one optional (T24 §5.1):

| Key | Type | Values | Default | Kinds |
|---|---|---|---|---|
| `mode` | string | `markdown`, `code` | `markdown` | text |
| `content` | string | at most 65 536 UTF-8 bytes | `""` | text |
| `language` | string | `plaintext`, `json`, `yaml`, `sql`, `promql`, `logql`, `go`, `shell`; only with `mode` `code` | `plaintext` | text |
| `zones` | array | 1 to 12 objects `{tz, label}`, both required strings: `tz` `""` (the Context zone) or a zone name ([zones](#clock-zones)), no two the same; `label` at most 64 characters (`""` shows the city) | `[{"tz":"","label":""}]` | clock |
| `hourCycle` | string | `auto`, `h12`, `h23` | `auto` | clock |
| `seconds` | boolean | | `false` | clock |
| `date` | boolean | | `true` | clock |
| `countdown` | object | `{to, label, after}`, all required strings: `to` an RFC 3339 time with seconds and `Z` or an offset (`2026-11-26T14:00:00+09:00`, fractions up to 9 digits) naming a real time (29 February only in leap years, hour 0–23, minute and second 0–59, offset at most 23:59); `label` 1 to 64 characters; `after` `countUp` or `hide` | absent: no countdown | clock |

The defaults are the client's (`client/src/widgets/spec.ts`): the server stores only the keys that
are sent. `text` allows only `mode`, `content` and `language`; `clock` only the other five.

#### Board list: `boardList` (v6)

A board list is a widget (no `query`, no `thresholds` or `legend`, as above) that lists boards: the
principal's Starred or Recent boards, a title search, or the boards with one tag (T24-020, T24-021).
Its `vis.options` keys, every one optional (T24 §5.5):

| Key | Type | Values | Default |
|---|---|---|---|
| `mode` | string | `starred`, `recent`, `search`, `tag` | `starred` |
| `query` | string | at most 100 characters, no control character (U+0000–001F, U+007F–009F); only with `mode` `search` (`""` included) | `""` |
| `tag` | string | a tag `^[a-z0-9][a-z0-9_.:/-]{0,63}$`; required with `mode` `tag`, refused otherwise | absent |
| `limit` | number | a whole number from 1 to 50 (`10`, `1e1`; not `2.5`) | `10` |
| `sort` | string | `default`, `incidents` | `default` |

`mode` and `sort` are shared keys: on a `boardList` they take these values, on `text` (`mode`) and
the charts (`sort`) their own. The rules, in key order (`sort`, `mode`, `query`, `tag`, `limit`):

| Key | Valid when | Else, at `…/vis/options/<key>` |
|---|---|---|
| `sort` | `default` or `incidents` | `board.options.sort.invalid` |
| `mode` | `starred`, `recent`, `search` or `tag` | `board.options.mode.invalid`; then `query` and `tag` are checked only for their own form, not against the mode |
| `query` | at most 100 code points, no control character, and the mode (absent is `starred`) is `search` | `board.options.query.invalid` |
| `tag` present | a valid tag and the mode is `tag` | `board.options.tag.invalid` |
| `tag` absent | the mode is not `tag` | `board.options.tag.invalid` at `…/tag` |
| `limit` | a whole number from 1 to 50 | `board.options.limit.invalid` (a string is `board.json.type`) |

A string with U+0000 is `board.string.nul` first. The query rule is the `q` rule of
[listing and search](#listing-and-search) without its minimum length. The defaults are the client's
(`client/src/widgets/boardList/options.ts`); the server stores only the keys sent. `sort:
incidents` is stored as sent; the client ranks in the default order until incident use is known
(T24-023).

#### Clock zones

A zone's `tz` is checked in two steps:

- **Its form, on every read and write.** `""`, or a name of at most 64 bytes matching
  `^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)*$` other than `Local`: `UTC`, `Europe/London`,
  `America/Argentina/Buenos_Aires`, `Etc/GMT+5` and `EST5EDT` have it; `../etc/passwd`,
  `/etc/localtime` and `Europe/London ` (a trailing space) do not.
- **That it exists, on writes only.** A create needs every zone to be a zone of this build: one of
  the names in the `zoneinfo.zip` of the Go toolchain that built the server (the file
  `time/tzdata` embeds), generated into `internal/spec/zones_gen.go`. The set is fixed by the
  build, the same on every replica; the host's zone database and the `ZONEINFO` variable are never
  read. A save checks only the zones the head does not hold already: a zone the head holds (in any
  panel) is kept even if this build no longer knows it, and a newly introduced one must exist. A
  read never checks existence, so a stored head is always readable.

After a Go upgrade, regenerate the set with `go generate ./internal/spec` (in `server/`);
`TestEmbeddedZonesMatchToolchain` fails until the file matches the toolchain. A zone that a newer
tzdata release removes stays valid in every head that holds it. The web client checks the form
only; whether a zone exists is the server's answer (`board.options.zones.invalid` on the zone's
`/tz`).

A board has at most 200 panels in total, counting the panels of every section (SRF-019). No string
may contain U+0000. The request body, including the spec, is at most 2 MiB (T06-021).

### Request bodies

Before a create or an update reaches the handler, the server reads the whole body, at most 2 MiB
(413 `request body too large` otherwise, even when the excess follows a complete JSON value), and
checks its envelope with the same shape rules as the spec:

| Route | Envelope |
|---|---|
| `POST /api/dash/v1/boards` | `{"spec": …}`: `spec` required, no other key |
| `PUT /api/dash/v1/boards/{uid}` | `{"spec": …, "message": "…"}`: `spec` required, `message` an optional string, no other key |

Exactly one JSON object, exact keys and case, no repeated key, no `null`, and nothing after the
object. A refused envelope answers 400 `invalid` with message `invalid request` and `fields` whose
pointers are relative to the body, for example
`{"pointer":"/extra","message_key":"board.json.unknownKey"}`, `/spec` `board.json.required` or
`board.json.duplicateKey`, `""` `board.json.invalid` for trailing data. Nothing is written. The
`spec` value is then checked as described next, with pointers relative to the spec.

#### Geomap: `geomap` (v7)

A geomap is a data panel (it needs a `query`) that places each series on a world map by its
labels (T24 §5.15, [the client's rows](../client/geomap.md#the-map-frames-rows-234-part-1)). Its
`vis.options` keys, every one optional:

| Key | Type | Values | Default |
|---|---|---|---|
| `location` | object | `{mode}` plus the members of its mode only: `auto` (none); `coords` with `lat` and `lon`, the label keys of the latitude and the longitude; `geohash` with `field`, the geohash label; `lookup` with `field` and `gazetteer` (`country`, `region`, `iata` or `cloud`) and, with `region` only, an optional `country` of two upper-case letters (`GB`) that prefixes a value without `-`. Each label key is a label name `^[A-Za-z_][A-Za-z0-9_.]{0,99}$` | `{"mode":"auto"}` |
| `reducer` | string | as above: a range result's series are reduced with it; an instant result has one value | `last` |
| `size` | object | `{by, min, max}`, every member optional: `by` `value` or `fixed`; with the defaults applied, 2 ≤ `min` ≤ `max` ≤ 40 (CSS px radii) | `{"by":"value","min":4,"max":20}` |
| `colour` | string | `group`; `state` only when the panel has `vis.thresholds` with at least one step | `group` |
| `groupBy` | string or `null` | a label name; its values group the markers (colour and pattern) | `null` |
| `symbol` | string | `circle`, `square`, `triangle`, `diamond` | `circle` |
| `labels` | string | `auto`, `none` | `auto` |
| `cluster`, `wheelZoom` | boolean | | `true` |
| `view` | object or `null` | `{lat, lon, zoom}`, all required numbers: \|`lat`\| ≤ 85.0511, −180 ≤ `lon` < 180, 0 ≤ `zoom` ≤ 14; `null` fits the shown markers | `null` |

`groupBy` (here, and a bar chart's from v30) and `view` are the only keys that may be `null`;
`null` and an absent key are one stored value: the server stores the parsed board, so a `null` is read back absent. `perspective`,
`projection`, `depth`, `tilt`, `shadow` and `3d` are `board.json.unknownKey` (the map is honest 2D,
T24-001). Each rule reports one error at its key (`location`, `size` and `view` as a whole), in key
order after the shared keys (`reducer`, `labels`, then `location`, `size`, `colour`, `groupBy`,
`symbol`, `view`):

| Key | Valid when | Else, at `…/vis/options/<key>` |
|---|---|---|
| `location` | a listed mode with exactly its members, each label key a label name, the gazetteer listed and `country` only with `region` | `board.options.location.invalid` (a member of the wrong type is `board.json.type` at it, an absent `mode` `board.json.required`) |
| `size` | `by` listed; 2 ≤ `min` ≤ `max` ≤ 40 with the defaults 4 and 20 for an absent member (`{"min":30}` is refused: the maximum is 20) | `board.options.size.invalid` |
| `colour` | `group`, or `state` with a threshold step | `board.options.colour.invalid` |
| `groupBy` | `null` or a label name | `board.options.groupBy.invalid` |
| `symbol` | listed | `board.options.symbol.invalid` |
| `labels` | `auto` or `none` | `board.options.labels.invalid` |
| `view` | `null`, or inside the bounds above | `board.options.view.invalid` |

The defaults are the client's (`geomapOptions`, `client/src/boards/options.ts`); the server stores
only the keys sent. The web client does not draw a geomap yet (#234 Parts 2–3).

#### Panel units (v8)

`vis.unit` is `PanelUnit`: `{"id": "<id>"}`, or `{"id": "custom", "suffix": "<suffix>"}`
(T22-015, T22-016). The ids, in catalogue order, are those of
`api/fixtures/board-spec/unit-ids.json` (Go `unitIDs`, the client's `UNIT_IDS`):

`count`, `none`, `custom`, `seconds`, `milliseconds`, `microseconds`, `nanoseconds`, `bytes`,
`bytesSI`, `bits`, `bitsIEC`, `perSecond`, `reqPerSecond`, `bytesPerSecond`, `bytesSIPerSecond`,
`bitsPerSecond`, `bitsIECPerSecond`, `percent`, `percentUnit`.

```json
{ "kind": "stat", "unit": { "id": "seconds" } }
{ "kind": "line", "unit": { "id": "custom", "suffix": "rps" } }
```

The server stores the id and the suffix and nothing else: what a unit looks like (its scales,
`/s` after a rate rewrite, a heatmap's counts) is the client's
([panel units](../client/boards.md#panel-units-290)). Thresholds stay in the raw base unit
(seconds, bytes, a ratio). The rules, after the legend and before the options:

| Condition | Pointer | `message_key` |
|---|---|---|
| a `unit` on a widget | `…/vis/unit` | `board.json.unknownKey` |
| `id` not one of the ids above | `…/vis/unit/id` | `board.unit.id.invalid` |
| `id` `custom` without a `suffix` | `…/vis/unit` | `board.unit.suffix.invalid` |
| a `suffix` with any other `id` | `…/vis/unit/suffix` | `board.unit.suffix.invalid` |
| a `suffix` of 0 or more than 16 code points (Go `utf8.RuneCountInString`; a character outside the BMP counts once), or with a Unicode `White_Space` or `Cc` code point (a space, a no-break space, U+3000, U+0085, a tab) | `…/vis/unit/suffix` | `board.unit.suffix.invalid` |

A member other than `id` and `suffix`, a missing `id`, or a value that is not a string is a shape
error (`board.json.unknownKey`, `board.json.required`, `board.json.type`) as anywhere else.

#### Legend names (v10)

`vis.legendFormat` is a text template that names each series the panel shows (T22-018): every
`{{label}}` is replaced by that series' value of `label`, and by nothing when the series has no
such label. The server stores the text as it is and checks only its length; the rendering is the
client's, which shows the series' labels instead of an empty name ([legend names](../client/boards.md#legend-names-204)).

```json
{ "kind": "line", "legendFormat": "{{instance}} select" }
```

The rules, after the unit and before the options:

| Condition | Pointer | `message_key` |
|---|---|---|
| a `legendFormat` on a widget | `…/vis/legendFormat` | `board.json.unknownKey` |
| not a string | `…/vis/legendFormat` | `board.json.type` |
| 0 or more than 256 code points (Go `utf8.RuneCountInString`; a character outside the BMP counts once) | `…/vis/legendFormat` | `board.legendFormat.invalid` |

Any text is allowed within the bound (a NUL is `board.string.nul`, as in every string): braces
that are not a `{{label}}` placeholder are shown as written.

#### List legends (v11)

`vis.legend.mode` `list` draws the legend as a dense list of swatch, name and last value instead of
the table (VIZ-057; [the client](../client/boards.md#list-legends-295)). Two optional members go
with it, and only with it:

| Member | Values | Absent means |
|---|---|---|
| `placement` | `bottom` (under the plot) or `right` (beside it) | `bottom` |
| `value` | `last` (each series' last value) or `none` (names only) | `last` |

```json
{ "kind": "line", "legend": { "mode": "list", "placement": "right", "value": "none" } }
```

The rules, in the legend's place (after the thresholds, before the unit), in this order:

| Condition | Pointer | `message_key` |
|---|---|---|
| `mode` not `table`, `list` or `hidden` | `…/vis/legend/mode` | `board.legend.mode.invalid` |
| `placement` or `value` not a string | `…/vis/legend/placement`, `…/vis/legend/value` | `board.json.type` |
| a `placement` with `hidden` (before v41: with a mode other than `list`) | `…/vis/legend/placement` | `board.json.unknownKey` |
| a `placement` not `bottom` or `right` | `…/vis/legend/placement` | `board.legend.placement.invalid` |
| a `value` with a mode other than `list` | `…/vis/legend/value` | `board.json.unknownKey` |
| a `value` not `last` or `none` | `…/vis/legend/value` | `board.legend.value.invalid` |

#### Legend tables (v41)

A legend `table` may have a place beside the chart and columns of its own, and a `table` or a `list` a first sort (#888,
T22-019; [the client](../client/boards.md#the-legend-table-888)):

| Member | With | Values | Absent means |
|---|---|---|---|
| `placement` | `table`, `list` | `bottom` or `right` | `bottom` |
| `columns` | `table` | 1 to 4 of `min`, `mean`, `max` and `last`, none twice, in any order | `mean`, `max` and `last` |
| `sort` | `table`, `list` | `by`: `series` (the name), `min`, `mean`, `max` or `last`, shown or not; `order`: `asc` or `desc`; both needed | the order of the answer |

```json
{ "kind": "line", "legend": { "mode": "table", "placement": "right", "columns": ["last"], "sort": { "by": "last", "order": "desc" } } }
```

`right` is a wish: a client shows the legend below where the panel is too narrow. A pie, a bar chart and a histogram accept the members
and ignore them. After the rules above:

| Condition | Pointer | `message_key` |
|---|---|---|
| `columns` with a mode other than `table` | `…/vis/legend/columns` | `board.json.unknownKey` |
| `columns` empty, with another name or with one twice | `…/vis/legend/columns` | `board.legend.columns.invalid` |
| a `sort` with `hidden` | `…/vis/legend/sort` | `board.json.unknownKey` |
| another `by` or `order` | `…/vis/legend/sort` | `board.legend.sort.invalid` |

#### Stat query type (v14)

A `stat` panel's `vis.options` may hold `queryType`: `range` (the default: a range query reduced to
the value, with its sparkline) or `instant` (one instant query at the end of the window, no
sparkline; T22-020, the client's [instant stat](../client/boards.md#instant-stat-292)). Any other
kind refuses the key (`board.json.unknownKey`).

```json
{ "kind": "stat", "options": { "queryType": "instant" } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| not a string | `…/vis/options/queryType` | `board.json.type` |
| not `range` or `instant` | `…/vis/options/queryType` | `board.options.queryType.invalid` |

#### Table query type (v25)

A `table` panel's `vis.options` may hold `queryType` too, with the stat's values and rules:
`range` (the default: range queries, reduced per series by the table's reducers) or `instant` (one
instant query per ref at the end of the window; T22-020, the client's
[instant table](../client/boards.md#instant-table)). Version 26 adds it to `gauge` and `bullet`,
and version 29 to `barchart`, `pie`, `bargauge` and `histogram` (below). Every other kind
(`auto`, `line`, `bars`, `heatmap`, `logs`, `geomap`, `stateTimeline` and the widgets) refuses
the key (`board.json.unknownKey`).

```json
{ "kind": "table", "options": { "queryType": "instant" } }
```

#### Bar chart, pie, bar gauge and histogram query type (v29)

A `barchart`, `pie`, `bargauge` or `histogram` panel's `vis.options` may hold `queryType` too
(#551, T22-020), with the stat's values and rules: `range` (the default: range queries, each series
reduced by the panel's reducer, or every sample pooled into a histogram) or `instant` (one instant
query per ref at the end of the window: each series' value is its one sample, and the reducer is
kept but unused; a histogram bins one value per series, T21-012). Instant runs PromQL only: a LogQL
panel with `instant` runs over the range and says so (the client's [instant bar charts, pies, bar
gauges and histograms](../client/boards.md#instant-bar-charts-pies-bar-gauges-and-histograms-551)).
The server checks no language: switching a panel's language never makes a save invalid. A
`rankBy` on an instant panel stays valid (it is unused while the panel is instant).

```json
{ "kind": "histogram", "options": { "queryType": "instant", "binMode": "width", "binWidth": 10 } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| not a string | `…/vis/options/queryType` | `board.json.type` |
| not `range` or `instant` | `…/vis/options/queryType` | `board.options.queryType.invalid` |
| on a kind without the key (for example `geomap`) | `…/vis/options/queryType` | `board.json.unknownKey` |

#### Pie style (v35)

A `pie` panel's `vis.options` may hold `pieStyle`, how the pie is drawn ([T22
§6.5.3](../../designs/technical/T22-value-categorical-and-table-panels.md); the client's
[pies](../client/panels.md#pie-and-donut-175)): `clean`, `dial`, `raised` or `3d`. Absent is `dial`, for boards of every
version; the editor stores only another one.

```json
{ "kind": "pie", "options": { "pieStyle": "raised" } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `pieStyle` not a string | `…/vis/options/pieStyle` | `board.json.type` |
| another value | `…/vis/options/pieStyle` | `board.options.pieStyle.invalid` |
| on another kind | `…/vis/options/pieStyle` | `board.json.unknownKey` |

#### Bar chart groups (v30)

A `barchart` panel's `vis.options` may hold `groupBy` and `groupMode` (#434, [T22
§4.9.2](../../designs/technical/T22-value-categorical-and-table-panels.md#492-board-spec-the-grouped-bars-version)):
`groupBy` names the label whose values split each category into groups (absent or `null`: no
groups, the bar chart as before), and `groupMode` draws them side by side (`grouped`, the default),
stacked (`stacked`) or stacked to 100 % (`percent`). The client's model is in [grouped and stacked
bars](../client/panels.md#grouped-and-stacked-bars-434). The bar chart's keys, in rule order, are
`reducer`, `baselineOffset`, `categoryBy`, `sort`, `orientation`, `valueLabels`, `min`, `max`,
`groupBy`, `queryType`, `groupMode`. A histogram keeps its own `groupBy` (`''` allowed) and
`groupMode` (`stack` or `overlay`, T21 §5); the bar values are never valid there, nor the
histogram's on a bar chart.

```json
{ "kind": "barchart", "options": { "categoryBy": "version", "groupBy": "region", "groupMode": "stacked" } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `groupBy` `''`, not a label name, or equal to a non-empty `categoryBy` | `…/vis/options/groupBy` | `board.options.groupBy.invalid` |
| `groupMode` not `grouped`, `stacked` or `percent` (a histogram's `stack` included) | `…/vis/options/groupMode` | `board.options.groupMode.invalid` |
| `groupMode` with `groupBy` absent or `null` | `…/vis/options/groupMode` | `board.options.groupMode.invalid` |
| `groupMode` not a string | `…/vis/options/groupMode` | `board.json.type` |
| either key on a `pie` (or any kind without it) | `…/vis/options/<key>` | `board.json.unknownKey` |

A kind change (the client's `withKind`, `keepOptions`) keeps a valid value only: to a pie both
go; to a histogram `groupBy` stays and a bar `groupMode` goes; from a histogram `''` and `stack`
go. `keepOptions` then drops a `groupBy` equal to a kept non-empty `categoryBy`, and then a
`groupMode` left without `groupBy`.

#### Field configuration (v31)

A `line` or `stat` panel's `vis` may hold `fields` (#421, [T28
§6](../../designs/technical/T28-field-configuration-and-import.md#6-data--storage)): `defaults`
(`decimals`, `noValue`, and on a line `min` and `max`) and up to 32 `overrides`, each a `match`
(`by` `name`, `regex`, `type` or `query` with exactly its member `name`, `pattern`, `type` or
`ref`) and a `set` of 1 to 24 of `unit`, `decimals`, `min`, `max`, `noValue`, `displayName` and, on
a line, `axisPlacement` (`left`, `right`, `hidden`). How the client resolves and draws them is in
[Field configuration](../client/fields.md); a pattern must be of the portable subset (R1 to R7,
checked here by `portableRegexIssue`: the rules, then Go's `regexp.Compile("^(?:p)$")`).

```json
{ "kind": "line", "fields": { "defaults": { "decimals": 1 },
  "overrides": [ { "match": { "by": "regex", "pattern": "^rx.*" }, "set": { "unit": { "id": "bits" } } } ] } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `fields` on a kind other than `line`, `stat`, (from v36) `table` or (from v39) `gauge`, `bullet`, `bargauge`, `barchart` and `pie` | `…/vis/fields` | `board.json.unknownKey` |
| more than 32 overrides | `…/vis/fields/overrides` | `board.fields.overrides.count` |
| a `set` with no member | `…/overrides/<i>/set` | `board.fields.set.count` |
| `by` unlisted | `…/match/by` | `board.fields.match.invalid` |
| `by`'s member absent | `…/match` | `board.fields.match.invalid` |
| a member other than `by`'s | `…/match/<member>` | `board.json.unknownKey` |
| `name` empty or over 256 code points; `type` or `ref` unlisted | `…/match/<member>` | `board.fields.match.invalid` |
| a pattern refused by R1 to R7 | `…/match/pattern` | `board.fields.regex.invalid` |
| `decimals` not a whole number 0 to 10 | the member | `board.fields.decimals.invalid` |
| `min` or `max` beyond ±1e15; `min ≥ max` in one object (at `max`) | the member | `board.fields.min.invalid`, `board.fields.max.invalid` |
| `noValue` over 64 code points; `displayName` empty or over 256 | the member | `board.fields.noValue.invalid`, `board.fields.displayName.invalid` |
| `axisPlacement` unlisted | the member | `board.fields.axisPlacement.invalid` |
| `axisPlacement`, `defaults.min` or `defaults.max` on a stat | the member | `board.json.unknownKey` |
| `set.unit` | `…/set/unit…` | the `vis.unit` keys |
| a key of a later part (`links`, `hideFrom`) | the key | `board.json.unknownKey` |

The defaults are checked first, then the override count, then each override's matcher and its
properties in member order. A kind change in the client keeps `fields` between these kinds
(without what the new kind refuses) and drops it for any other kind.

#### A style per series (v34)

On a `line`, an override's `set` may hold `style`, the style of the series it matches (#565, [T28
§6](../../designs/technical/T28-field-configuration-and-import.md#6-data--storage)). Its keys and
their rules are those of the panel's `vis.options`: `fillOpacity`, `gradientMode`, `stack`,
`stackGroup`, `drawStyle`, `lineWidth`, `lineStyle`, `dash`, `showPoints`, `pointSize`,
`transform`, `barWidth`, `barAlignment`, `lineInterpolation`, `nulls`, `connectBelowMs` and
`gapAboveMs`. A key that is not there leaves what the series has. `style` counts as one of the 24
properties, whatever it holds.

```json
{ "match": { "by": "regex", "pattern": "^errors" }, "set": { "style": { "drawStyle": "bars", "fillOpacity": 60 } } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `style` on a stat, or in `defaults` | the member | `board.json.unknownKey` |
| `tooltip`, `colourBy` or an unknown key in it | `…/set/style/<key>` | `board.json.unknownKey` |
| `{}` | `…/set/style` | `board.fields.style.invalid` |
| a value its option refuses | `…/set/style/<key>` | `board.options.<key>.invalid` |

`gradientMode` needs `fillOpacity`, `dash` needs `lineStyle` `dash`, and `connectBelowMs` needs
`nulls` `connect`, each in the same `style`. `style` is checked after the other members of `set`.

#### A table's columns (v36)

A `table` panel's `vis` may hold `fields` too (#888, [T28
§6](../../designs/technical/T28-field-configuration-and-import.md#6-data--storage)): its fields are its
columns. `defaults` takes `decimals` and `noValue`; an override's `set` takes `unit`, `decimals`,
`noValue` and `displayName`. A matcher's `name` and `regex` read the column's id or built-in header
(`pod`, `Last #A`; over time the series' name or its label text), `type` is `number`, `string` or
`time`, and `query` the query of a number column. The display name changes the header only: the
options `columns`, `sort` and `filters` go on naming the id. How the client draws them is in
[Tables](../client/tables.md#the-columns-own-names-and-formats-v36).

`set.unit` has two more ids there, which nothing else takes: `dateTime` (the number is milliseconds
since 1970) and `dateTimeSeconds` (seconds).

```json
{ "kind": "table", "fields": { "overrides": [
  { "match": { "by": "name", "name": "Last #B" },
    "set": { "displayName": "Last backup", "unit": { "id": "dateTimeSeconds" }, "noValue": "never" } } ] } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `min`, `max`, `axisPlacement` or `style` in `set`; `min` or `max` in `defaults` | the member | `board.json.unknownKey` |
| `dateTime` or `dateTimeSeconds` as the panel's `vis.unit`, or in an override of a line or stat | `…/unit/id` | `board.unit.id.invalid` |
| a `suffix` beside a date unit | `…/set/unit/suffix` | `board.unit.suffix.invalid` |

#### Tiles, bars and slices (v39)

A `gauge`, `bullet`, `bargauge`, `barchart` and `pie` may hold `vis.fields` too (#565, [T28
§6](../../designs/technical/T28-field-configuration-and-import.md)). A field is a tile, a bar or a slice, by the
name it is drawn with.

| Kind | `defaults` | `set` |
|---|---|---|
| `gauge`, `bullet`, `bargauge` | `decimals`, `noValue` | `unit`, `decimals`, `min`, `max`, `noValue`, `displayName`, as a stat |
| `barchart`, `pie` | `decimals`, `noValue` | `decimals`, `noValue`, `displayName`: bars share one axis and slices one whole, so the unit is the panel's |

```json
{ "kind": "gauge", "unit": { "id": "percent" }, "fields": { "overrides": [
  { "match": { "by": "name", "name": "mem" },
    "set": { "unit": { "id": "bytes" }, "max": 4294967296, "displayName": "Memory" } } ] } }
```

Any other property is `board.json.unknownKey` at the member. How the client draws them is in [Field
configuration](../client/fields.md#tiles-bars-and-slices).

#### A colour of its own (v42)

A field may have a `colour` (#888, T28-004): one of the eight series colours, in place of the one that its level or its key gives it.

| Kind | In `defaults` | In an override's `set` | Tokens |
|---|---|---|---|
| `line`, `barchart`, `pie` | no | yes | `series-1` to `series-8` |
| `bargauge` | yes, for every bar (v45) | yes | `series-1` to `series-8`; or by value |
| `stat` | yes, for every tile | yes | `series-1`, `series-3`, `series-4`, `series-5`, `series-7`: the others read as a warning on a tile |
| `gauge`, `bullet`, `table` | no | no | their colour is a state |

```json
{ "kind": "line", "fields": { "overrides": [
  { "match": { "by": "name", "name": "errors" },
    "set": { "colour": { "mode": "fixed", "token": "series-6" } } } ] } }
```

The mode `fixed` needs a `token`. Where a mode isn't one of the kind's, the colour is refused for its `mode` alone, by which a client
knows a newer board. There is no hex value and no state colour: a token has a value for each
theme, and a line in the colour of a failure would read as one (VL-002, VL-003). A state always wins over the colour, `ok` included.

**By value (v45).** On a `bargauge` the mode may be `value`, without a `token` (#422, T30-002): each bar has the colour of its value on its scale, from the one value ramp that a
line coloured by value has, and with the mode `lcd` each segment that of its place. There is one ramp, so there is no name of a scheme.

```json
{ "kind": "bargauge", "options": { "min": 0, "max": 100 }, "fields": {
  "defaults": { "colour": { "mode": "value" } },
  "overrides": [ { "match": { "by": "name", "name": "spool" }, "set": { "colour": { "mode": "fixed", "token": "series-6" } } } ] } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| a `colour` where the kind has none | `…/defaults/colour`, `…/set/colour` | `board.json.unknownKey` |
| another `mode`; `value` on another kind than a `bargauge` | `…/colour/mode` | `board.fields.colour.invalid` |
| a `token` beside `value` | `…/colour/token` | `board.json.unknownKey` |
| `fixed` without a `token` | `…/colour/token` | `board.json.required` |
| a `token` that the kind doesn't take | `…/colour/token` | `board.fields.colour.invalid` |

#### Value mappings (v43)

A field may have `mappings` (#423, VIZ-141, T28-005): what its values show in place of the number, in which state or colour. Every kind that takes
fields takes them, in `defaults` for all its fields and in an override's `set` for some.

```json
{ "kind": "stat", "fields": {
  "defaults": { "noValue": "no data", "mappings": [
    { "match": { "kind": "value", "value": 1 }, "text": "UP", "colour": { "role": "state", "state": "ok" } },
    { "match": { "kind": "value", "value": 0 }, "text": "DOWN", "colour": { "role": "state", "state": "failing" } } ] },
  "overrides": [ { "match": { "by": "name", "name": "queue" }, "set": { "mappings": [] } } ] } }
```

A list has at most 32. The first one that matches a value counts, whole. An override's list replaces the one before it whole, and `[]` means none for its fields; it is
stored as written.

| `match.kind` | Members | Takes |
|---|---|---|
| `value` | `value` | the number itself, not as it is rounded; in a text column of a table also a text that is that number (`200`, not `007`) |
| `range` | one or both of `gt` or `gte`, and `lt` or `lte` | a number between them |
| `text` | `text`, at most 256 characters | in a text column of a table that very text; `""` an empty cell, whose label is missing or empty |
| `regex` | `pattern`, the [portable subset](../client/fields.md#the-portable-regex-subset) | in a text column of a table a whole text, but never an empty one, not even `.*` |

In a table, the mappings of the `defaults` that are about numbers (`value`, `range`) apply to number columns only, so that a label like `shard="0"` isn't shown as
"DOWN"; those with `text` and `regex` apply to its text columns. An override applies its whole list to the columns that it matches, text columns too.

Nothing matches a value that is missing, not a number or infinite: `noValue` is the text for it. `text` has 1 to 64 characters (code points) and isn't
blank. `colour` is `{ "role": "state", "state": … }` with `ok`, `watch`, `degraded`, `failing` or `unknown`, or `{ "role": "series", "index": … }` with 0, 2, 3, 4 or
6, the series colours that nobody reads as a warning, on every kind. A mapping has a text, a colour or both. A state goes before the one by
`thresholds`; a series colour hides none that isn't OK. A line shows the texts alone, and a gauge and a bullet no series colour: there
the colour is kept, not refused, so that a change of kind keeps the list.

| Condition | Pointer | `message_key` |
|---|---|---|
| more than 32 | `…/mappings` | `board.fields.mappings.count` |
| another `kind`; its member missing, or one of another kind; a range without a bound, with two for one side, or whose low end isn't below its high end; a number over 1e15 in size; a pattern outside the subset; a text over 256 | `…/mappings/<i>/match` | `board.fields.mappings.invalid` |
| a `text` that is empty, blank or over 64 | `…/mappings/<i>/text` | `board.fields.mappings.invalid` |
| a `colour` with another role, state or index, or a member of the other role; neither a text nor a colour | `…/mappings/<i>/colour` | `board.fields.mappings.invalid` |

Of each mapping the first fault is reported. A state timeline has [mappings of its own](#state-timeline-statetimeline-v18) in its `options`, with other members.
An [alert](../user/alerting.md) has none of it: its rule compares the number, and its message has it.

#### Thresholds of a field's own, and in percent (v44)

An override's `set` may have `thresholds` (#422, VIZ-140, T28-003), with the members and rules of the panel's `vis.thresholds`, on a `stat`, `gauge`, `bullet`, `bargauge` and `table`. They judge its fields in place of
the panel's, whole, and are in the field's own unit. There are none in `defaults`: those of all fields are the panel's.

Thresholds may have a `mode`, `"percent"`, on a `stat`, `gauge`, `bullet` and `bargauge`, the panel's and a field's own. A step's value is then a percent, 0 to 100, of a field's range: its own `min` and `max`, else
the panel's `options.min` and `options.max`, else the unit's (0 to 100 for `percent`, 0 to 1 for `percentUnit`). Where one of the two isn't known, or min isn't below max, nothing is judged. Without a `mode` the steps are values.

```json
{ "kind": "gauge", "unit": { "id": "bytes" }, "options": { "min": 0, "max": 500 },
  "thresholds": { "direction": "above", "mode": "percent", "steps": [ { "value": 80, "state": "failing", "label": "" } ] },
  "fields": { "overrides": [
    { "match": { "by": "name", "name": "archive" }, "set": { "max": 1000 } },
    { "match": { "by": "name", "name": "spool" },
      "set": { "thresholds": { "direction": "above", "steps": [ { "value": 10, "state": "failing", "label": "" } ] } } } ] } }
```

Here `archive` is failing from 800 bytes on, `spool` from 10, and every other field from 400.

| Condition | Pointer | `message_key` |
|---|---|---|
| `thresholds` in `defaults`, or in a `set` of another kind | the member | `board.json.unknownKey` |
| `mode` on another kind, a table's column too | `…/thresholds/mode` | `board.json.unknownKey` |
| `mode` other than `percent` | `…/thresholds/mode` | `board.thresholds.mode.invalid` |
| a step in percent under 0 or over 100 | `…/thresholds/steps/<k>/value` | `board.thresholds.value.invalid` |
| the rest | under `…/set/thresholds` | the keys of [`vis.thresholds`](#validation) |

#### Descriptions (v40)

`description` is an optional member of a panel, a data panel or a widget (#888, VIZ-152): what the panel shows, in Markdown. It
has 1 to 2 000 characters (code points) and no control character but the tab and the line feed, so a client normalises `\r\n`
first. Anything else is `board.panel.description.invalid` at `/panels/<i>/description`; `null` is refused, and a section, the
board and a variable have none (`board.json.unknownKey`).

The server stores the text as it is and reads nothing in it, neither HTML nor `$name`. A client must treat it as text written by
others: the web client drops HTML, loads no image, and writes a variable's value in as text
([Widgets](../client/widgets.md#render-policies)).

#### Minimum step and data interval (v37)

`minStep` is an optional member of a data panel, `dataInterval` of its `query` and of each of its `queries`
(#888, [ADR-0092](../../designs/adr/0092-a-minimum-step-and-a-data-interval.md)). The first is the least
step of the panel; the second says how often the query's data arrives, and also sets its rate window.
Neither changes a board by itself: the client reads them and sends `step_ms`, `min_step_ms` and
`scrape_ms` ([what a panel sends](../client/boards.md#a-minimum-step-and-data-intervals-888)). A
variable's query has no `dataInterval`.

Both are text: a whole number of `s`, `m`, `h` or `d` from `15s` to `1d` (`90s`, `24h`), or one board
variable and nothing else, `$name` or `${name}`. The server doesn't check that the board has the variable
or what it holds.

```json
{ "minStep": "$res", "query": { "lang": "promql", "text": "rate(x_total[$__rate_interval])", "dataInterval": "1m" } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `10s`, `2d`, `1m30s`, `60`, `$a$b`, `$__interval`, an empty text | `…/query/dataInterval`, `…/queries/<j>/dataInterval` | `board.query.dataInterval.invalid` |
| the same | `…/minStep` | `board.panel.minStep.invalid` |
| `minStep` on a widget; `dataInterval` on an expression | the member | `board.json.unknownKey` |

#### Line fill and stacking (v20)

A `line` panel's `vis.options` may hold its fill and its stacking
([T27 §6](../../designs/technical/T27-time-series-style-axes-and-overlays.md#6-data--storage), the
client's [style and overlays](../client/charts.md#style-and-overlays)): `fillOpacity`, a whole
number from 0 to 100 (absent: the default shaded area); `gradientMode`, `none` (the default),
`opacity`, `hue` or `scheme`, only with a `fillOpacity`; `stack`, `none` (the default), `normal`
or `percent`; and `stackGroup`, 1 to 40 of `A–Z a–z 0–9`, space, `_` and `-` (default `A`). Any
other kind refuses the keys (`board.json.unknownKey`); a kind change keeps them on a line only, and
drops a `gradientMode` whose `fillOpacity` it drops.

```json
{ "kind": "line", "options": { "fillOpacity": 40, "gradientMode": "opacity", "stack": "percent", "stackGroup": "codes" } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `fillOpacity` not a number, any other key not a string | `…/vis/options/<key>` | `board.json.type` |
| `fillOpacity` not a whole number from 0 to 100 | `…/vis/options/fillOpacity` | `board.options.fillOpacity.invalid` |
| `gradientMode` not one of the four, or without `fillOpacity` | `…/vis/options/gradientMode` | `board.options.gradientMode.invalid` |
| `stack` not `none`, `normal` or `percent` | `…/vis/options/stack` | `board.options.stack.invalid` |
| `stackGroup` not 1 to 40 of the allowed characters | `…/vis/options/stackGroup` | `board.options.stackGroup.invalid` |

#### Line draw styles (v22)

A `line` panel's `vis.options` may also hold its draw style
([T27 §6](../../designs/technical/T27-time-series-style-axes-and-overlays.md#6-data--storage), the
client's [draw styles](../client/charts.md#draw-styles)): `drawStyle`, `line` (the default),
`bars` or `points`; `lineWidth`, 0 to 10 CSS px in steps of 0.5 (0 draws no stroke; absent: the
`chart-line` width, 1.5); `lineStyle`, `solid` (the default), `dash` or `dot`; `dash`, the dash
and the gap, two whole numbers from 1 to 64 CSS px, only with `lineStyle` `dash` (absent: `[8,
4]`); `showPoints`, `auto` (the default: points when they are at least 3 × size + 4 px apart),
`always` or `never`; `pointSize`, a whole number from 1 to 40 (default 5); `transform`, `none`
(the default) or `negativeY` (drawn as −v; tooltips, the legend, the table and the CSV show v);
`barWidth`, 0.1 to 1 of the step (default 0.8), and `barAlignment`, `before`, `centre` (the
default) or `after`, for the bars draw style. Any other kind refuses the keys
(`board.json.unknownKey`); a kind change keeps them on a line only, and drops a `dash` whose
`lineStyle` is not `dash`.

```json
{ "kind": "line", "options": { "drawStyle": "line", "lineWidth": 2.5, "lineStyle": "dash", "dash": [6, 3], "showPoints": "always" } }
```

#### Line colour by (v27)

A `line` panel's `vis.options` may also hold `colourBy`
([T30 §6](../../designs/technical/T30-colour-by.md#6-data--storage), the client's
[colour by](../client/charts.md#colour-by)): what colours its strokes and fills, `auto` (the
default, the same as absent: series colours in 2D, the threshold bands in 3D when the panel has
thresholds, else the value ramp), `series`, `value` or `thresholds`. Any other value is
`board.options.colourBy.invalid`; a non-string `board.json.type`; any other kind refuses the key
(`board.json.unknownKey`), and a kind change keeps it on a line only.

```json
{ "kind": "line", "thresholds": { "direction": "above", "steps": [{ "value": 80, "state": "watch", "label": "" }] }, "options": { "colourBy": "thresholds" } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `lineWidth`, `pointSize` or `barWidth` not a number, `dash` not an array, any other key not a string | `…/vis/options/<key>` | `board.json.type` |
| a `dash` member not a number | `…/vis/options/dash/<i>` | `board.json.type` |
| `drawStyle` not `line`, `bars` or `points` | `…/vis/options/drawStyle` | `board.options.drawStyle.invalid` |
| `lineWidth` outside 0 to 10, or not a multiple of 0.5 | `…/vis/options/lineWidth` | `board.options.lineWidth.invalid` |
| `lineStyle` not `solid`, `dash` or `dot` | `…/vis/options/lineStyle` | `board.options.lineStyle.invalid` |
| `dash` not two whole numbers from 1 to 64, or without `lineStyle` `dash` | `…/vis/options/dash` | `board.options.dash.invalid` |
| `showPoints` not `auto`, `always` or `never` | `…/vis/options/showPoints` | `board.options.showPoints.invalid` |
| `pointSize` not a whole number from 1 to 40 | `…/vis/options/pointSize` | `board.options.pointSize.invalid` |
| `transform` not `none` or `negativeY` | `…/vis/options/transform` | `board.options.transform.invalid` |
| `barWidth` outside 0.1 to 1 | `…/vis/options/barWidth` | `board.options.barWidth.invalid` |
| `barAlignment` not `before`, `centre` or `after` | `…/vis/options/barAlignment` | `board.options.barAlignment.invalid` |

#### Line tooltip (v32)

A `line` panel's `vis.options` may also hold `tooltip`
([T27-016](../../designs/technical/T27-time-series-style-axes-and-overlays.md#t27-016--tooltip-mode-and-sort),
the client's [tooltip mode and sort](../client/charts.md#tooltip-mode-and-sort-t27-016)): an object
of `mode` (`single`, `all` or `hidden`; absent = `all`) and `sort` (`none`, `asc` or `desc`;
absent = `desc`), at least one of them. Absent, the tooltip lists every series highest first, as
before v32. Any other kind refuses the key (`board.json.unknownKey`), and a kind change keeps it on
a line only. The editor stores only a member that is not its default.

```json
{ "kind": "line", "options": { "tooltip": { "mode": "single", "sort": "asc" } } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `tooltip` `null` | `…/vis/options/tooltip` | `board.json.null` |
| `tooltip` not an object | `…/vis/options/tooltip` | `board.json.type` |
| a member `null` | `…/vis/options/tooltip/<member>` | `board.json.null` |
| a member not a string | `…/vis/options/tooltip/<member>` | `board.json.type` |
| a member other than `mode` and `sort` | `…/vis/options/tooltip/<member>` | `board.json.unknownKey` |
| `{}` (no member) | `…/vis/options/tooltip` | `board.options.tooltip.invalid` |
| `mode` not `single`, `all` or `hidden` | `…/vis/options/tooltip/mode` | `board.options.tooltip.invalid` |
| `sort` not `none`, `asc` or `desc` | `…/vis/options/tooltip/sort` | `board.options.tooltip.invalid` |
| on any kind but `line` | `…/vis/options/tooltip` | `board.json.unknownKey` |

The rule runs after `colourBy`'s, in the same order on the server (`validate.go`) and the client
(`boards/spec.ts`).

#### Line interpolation and missing data (v23)

A `line` panel's `vis.options` may also hold how the line joins its samples and what it draws at a
missing value
([T27 §6](../../designs/technical/T27-time-series-style-axes-and-overlays.md#6-data--storage), the
client's [interpolation and missing data](../client/charts.md#interpolation-and-missing-data)):
`lineInterpolation`, `linear` (the default), `smooth` (monotone, never past a local extreme),
`stepBefore` or `stepAfter`; `nulls`, `gap` (the default: a NaN breaks the line), `connect` (a
NaN run is bridged) or `zero` (a NaN is drawn as 0, the tooltip reads "no value");
`connectBelowMs`, only with `connect`, a whole number of ms from 1: only a run whose finite
neighbours are less than this apart is bridged (absent: every run); and `gapAboveMs`, a whole
number of ms from 1: a join between two samples further apart than this breaks as at a NaN (absent:
never). Any other kind refuses the keys (`board.json.unknownKey`); a kind change keeps them on a
line only, and drops a `connectBelowMs` whose `nulls` is not `connect`.

```json
{ "kind": "line", "options": { "lineInterpolation": "smooth", "nulls": "connect", "connectBelowMs": 120000, "gapAboveMs": 300000 } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| `connectBelowMs` or `gapAboveMs` not a number, any other key not a string | `…/vis/options/<key>` | `board.json.type` |
| `lineInterpolation` not `linear`, `smooth`, `stepBefore` or `stepAfter` | `…/vis/options/lineInterpolation` | `board.options.lineInterpolation.invalid` |
| `nulls` not `gap`, `connect` or `zero` | `…/vis/options/nulls` | `board.options.nulls.invalid` |
| `connectBelowMs` not a whole number from 1, or without `nulls` `connect` | `…/vis/options/connectBelowMs` | `board.options.connectBelowMs.invalid` |
| `gapAboveMs` not a whole number from 1 | `…/vis/options/gapAboveMs` | `board.options.gapAboveMs.invalid` |

#### Value axes (v24)

A `line` or `bars` panel's `vis` may hold `axes`, the left and right value axes; a `heatmap` may
hold its left axis's `scale` only
([T27 §6](../../designs/technical/T27-time-series-style-axes-and-overlays.md#6-data--storage), the
client's [value axes](../client/charts.md#value-axes-t27-006)). Each axis may hold:

- `scale`: `{"kind": "linear"}`, `{"kind": "log", "base": 2 or 10}` or `{"kind": "symlog",
  "linearThreshold": c}`. The threshold c is above 0 and at most 10^15; it defaults to 1.
- `softMin` and `softMax`: they widen the auto domain only.
- `min` and `max`: they fix the domain.
- `label`: at most 64 code points.
- `decimals`: a whole number from 0 to 10.
- `placement`: `auto` or `hidden`.

Every limit is finite with |v| ≤ 10^15; `softMin` < `softMax` and `min` < `max`; on a log axis
every limit is above 0. Any other kind refuses `axes` (`board.json.unknownKey`). A kind change keeps
the axes on line and bars, keeps the left scale on a heatmap, and drops them elsewhere.

```json
{ "kind": "line", "axes": { "left": { "scale": { "kind": "log", "base": 10 }, "softMax": 1000000, "decimals": 0 }, "right": { "min": 0, "max": 500, "label": "p99 ms" } } }
```

| Condition | Pointer | `message_key` |
|---|---|---|
| an unknown side or member, `axes` on another kind, a heatmap member other than `left.scale` | `…/vis/axes…` | `board.json.unknownKey` |
| a limit or `decimals` not a number, `label` or `placement` not a string | `…/vis/axes/<side>/<key>` | `board.json.type` |
| `scale` not linear alone, log with base 2 or 10, or symlog with a valid threshold | `…/vis/axes/<side>/scale` | `board.axes.scale.invalid` |
| a limit out of range, ≤ 0 on log, or not above its pair's minimum | `…/vis/axes/<side>/<key>` | `board.axes.<key>.invalid` |
| `label` over 64 code points | `…/vis/axes/<side>/label` | `board.axes.label.invalid` |
| `decimals` not a whole number from 0 to 10 | `…/vis/axes/<side>/decimals` | `board.axes.decimals.invalid` |
| `placement` not `auto` or `hidden` | `…/vis/axes/<side>/placement` | `board.axes.placement.invalid` |

#### Refresh and zone (v13)

Two optional board keys say what the board opens with (the client's
[first open](../client/boards.md#the-boards-time-on-first-open-ia-002)):

| Key | Values | Absent means |
|---|---|---|
| `refresh` | `off`, `10s`, `30s`, `1m`, `5m`, `15m` | the link's interval |
| `timeZone` | `browser` (the viewer's own) or a zone name, 1 to 64 bytes, of the form of a clock zone | the link's zone |

```json
{ "title": "ClickHouse", "refresh": "1m", "timeZone": "UTC", "panels": [], "sections": [] }
```

The rules, after the time and before the tags:

| Condition | Pointer | `message_key` |
|---|---|---|
| not a string | `/refresh`, `/timeZone` | `board.json.type` |
| `refresh` not one of the intervals | `/refresh` | `board.refresh.invalid` |
| `timeZone` empty, over 64 bytes, `Local`, or not of the form `Area/Location` (letters, digits, `_`, `+`, `-`) | `/timeZone` | `board.timeZone.invalid` |
| on a write, a `timeZone` other than `browser` that is not a zone of this build (and not already on the head) | `/timeZone` | `board.timeZone.invalid` |

The existence check is the clock zones' (`CheckZones`): the build's embedded zone list, before the
panels' zones, so a zone stored once stays valid on later saves.

#### Log display (v12)

A `logs` panel's `vis.options` may hold its display (the client's
[saved log display](../client/boards.md#saved-log-display-298)); every key is optional, and any
other kind refuses them (`board.json.unknownKey`):

| Key | Type | Values | Absent means |
|---|---|---|---|
| `wrap` | bool | | false |
| `order` | string | `newest`, `oldest` | `newest` |
| `rowLabels` | array of strings | 1 to 8 unique label names (`^[A-Za-z_][A-Za-z0-9_.]{0,99}$`) | none |
| `level` | string | `tag`, `none` | `tag` |

```json
{ "kind": "logs", "options": { "wrap": true, "order": "oldest", "rowLabels": ["app", "pod"], "level": "none" } }
```

The rules, after the other option keys, in this order:

| Condition | Pointer | `message_key` |
|---|---|---|
| a key not of its type | `…/vis/options/<key>` | `board.json.type` |
| `order` not `newest` or `oldest` | `…/vis/options/order` | `board.options.order.invalid` |
| `rowLabels` empty, over 8, a name not matching, or a name twice | `…/vis/options/rowLabels` | `board.options.rowLabels.invalid` |
| `level` not `tag` or `none` | `…/vis/options/level` | `board.options.level.invalid` |

#### Log view (v16)

A `logs` panel's `vis.options` may also hold the minimap and Prettify JSON (the client's
[saved minimap and prettify](../client/boards.md#saved-minimap-and-prettify-370); T26 §5.3).
Both are optional bools without a rule: a value of another type is `board.json.type` at
`…/vis/options/<key>`, and any other kind refuses them (`board.json.unknownKey`).

| Key | Type | Absent means |
|---|---|---|
| `minimap` | bool | true (the minimap column) |
| `prettify` | bool | false (JSON lines as written) |

```json
{ "kind": "logs", "options": { "minimap": false, "prettify": true } }
```

#### Log dedupe (v17)

A `logs` panel's `vis.options` may also hold its dedupe (the client's
[saved dedupe](../client/boards.md#saved-dedupe-372); T26 §5.3): a string, `off`, `exact`,
`numbers` or `signature`, absent meaning `off`. Any other kind refuses it (`board.json.unknownKey`).

| Condition | Pointer | `message_key` |
|---|---|---|
| not a string | `…/vis/options/dedupe` | `board.json.type` |
| not `off`, `exact`, `numbers` or `signature` | `…/vis/options/dedupe` | `board.options.dedupe.invalid` |

```json
{ "kind": "logs", "options": { "dedupe": "numbers" } }
```

#### Log patterns (v33)

A `logs` panel's `vis.options` may also hold its view and patterns baseline (the client's
[patterns view](../client/logs.md#patterns-view-376); T26 §5.3, T26-051): `mode`, `lines` or
`patterns`, absent meaning `lines`; and `patternBaseline`, `prev`, `1d` or `7d`, absent meaning
`7d`. `mode` is the key the `text`, `boardList` and `bargauge` kinds already have, with the Logs
panel's own values (a `markdown` mode on a Logs panel is refused); any kind but `logs` refuses
`patternBaseline` (`board.json.unknownKey`). The editor stores only a value other than the default.

| Condition | Pointer | `message_key` |
|---|---|---|
| `mode` not `lines` or `patterns` on a Logs panel | `…/vis/options/mode` | `board.options.mode.invalid` |
| `patternBaseline` not a string | `…/vis/options/patternBaseline` | `board.json.type` |
| `patternBaseline` not `prev`, `1d` or `7d` | `…/vis/options/patternBaseline` | `board.options.patternBaseline.invalid` |

```json
{ "kind": "logs", "options": { "mode": "patterns", "patternBaseline": "1d" } }
```

#### State timeline (`stateTimeline`, v18)

A data kind (#170, [T21](../../designs/technical/T21-time-and-distribution-panels.md) §5): one
row per series, its values drawn as states or categories. Its options, all optional, are:

| Key | Type | Values | Default |
|---|---|---|---|
| `mappings` | array | at most 32 value mappings, first match wins | none |
| `showValues` | string | `auto`, `always`, `never` | `auto` |
| `rowHeight` | number | 0.5 to 1: the bar's share of a row | 0.9 |
| `perPage` | number | a whole number 1 to 100 | 20 |

A mapping is `{match, text, colour}`. `match` is `{kind: "value", value}`, `{kind: "range", from,
to}` (from ≤ v < to, `from` < `to`) or `{kind: "nan"}` (no data: null, NaN and gaps); no other
member. `text` is 1 to 64 characters and not blank. `colour` is `{role: "state", state}` (`ok`,
`watch`, `degraded`, `failing`, `unknown`) or `{role: "series", index}` (a whole number 0 to 7); a
`nan` mapping is always `{role: "state", state: "unknown"}` (T21-011). A problem is
`board.options.mappings.invalid` at the member at fault (`…/mappings/<i>/match`, `/text` or
`/colour`), or at `…/mappings` for more than 32; a bad `showValues`, `rowHeight` or `perPage` is
`board.options.<key>.invalid`. A state timeline has no `thresholds` (`board.json.unknownKey`), and
its keys are unknown on every other kind. A server older than v18 refuses the kind with
`board.vis.kind.invalid`, which the client shows as "This server does not support state timeline
panels yet". Fixtures: `api/fixtures/board-spec/v18-stateTimeline.json` and the `state-*` rows of
`invalid.json`.

#### Multiple queries (v15)

A data panel has one query (`query`, as before) or 2 to 4 (`queries`, SRF-030). Each entry has a
`ref`, `A` to `D`, unique in the panel; a `lang`, `promql`, `logql` or `expression`; a `text` of at
most 16 384 bytes; and an optional `legendFormat` that names the ref's series, with the same rule
as `vis.legendFormat`. The order of the list is the order the panel draws and lists the series in;
the ref stays with its query when the list is reordered. An `expression` names the panel's other
refs, such as `A / B` or `(A - B) / A`, and runs in the panel's data language: the client expands
it into one query text and the server plans it as any other ([multi-query
panels](../client/boards.md#multi-query-panels-204)). The server does not read an expression's
text.

```json
{
  "id": "p-2",
  "title": "Error ratio",
  "grid": { "x": 6, "y": 0, "w": 6, "h": 6 },
  "queries": [
    { "ref": "A", "lang": "promql", "text": "sum(rate(http_requests_total{code=~\"5..\"}[5m]))" },
    { "ref": "B", "lang": "promql", "text": "sum(rate(http_requests_total[5m]))" },
    { "ref": "C", "lang": "expression", "text": "A / B", "legendFormat": "ratio" }
  ],
  "vis": { "kind": "line" }
}
```

The rules, after `query` and before `vis.kind`:

| Condition | Pointer | `message_key` |
|---|---|---|
| `queries` on a widget (nothing else of it is checked) | `…/queries` | `board.panel.query.forbidden` |
| both `query` and `queries` (nothing else of it is checked) | `…/queries` | `board.panel.queries.conflict` |
| fewer than 2 or more than 4 entries | `…/queries` | `board.queries.count` |
| `queries` on a `logs` panel | `…/queries` | `board.queries.kind` |
| a `ref` not `A`, `B`, `C` or `D` | `…/queries/<i>/ref` | `board.queries.ref.invalid` |
| else a `ref` used by an earlier entry | `…/queries/<i>/ref` | `board.queries.ref.duplicate` |
| a `lang` not `promql`, `logql` or `expression` | `…/queries/<i>/lang` | `board.query.lang.invalid` |
| else a data `lang` unlike the first data entry's (one language per panel) | `…/queries/<i>/lang` | `board.queries.lang.mixed` |
| a `text` over 16 384 bytes | `…/queries/<i>/text` | `board.query.text.tooLong` |
| a `legendFormat` of 0 or more than 256 code points | `…/queries/<i>/legendFormat` | `board.legendFormat.invalid` |
| every entry an `expression` | `…/queries` | `board.queries.expression.only` |

Each entry is checked in that order (`ref`, `lang`, `text`, `legendFormat`), entry by entry.
`queries` and an entry's keys follow the shape rules of every object: an unknown key is
`board.json.unknownKey`, a missing `ref`, `lang` or `text` `board.json.required`, `null`
`board.json.null`. The web client writes `query` for one query and `queries` for two or more, so a
panel has one form for each list of queries.

#### Tables: `table` and `bargauge` (v19)

The table version (#414, [T22](../../designs/technical/T22-value-categorical-and-table-panels.md)
§4.7.8) adds the data kinds `table` and `bargauge`. A bar gauge is stored and validated now, and
shows "This chart type isn't available in this version yet" until #415 draws it. Their
`vis.options` keys come after `queryType` in the rules order. An older server refuses the kinds
with `board.vis.kind.invalid`, which the client shows as "This server does not support table
panels yet".

| Key | Values | Default | Kinds | Error |
|---|---|---|---|---|
| `rows` | `series`, `time` | `series` | table | `rows.invalid` |
| `reducers` | 1 to 7 distinct reducers | `["last"]` | table | `reducers.invalid` (at the list) |
| `labels` | `columns`, `name` (other kinds keep their own values) | `columns` | table | `labels.invalid` |
| `joinBy` | 1 to 8 distinct label names | none | table | `joinBy.invalid` (at the list) |
| `columns` | at most 256 `{field, width?, hidden?, cell?, align?, wrap?, footer?}`; `field` 1–256 code points and unique; `width` a whole 48–800; `align` `auto`, `left`, `right`, `center`; `footer` `sum`, `mean`, `min`, `max`, `count`, `p95`, `last` | none | table | `columns.invalid` (at the entry; the count at the list) |
| `cell` (in a column) | `{type, …}`: `colorBackground` takes `mode` (`basic`, `gradient`) and `row`; `gauge` `mode` (`basic`, `gradient`, `lcd`); `link` `url` (1–2048) and `label` (1–256); `action` `label` and one of `url` or `pivot`; every other type nothing more | `auto` | table | `columns.invalid` at the entry |
| `sort` | table: 1 to 3 `{field, dir}` (`asc`, `desc`); bar gauge: a chart sort or `worst` | none; `valueDesc` | table, bargauge | `sort.invalid` (a table's at the list) |
| `filters` | at most 32 `{field, op, …}`: `contains` takes `text` (≤ 1024), `regex` `pattern` (1–256), `cmp` `cmp` (`>`, `>=`, `<`, `<=`, `=`, `!=`) and `value`, `between` `from` and `to`, `expr` `expr` (1–1024) | none | table | `filters.invalid` (at the entry) |
| `footerScope` | `filtered`, `all` | `filtered` | table | `footerScope.invalid` |
| `frozen` | a whole 0–3 | 0 | table | `frozen.invalid` |
| `groupBy` | a field id, 1–256 code points (a geomap's stays a label name) | none | table | `groupBy.invalid` |
| `reducer`, `categoryBy`, `orientation`, `min`, `max` | as the bar chart's | as the bar chart's | bargauge | as the bar chart's |
| `mode` | `basic`, `gradient`, `lcd` | `gradient` | bargauge | `mode.invalid` |
| `track` | bool | true | bargauge | |

A regex or an expression is not parsed by the server: the client's view reports an invalid one
inline and filters nothing. The fixtures are `v19-table.json` and the `table-` rows of
`invalid.json`.

#### Gauges: `gauge` and `bullet` (v26)

The gauge version (#430, [T22](../../designs/technical/T22-value-categorical-and-table-panels.md)
§4.8.2) adds the data kinds `gauge` and `bullet`. Both are stored and validated now, and show "This
chart type isn't available in this version yet" until #431 draws them. Their keys come last in the
rules order. An older server refuses the kinds with `board.vis.kind.invalid`, and a `target` on an
`auto` panel with `board.json.unknownKey`; the client shows either as "This server does not support
gauge panels yet".

| Key | Values | Default | Kinds | Error |
|---|---|---|---|---|
| `reducer`, `baselineOffset`, `sort`, `layout`, `queryType` | as the stat's | as the stat's | gauge, bullet | as the stat's |
| `min`, `max` | as the stat's | auto: [0 or the least negative value, the nice maximum] | gauge, bullet | as the stat's |
| `orientation` | `horizontal`, `vertical` | `horizontal` | bullet | `orientation.invalid` |
| `target` | a number, \|v\| ≤ 1e15; inside [`min`, `max`] when both are set | none | bullet, auto | `target.invalid` |
| `bands` | bool | true | gauge | |

A target on any other kind, `bands` on a bullet, and `orientation`, `colourMode`, `textMode` or
`graphMode` on a gauge are `board.json.unknownKey`. A kind change in the editor keeps the valid
keys: stat, gauge and bullet keep `reducer`, `layout`, `min` and `max`; `target` stays only on a
bullet or an auto panel, and is dropped when it falls outside the kept bounds. The fixtures are
`v26-gauge.json` and the `gauge-` rows of `invalid.json`.

#### Board variables (v9)

`variables` is an array of at most 32 `BoardVariable` objects (#289, IA-006): saved definitions
whose values the board's queries reference as `$name` or `${name}`. Their values live in the board
URL (`var-<name>`, repeated for several values) and are resolved by the client
([board variables](../client/boards.md#board-variables-289)); the server stores the definitions only.

| Key | Type | Meaning |
|---|---|---|
| `name` | string, required | `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, not starting with `__` (the macros), unique on the board |
| `label` | string, required | at most 100 code points; `""` shows the name |
| `kind` | `query`, `custom`, `constant` or (v46, #888) `text`, required | where the values come from. `text`: what the viewer types; of the keys below it takes `default` and `pattern` alone |
| `query` | `Query` | `query` only: `{lang, text}`, `text` `label_values(label)` or `label_values(selector, label)`, at most 4 096 bytes; it may reference only the variables defined before this one |
| `values` | array of 1 to 200 distinct strings of 1 to 200 code points | `custom`: the values; `constant`: exactly one |
| `multi` | boolean | more than one value may be picked |
| `includeAll` | boolean | All may be picked |
| `allValue` | string, 1 to 4 096 bytes | All's regex; absent: `.*`. Only with `includeAll: true` |
| `allMode` | `listed` | All is the values that the variable lists, not a pattern (v38, #888). Absent: the pattern. Only with `includeAll: true`, and not with `allValue`. [What a panel then sends](../client/boards.md#all-as-the-listed-values-888) is the client's |
| `default` | array of 1 to 200 strings of 1 to 200 code points | the values used without a `var-` in the URL, written as the URL writes them: `["$__all"]` is All, and a literal that starts with `$` has one more `$`. `text`: one text of 1 to 200 code points, counted without that `$`; absent: the empty text |
| `sort` | `none`, `alphaAsc`, `alphaDesc`, `numAsc` or `numDesc` | the list order |
| `refresh` | `load` or `timeChange` | `query` only: fetch the list once per board open, or again for every new time range |
| `pattern` | boolean | `text` only (v46): the text is a regular expression. Absent or `false`: it is matched as it is written. [What is sent for either](../client/boards.md#text-variables-888) is the client's |

```json
{ "name": "node", "label": "Node", "kind": "query",
  "query": { "lang": "promql", "text": "label_values(ClickHouseAsyncMetrics_Uptime{job=\"clickhouse\"}, instance)" },
  "multi": true, "includeAll": true, "allValue": ".+", "default": ["$__all"], "sort": "alphaAsc", "refresh": "timeChange" }
{ "name": "env", "label": "Environment", "kind": "custom", "values": ["prod", "staging"],
  "multi": false, "includeAll": false, "sort": "none" }
{ "name": "dc", "label": "", "kind": "constant", "values": ["eu-west-1"] }
{ "name": "q", "label": "Search", "kind": "text", "default": ["timeout"], "pattern": true }
```

The fixture `api/fixtures/board-spec/v9-variables.json` holds the first three, `v46-text-variable.json` texts. The rules (Go
`spec/variables.go`, mirrored by the client's `boards/variablesSpec.ts`), after the tags and before
the panels, pointer `/variables/<i>/<key>`:

| Condition | Pointer | `message_key` |
|---|---|---|
| more than 32 variables | `/variables` | `board.variables.tooMany` |
| a name that does not match, or starts with `__` | `…/name` | `board.variable.name.invalid` |
| a name equal to an earlier one | `…/name` | `board.variable.name.duplicate` |
| a label over 100 code points | `…/label` | `board.variable.label.tooLong` |
| a kind not in the list (no other rule then runs) | `…/kind` | `board.variable.kind.invalid` |
| `query`: `query`, `multi`, `includeAll`, `sort` or `refresh` missing; `values` present | `/variables/<i>`; `…/values` | `board.variable.<key>.required`; `board.variable.values.forbidden` |
| `custom`: `values`, `multi`, `includeAll` or `sort` missing; `query` or `refresh` present | `/variables/<i>`; `…/<key>` | `board.variable.<key>.required`; `board.variable.<key>.forbidden` |
| `constant`: `values` missing; any other optional key present | `/variables/<i>`; `…/<key>` | `board.variable.values.required`; `board.variable.<key>.forbidden` |
| `text`: any optional key but `default` and `pattern` present. `pattern` on another kind | `…/<key>` | `board.variable.<key>.forbidden` |
| `allValue` without `includeAll: true`; or out of its bounds | `…/allValue` | `board.variable.allValue.forbidden`; `board.variable.allValue.invalid` |
| `allMode` without `includeAll: true`; not `listed`; or beside an `allValue` | `…/allMode` | `board.variable.allMode.forbidden`; `board.variable.allMode.invalid`; `board.variable.allMode.conflict` |
| `values` out of their bounds, with a duplicate, or (constant) not exactly one | `…/values` | `board.variable.values.invalid` |
| `query.lang` not `promql` or `logql`, `query.text` over 4 096 bytes or not `label_values(…)` | `…/query` | `board.variable.query.invalid` |
| `query.text` references its own name or a later variable (an earlier one, or a name the board does not define, whose value comes from the URL, is allowed) | `…/query` | `board.variable.query.order` |
| `sort` or `refresh` not in its list | `…/sort`, `…/refresh` | `board.variable.<key>.invalid` |
| `default` out of its bounds, with a duplicate (decoded), more than one entry without `multi`, `$__all` without `includeAll` or not on its own, or (custom) an entry (decoded) not in `values`; (text) not exactly one, `$__all`, or empty or over 200 code points when decoded | `…/default` | `board.variable.default.invalid` |
| a `multi` default whose decoded values, as a JSON array, are over 65 536 bytes | `…/default` | `board.variable.default.tooLarge` |

A member other than these, a missing `name`, `label` or `kind`, or a value of the wrong JSON type
is a shape error (`board.json.unknownKey`, `board.json.required`, `board.json.type`).

### Validation

The server decodes the spec strictly before anything is written (`internal/spec`). A refused spec
answers 400 with `error.code` `invalid`, message `invalid board`, and `error.fields`: one entry per
problem, `{"pointer": "<JSON pointer>", "message_key": "<key>"}`. Problems are listed in document
order, at most 50. A key in a pointer is escaped (`~` → `~0`, `/` → `~1`).

The first pass checks the shape, token by token:

| Problem | Pointer | `message_key` |
|---|---|---|
| not JSON, empty, or data after the object | `""` | `board.json.invalid` |
| a key repeated in one object | the key | `board.json.duplicateKey` |
| a key that is not in the table above, including a wrongly cased one (`Title`), and an option key the panel's kind does not allow | the key | `board.json.unknownKey` |
| a required key absent (reported after the object's last key) | the key | `board.json.required` |
| a `null` value (except `groupBy`, v7 and a bar chart's v30, and a geomap's `view`, v7) | the key | `board.json.null` |
| a value of the wrong type, including `1.5`, `1e2` or `2147483648` for a grid value, and a threshold `value` that is not a number or not a finite one (`"1"`, `1e400`) | the value | `board.json.type` |

`vis.options` is checked after the rest of its `vis` object (its problems follow that object's
own), against the keys of the kind: an unknown key first, its value skipped, then types and
`null`. A `vis.options` that is `null` or not an object is reported in place. When `kind` is not a
string, its type error is the only problem; when it is a string but not a kind, the options are
not checked and the rules report the kind.

Only a spec with a clean shape goes on to the rules:

| Rule | Pointer | `message_key` |
|---|---|---|
| title empty after trimming | `/title` | `board.title.required` |
| title over 200 characters | `/title` | `board.title.tooLong` |
| a time not in the forms above | `/time/from`, `/time/to` | `board.time.invalid` |
| more than 16 tags | `/tags` | `board.tags.invalid` |
| a tag not matching `^[a-z0-9][a-z0-9_.:/-]{0,63}$` (every tag is checked, even past 16) | `/tags/<i>` | `board.tags.invalid` |
| else a tag equal to an earlier one | `/tags/<i>` of the later one | `board.tags.duplicate` |
| more than 200 panels in total | `/panels` | `board.panels.tooMany` |
| more than 50 sections | `/sections` | `board.sections.tooMany` |
| an id not matching `^[a-z0-9-]{1,40}$` | `…/id` | `board.id.invalid` |
| an id used earlier in the board | `…/id` of the later one | `board.id.duplicate` |
| a panel or section title over 200 characters | `…/title` | `board.panel.title.tooLong`, `board.section.title.tooLong` |
| a grid out of bounds | `…/grid` | `board.grid.outOfBounds` |
| a grid overlapping an earlier panel of the same grid | `…/grid` of the later one | `board.grid.overlap` |
| a `query` on a widget (its `lang` and `text` are not checked) | `…/query` | `board.panel.query.forbidden` |
| neither `query` nor `queries` on a data panel (a panel whose kind is not a kind at all reports only its kind) | `…/query` | `board.panel.query.required` |
| `query.lang` not `promql` or `logql` | `…/query/lang` | `board.query.lang.invalid` |
| `query.text` over 16 384 bytes | `…/query/text` | `board.query.text.tooLong` |
| `queries` against the [multiple query rules](#multiple-queries-v15) (v15) | `…/queries`, `…/queries/<i>/…` | `board.panel.query.forbidden`, `board.panel.queries.conflict`, `board.queries.*`, `board.query.lang.invalid`, `board.query.text.tooLong`, `board.legendFormat.invalid` |
| `vis.kind` not one of the twelve kinds | `…/vis/kind` | `board.vis.kind.invalid` |
| `thresholds` or `legend` on a widget | `…/vis/thresholds`, `…/vis/legend` | `board.json.unknownKey` |
| `thresholds.direction` not `above` or `below` | `…/vis/thresholds/direction` | `board.thresholds.direction.invalid` |
| no step, or more than 8 | `…/vis/thresholds/steps` | `board.thresholds.steps.count` |
| a step value not 0 and smaller than 1e-9 or larger than 1e15 in size (every step is checked) | `…/vis/thresholds/steps/<k>/value` | `board.thresholds.value.range` |
| else a step value equal to an earlier step's | `…/vis/thresholds/steps/<k>/value` | `board.thresholds.value.duplicate` |
| a step state not `watch`, `degraded` or `failing` | `…/steps/<k>/state` | `board.thresholds.state.invalid` |
| a step label over 200 characters | `…/steps/<k>/label` | `board.thresholds.label.tooLong` |
| `legend.mode` not `table`, `list` or `hidden` | `…/vis/legend/mode` | `board.legend.mode.invalid` |
| a list legend's `placement` or `value` against the [list legend rules](#list-legends-v11) (v11) | `…/vis/legend/placement`, `…/vis/legend/value` | `board.json.unknownKey`, `board.legend.placement.invalid`, `board.legend.value.invalid` |
| a `unit` against the [unit rules](#panel-units-v8) (v8) | `…/vis/unit`, `…/vis/unit/id`, `…/vis/unit/suffix` | `board.json.unknownKey`, `board.unit.id.invalid`, `board.unit.suffix.invalid` |
| `shown` that isn't `top10`, `top20`, `top50`, `top100` or `range` (v47), or any on a widget | `…/vis/shown` | `board.shown.invalid`, `board.json.unknownKey` |
| a `legendFormat` against the [legend name rules](#legend-names-v10) (v10) | `…/vis/legendFormat` | `board.json.unknownKey`, `board.legendFormat.invalid` |
| an option value outside its values (an enum, a `categoryBy` that is neither `""` nor a label name, a `min` or `max` over 1e15 in size, `orientation` `auto` off stat, `textMode` `value` with `layout` `grid`) | `…/vis/options/<key>` | `board.options.<key>.invalid` |
| both bounds set and `min` ≥ `max` (only when `min` itself is valid) | `…/vis/options/max` | `board.options.max.invalid` |
| `mode` not `markdown` or `code` (a board list: not one of its four modes) | `…/vis/options/mode` | `board.options.mode.invalid` |
| `content` over 65 536 bytes | `…/vis/options/content` | `board.options.content.tooLong` |
| `language` not a listed language, or set while `mode` is not `code` (absent is `markdown`) | `…/vis/options/language` | `board.options.language.invalid` |
| no zone, or more than 12 | `…/vis/options/zones` | `board.options.zones.invalid` |
| a `tz` of the wrong form (every zone is checked, even past 12) | `…/zones/<i>/tz` | `board.options.zones.invalid` |
| else a `tz` equal to an earlier zone's | `…/zones/<i>/tz` of the later one | `board.options.zones.duplicate` |
| a zone `label` over 64 characters | `…/zones/<i>/label` | `board.options.zones.invalid` |
| `hourCycle` not `auto`, `h12` or `h23` | `…/vis/options/hourCycle` | `board.options.hourCycle.invalid` |
| `countdown.to` not an RFC 3339 time with an offset naming a real time | `…/countdown/to` | `board.options.countdown.invalid` |
| `countdown.label` empty or over 64 characters | `…/countdown/label` | `board.options.countdown.invalid` |
| `countdown.after` not `countUp` or `hide` | `…/countdown/after` | `board.options.countdown.invalid` |
| a board list's `query`, `tag` or `limit` against the [board list rules](#board-list-boardlist-v6) | `…/vis/options/query`, `/tag`, `/limit` | `board.options.query.invalid`, `.tag.invalid`, `.limit.invalid` |
| a geomap's `location`, `size`, `colour`, `groupBy`, `symbol`, `labels` or `view` against the [geomap rules](#geomap-geomap-v7) | `…/vis/options/<key>` | `board.options.<key>.invalid` |
| a string containing U+0000 | that string | `board.string.nul` |

On a create and a save, a spec that passes the rules then has its zones checked against the build
([clock zones](#clock-zones)): a `tz` that does not exist is `board.options.zones.invalid` at its
`…/zones/<i>/tz`, in document order, and nothing is written.

`…` is `/panels/<i>`, `/sections/<j>/panels/<i>`, or `/sections/<j>` for a section. The tag rules
come after the time and before the panels. The `query` rules come after the grid and before
`vis.kind`. The threshold
rules come after `vis.kind`, in this order for each step, then the legend, then the unit, then the options in
the key order of the tables above (the data keys, then `mode`, `content`, `language`, `zones`,
`hourCycle`, `countdown`, then a board list's `query`, `tag`, `limit`, then a geomap's `location`,
`size`, `colour`, `groupBy`, `symbol`, `view`). The value range keeps a threshold far
inside the range where the value-axis ticks are safe (#97). The shared fixtures
`api/fixtures/board-spec/` hold a minimal and a full valid board of each version (`v1-*.json`,
`v2-full.json`, `v2-threshold-bounds.json` with -1e-9, 0 and 1e-9, `v3-full.json` with every
option key of each kind, `v4-board-tags.json` with two tags, `v5-widgets.json` with text and
clock panels beside one data panel, `v6-board-list.json` with a board list in each mode beside
one data panel, `v7-geomap.json` with a geomap per option set: `{}`, every key at a non-default
value, `null` `groupBy` and `view`, a geohash, an IATA and a region lookup, and `v8-units.json` with
every unit id on a line panel (`custom` with `rps`) and a unit on stat, barchart, heatmap, geomap and
logs panels, `v9-variables.json` with a query, a custom and a constant variable, and
`v10-legend-format.json` with a template on line, bars, stat, barchart, heatmap and a section's
line, spaced, repeated and literal braces among them, `v11-legend-list.json` with list legends
by default, at the right without values, at the bottom with values and in a section, beside a
table and a hidden legend, `v12-log-display.json` with Logs panels with every display key,
some keys, none, and eight row labels in a section, `v13-refresh-zone.json` with refresh 1m,
zone UTC and a saved time, `v14-stat-instant.json` with instant, range and default stats, and
`v15-queries.json` with panels of two, three and four queries (an expression, per-query legend
names, a list not in letter order, a LogQL panel in a section) beside a one-query panel, and
`v16-log-view.json` with Logs panels saving the minimap off and Prettify JSON on, both at their
defaults beside `wrap`, neither, and `prettify` in a section, and `v17-log-dedupe.json` with
dedupe `numbers`, `exact` beside `wrap` and `prettify`, `off` written, absent, and `signature` in a
section, and `v20-style.json` with a stacked line with an opacity gradient, a percent stack in a
named group, a hue fill and a scheme fill with thresholds, and `v22-draw-style.json` with a dashed line with every point, a
dotted line, stacked bars after their samples and negated points, and `v23-interpolation.json` with a stepped line broken over 5 min, a smooth
line with short gaps bridged, a `stepBefore` line with missing values as zero and a stacked fill
with every gap bridged, `v24-axes.json` with a log 10 line with a soft maximum, label and
decimals, fixed left limits beside a symlog right axis, log 2 bars, a log heatmap and a hidden
tick band, `v27-colour-by.json` with lines coloured by value, by their threshold bands, in
series colours and `auto` in a section, `v28-rank.json` with ranked queries and refs, and
`v29-instant-kinds.json` with an instant bar chart, pie, bar gauge and histogram beside a range
bar chart, and `v30-grouped-bars.json` with four bar charts on `sum by (version, region) (…)`:
grouped by region, stacked by region with `categoryBy`, an instant percent and a `null` `groupBy`
sorted by label, and `v31-fields.json` with a line of regex, name and type overrides, a stat with
defaults and a renamed scalar, and a two-query line with query overrides, and `v32-tooltip.json`
with a line in `single` mode, one sorted `asc` and one `hidden` in draw order, and
`v33-log-patterns.json` with a Logs panel in `patterns` with the `1d` baseline and one with the
`prev` baseline, `v34-field-style.json` with lines whose overrides set styles,
`v35-pie-style.json` with a raised donut and a full 3D pie, `v36-table-fields.json` with a joined
table whose columns have names, units, a date and no-value texts, and one with a date in seconds, `v37-min-step.json` with durations and variables on a query, on refs
and on a log query, `v38-all-listed.json` with a custom and a query variable whose All is the values they
list, beside one whose All is a pattern, `v39-tile-fields.json` with field settings on a gauge, a bullet, a
bar gauge, a bar chart and a pie, `v40-description.json` with a description on a chart, on a text and, 2 000
characters long, on a panel of a section, `v41-legend.json` with legend tables beside and below, a sorted list and a pie
that has it all, `v42-colour.json` with colours of a line's series, a stat's tiles, bars and slices, `v43-mappings.json` with value mappings on every kind that
takes them, `v44-field-thresholds.json` with thresholds of fields' own and in percent, and `v45-colour-by-value.json` with bar gauges coloured by value), the option table `option-keys.json`, the unit ids
`unit-ids.json`, and `invalid.json` with
one case per problem and its exact `fields`. The server's tests and the client's tests both run
them; a case with `client_fields` (a zone that does not exist, `w-zone-unknown`) expects those on
the client, which does not check existence.

### Canonical JSON and the content hash

The server stores the spec in canonical form: object keys sorted, no insignificant whitespace, no
HTML escaping, numbers as written. A threshold value is written as Go prints a `float64` (the
ECMAScript form `JSON.stringify` gives, for example `1000000000000000` for `1e15` and `1e-9`), so
a board saved by the web client keeps its `content_hash`. The `content_hash` of a version is the
SHA-256 of that form. For
example, `{"title":"New board","panels":[],"sections":[]}` is stored as
`{"panels":[],"sections":[],"title":"New board"}` (47 bytes, SHA-256
`f40543b019d375e2e7aa7965bfb4a7fe190d742bcc402550e821a5523725bb37`). Every response returns the
spec in this form.

### Versions and the upcaster

A page that was open during an update meets boards of a later version than it knows. Each answer names the server's commit in `X-Pulsus-Version`
([server](README.md)), and the page offers to reload.

A save of a spec whose canonical form differs from the head writes version `n + 1` and moves the
head (T11-006). A save of an identical spec is a no-op: no version, no audit event, the same ETag,
and `changed: false` in the response. Versions are never updated or deleted.

Every stored spec is read through the upcaster (T11 §4.0, T11-016). Version 46 is the current
version; a version 1 to 46 spec is a subset of it and reads unchanged (the identity upcast:
versions 1 to 47 decode unchanged; a one-query panel keeps its `query`). Every write stores version 47. The spec itself needs no SQL migration
(`schema_version` is an existing column); migration 4 adds only the tags cache the list reads. A
spec stored by a newer server (a rolling upgrade) answers 503 `board saved by a newer server
version`, and is never overwritten by the older server.

| Server | Reads a v1 to v46 row | Reads a v47 row | Writes |
|---|---|---|---|
| this release | unchanged | parsed | `schema_version` 47 |
| the previous release (v46), during a rolling upgrade | yes, to its own version | 503 `unavailable` (too new); nothing is written | 46 |

During a rolling upgrade (T11-015), the previous release still lists a board this release saved at
v47 (`GET /boards`), but its `GET` and `PUT` of that board answer 503 and write nothing. A spec
with a panel's `shown` sent to the previous release (`POST`, or `PUT` over a board it can read) is 400, `board.json.unknownKey` at `/panels/<i>/vis/shown`, so
nothing is written, and the editor keeps the last good spec. The v46 → v45 upgrade behaved the same way: a spec
with a text variable sent to the previous release (`POST`, or `PUT` over a
board it can read) is 400, `board.json.unknownKey` at its `pattern`, else `board.variable.kind.invalid` at its `kind`, so nothing is written, and the editor
keeps the last good spec. The v45 → v44 upgrade behaved the same way for a bar gauge's `defaults.colour`, and for the mode `value` in an override (`board.fields.colour.invalid` at `…/colour/mode`). The v44 → v43 upgrade behaved the same way for a threshold `mode` or a field's `thresholds`. The v43 → v42 upgrade behaved the same way for a field's `mappings`. The v42 → v41 upgrade behaved the same way for a field's `colour`, at `/panels/<i>/vis/fields/overrides/<n>/set/colour` (or `…/defaults/colour`). The
web client shows that refusal as "This server does not support a colour of its own yet" (`fieldColourUnsupported`). The v41 → v40 upgrade behaved the same way for a legend's `columns` or `sort`, or a legend table's `placement`
("This server does not support this legend setting yet", `legendTableUnsupported`). The v40 → v39 upgrade behaved the same way for a panel's `description`, at
`/panels/<i>/description` ("This server does not support panel descriptions yet", `descriptionUnsupported`). The v39 → v38 upgrade behaved the same way for `vis.fields` on a gauge, bullet, bar gauge, bar chart or
pie, at `/panels/<i>/vis/fields` ("This server does not support field overrides yet", `fieldsUnsupported`). The v38 → v37 upgrade behaved the same way for a variable's `allMode`, at
`/variables/<i>/allMode` ("This server does not support All as the values in the list yet", `allModeUnsupported`). The v37 → v36 upgrade behaved the same way
for a `minStep` or a `dataInterval`, at `/panels/<i>/minStep` or `/panels/<i>/query/dataInterval` ("This server does
not support a minimum step or a data interval yet", `stepUnsupported`). The v36 → v35
upgrade behaved the same way for a table's `vis.fields`, at `/panels/<i>/vis/fields`; the v35 → v34
upgrade behaved the same way for a pie's `pieStyle`, at `/panels/<i>/vis/options/pieStyle` ("This
server does not support these style options yet", `styleUnsupported`). The v34 → v33
upgrade behaved the same way for an override's `style`, at
`/panels/<i>/vis/fields/overrides/<j>/set/style` ("This server does not support a style per series
yet", `fieldStyleUnsupported`). The v33 → v32
upgrade behaved the same way for a Logs panel's `vis.options.mode` or `patternBaseline`, at
`/panels/<i>/vis/options/mode` (or `…/patternBaseline`; "This server does not support saved log
display options yet", `logDisplayUnsupported`). The v32 → v31 upgrade behaved
the same way for a line's `vis.options.tooltip`, at `/panels/<i>/vis/options/tooltip` ("This
server does not support these style options yet", `styleUnsupported`). The v31 → v30 upgrade
behaved the same way for a panel's `vis.fields`, at `/panels/<i>/vis/fields` ("This server does not
support field overrides yet", `fieldsUnsupported`). The v30 → v29 upgrade behaved the same way for a grouped or stacked bar
chart, at `/panels/<i>/vis/options/groupBy` (or `…/groupMode`; "This server does not support
grouped bars yet", `groupedBarsUnsupported`; a histogram's refusal keeps its own text). The v29 → v28 upgrade behaved
the same way for an instant bar chart, pie, bar gauge or histogram, at
`/panels/<i>/vis/options/queryType` ("This server does not support instant bar charts, pies, bar
gauges or histograms yet"). The v28 → v27 upgrade behaved the same way for a
query's `rankBy`, at `/panels/<i>/query/rankBy`. The v27 → v26 upgrade behaved the same way for a
line's `colourBy`, at `/panels/<i>/vis/options/colourBy` ("This server does not support these
style options yet"). The v26 → v25 upgrade behaved the same way for a gauge or bullet
panel, with `board.vis.kind.invalid` at `/panels/<i>/vis/kind` ("This server does not support
gauge panels yet"). The v25 → v24 upgrade behaved the same way for an instant table, with `board.json.unknownKey` at `/panels/<i>/vis/options/queryType` (it knew the
key only on a stat; "This server does not support instant table panels yet"). The v24 → v23 upgrade behaved the same way for a panel's `vis.axes`,
at `/panels/<i>/vis/axes` ("This server does not support these style options yet"). The v23 → v22
upgrade behaved the same way for a line's `lineInterpolation` (or any other v23 key), at `/panels/<i>/vis/options/lineInterpolation`, with the same text. The v22 →
v21 upgrade behaved the same way for a line's `drawStyle` (or any other v22 key), at
`/panels/<i>/vis/options/drawStyle`, with the same text. The v21 → v20
upgrade behaved the same way for a histogram panel, with `board.vis.kind.invalid` at
`/panels/<i>/vis/kind` (the field error on the panel's kind). The v20 → v19
upgrade behaved the same way for a line's `fillOpacity` (or `gradientMode`, `stack`,
`stackGroup`), with `board.json.unknownKey` at `/panels/<i>/vis/options/fillOpacity` ("This
server does not support these style options yet"). The v19 → v18
upgrade behaved the same way for a table or bar gauge panel, with `board.vis.kind.invalid` at
`/panels/<i>/vis/kind` ("This server does not support table panels yet"). The v18 → v17 upgrade behaved the same way for a state timeline panel, with
`board.vis.kind.invalid` at `/panels/<i>/vis/kind` ("This server does not support state timeline
panels yet"). The v17 → v16 upgrade behaved the same way for a Logs panel's `dedupe`,
with `board.json.unknownKey` at `/panels/<i>/vis/options/dedupe` ("This server does not support
saved log display options yet"). The v16 → v15 upgrade behaved the same way for a Logs
panel's `minimap` or `prettify`, with `board.json.unknownKey` at `/panels/<i>/vis/options/minimap`
(the same text). The v15 → v14 upgrade behaved the same way for a panel's `queries`, with `board.json.unknownKey` at
`/panels/<i>/queries` ("This server does not support multiple queries yet"). The v14 → v13 upgrade behaved the same way for a stat's `queryType`, with
`board.json.unknownKey` at `/panels/<i>/vis/options/queryType` ("This server does not
support instant stat panels yet"). The v13 → v12 upgrade behaved the same way for a `refresh` or
`timeZone`, with `board.json.unknownKey` at `/refresh` ("This server does not support a saved
refresh or time zone yet"). The v12 → v11 upgrade behaved the same way for a Logs
panel's display options, with `board.json.unknownKey` at the first such key, such as
`/panels/<i>/vis/options/wrap` ("This server does not support saved log display options yet"). The v11 → v10
upgrade behaved the same way for a list legend, with `board.legend.mode.invalid` at
`/panels/<i>/vis/legend/mode` ("This server does not support list legends yet").
The v10 → v9 upgrade behaved the same way for a `vis.legendFormat`, with `board.json.unknownKey`
at `/panels/<i>/vis/legendFormat` ("This server does not support legend names yet"). The v9 → v8 upgrade behaved the same way for `variables`, with
`board.json.unknownKey` at `/variables` ("This server does not support board variables yet"). The v8 →
v7 upgrade behaved the same way for a unit, with `board.json.unknownKey` at `/panels/<i>/vis/unit`
("This server does not support panel units yet",
[panel units](../client/boards.md#panel-units-290)). The v7 → v6
upgrade behaved the same way for a geomap, with `board.vis.kind.invalid` at its `…/vis/kind`
("This server does not support map panels yet", [map panels](../client/boards.md#map-panels-234-part-1));
v6 → v5 for a board list, and v5 → v4 with `board.json.required` at `/panels/<i>/query` of the
first widget.

`spec.DecodeBoardUpTo(raw, version, max)` holds the rule (`version > max` is too new);
`DecodeBoard` calls it with `BoardSchemaVersion`. The itest `TestPreviousServerRefusesNewerRow`
reads a real row of the current version with `max` one less, as the previous release did, and `TestSaveWritesCurrentSchema`
checks what a save stores. `make itest-old-binary` runs the previous release's binary itself beside
this one ([the database page](database.md#old-binaries-and-make-itest-old-binary)).

### Histogram (v21)

`vis.kind: "histogram"` bins the series' values (T21 §5; [the client](../client/histogram.md)).
Its options, each optional:

| Key | Type | Values | Rule key |
|---|---|---|---|
| `groupBy` | string or null | `""` or null (no groups), or a label name `^[A-Za-z_][A-Za-z0-9_.]{0,99}$` | `board.options.groupBy.invalid` |
| `binMode` | string | `auto` (default), `count`, `width` | `board.options.binMode.invalid` |
| `binCount` | number | a whole number 1 to 200; only with `binMode: count` (default 20) | `board.options.binCount.invalid` |
| `binWidth` | number | 0 < w ≤ 1e15; required with `binMode: width`; refused with another mode or with `scale: log` | `board.options.binWidth.invalid` |
| `scale` | string | `linear` (default), `log` | `board.options.scale.invalid` |
| `groupMode` | string | `stack` (default), `overlay` | `board.options.groupMode.invalid` |
| `cumulative` | string | `none` (default), `cdf`, `ecdf` | `board.options.cumulative.invalid` |

A histogram has no `vis.thresholds` (`board.json.unknownKey`), and no depth, perspective, bevel,
shadow or other 3D key (T21-001; any key the kind does not allow is `board.json.unknownKey`). The
upcast to v21 is the identity. The fixtures are `api/fixtures/board-spec/v21-histogram.json` and
the `hist-*` rows of `invalid.json`; an older binary refuses a histogram panel with
`board.vis.kind.invalid` (`itest:board-spec-old-binary`).

## Concurrency: `ETag` and `If-Match`

Every board has an `etag`, a counter that starts at 1 and grows on every change, including a delete
(T11-005). `GET`, `POST` and `PUT` return it as the `ETag` header, `"<etag>"` (for example `"3"`),
and in the body as the string `etag` (`"3"`). `PUT` and `DELETE` require the header
`If-Match: "<etag>"` of the board as the client read it:

| `If-Match` | Response |
|---|---|
| absent or empty | 428 `invalid` `If-Match is required` |
| not one strong tag `"<n>"` with `n` ≥ 1 (for example `W/"1"`, `*`, `"1", "2"`, `1`, `"01"`) | 400 `invalid` `If-Match must be an ETag from this API` |
| not the board's current `etag` | 409 `conflict` |
| the board's current `etag` | the write proceeds |

Two saves with the same `If-Match` are serialised by a row lock. The second sees the moved ETag and
gets 409. The 409 body is not the error envelope:

```json
{
  "error": { "code": "conflict", "message": "board changed since it was read" },
  "current": { "uid": "…", "title": "…", "version": 2, "etag": "2", "spec": { … }, … },
  "submitted": { "title": "…", "panels": [], "sections": [] }
}
```

`current` is the board as it is now, and `submitted` is the spec the save sent. A conflicting
delete has no `submitted`. The client can show both, and save again with the new ETag.

## Routes

Every board route answers 503 `unavailable` `configuration store unavailable` when the server has
no store (also when Postgres fails), and 404 `not_found` `board not found` for a uid that does not
match `^[a-z0-9-]{1,40}$`, an unknown or deleted board, or a board of another organisation.

| Route | Request | Success | Errors |
|---|---|---|---|
| `GET /api/dash/v1/boards?q=…&tag=…` | `q`, `tag` optional ([listing and search](#listing-and-search)) | 200 `BoardList` `{"items":[BoardSummary…],"truncated":false,"applied":{},"tagsStale":0}`, most recently updated first, at most 1000 (`truncated` is true when more matched) | 400, 503 |
| `POST /api/dash/v1/boards` | `{"uid":"…","spec":{…},"folder":"…","import":{…}}` (`uid` optional, [below](#ids-of-the-callers-choice); `folder` optional: a folder's uid, `root` or `personal`; `import` only for an [imported board](#imported-boards)) | 201 `Board`, headers `ETag` and `Location: /api/dash/v1/boards/<uid>` | 400, 409, 413, 503 |
| `GET /api/dash/v1/boards/{uid}` | — | 200 `Board`, header `ETag` | 404, 503 |
| `PUT /api/dash/v1/boards/{uid}` | `If-Match`; `{"spec":{…},"message":"…","import":{…}}` (`message` optional, at most 500 characters; `import` for the replace of an [imported board](#imported-boards)) | 200 `{"board":Board,"changed":true}`, header `ETag` | 400, 404, 409, 413, 428, 503 |
| `DELETE /api/dash/v1/boards/{uid}` | `If-Match` | 204 | 400, 404, 409, 428, 503 |
| `PUT /api/dash/v1/boards/{uid}/folder` | `{"folder":"…","confirm":true,"shares":1}` (the last two optional) | 204; the board's version and ETag stay | 400, 404, 409, 503 |
| `GET /api/dash/v1/boards/{uid}/versions?before=…&limit=…` | `limit` 1–200, default 50 | 200 `BoardVersionList` `{"board","items","events","more"}`, newest first ([history](#history)) | 400, 404, 503 |
| `GET /api/dash/v1/boards/{uid}/versions/{n}` | — | 200 `BoardVersion`, with `spec` or `unreadable` | 404, 503 |
| `GET /api/dash/v1/boards/{uid}/versions/{n}/diff/{other}` | — | 200 `{"from","to","changes","patch"}` | 404, 409, 503 |
| `GET /api/dash/v1/boards/{uid}/versions/{n}/restore` | needs `board.write` | 200 `BoardRestorePreview` ([restoring](#restoring-a-version)) | 404, 409, 503 |
| `POST /api/dash/v1/boards/{uid}/versions/{n}/restore` | `If-Match`; `{"message":"…","showPrivate":true}`, both optional | 200 `{"board":Board,"changed":true}`, header `ETag` | 400, 404, 409, 413, 428, 503 |
| `GET /api/dash/v1/deleted-boards?q=…&limit=…&cursor=…` | needs `board.write`; `limit` 1–200, default 50 | 200 `{"items":[DeletedBoard…],"nextCursor":"…"}` ([deleted boards](#deleted-boards)) | 400, 503 |
| `POST /api/dash/v1/deleted-boards/{uid}/restore` | `{"folder":"…","showPrivate":true}`, both optional | 200 `BoardReturned` | 400, 404, 409, 413, 503 |
| `GET /api/dash/v1/boards/{uid}/import` | — | 200 `{"version","name","converter","created_at","report"}` ([imported boards](#imported-boards)) | 404, 503 |
| `POST /api/dash/v1/board-imports/lookup` | `{"keys":["…"]}`, 1 to 200 | 200 `{"items":[…]}` | 400, 413, 503 |
| `GET /api/dash/v1/board-tree` | — | 200 `{"folders":[{"uid","title","parent"}…],"boards":[{"uid","title","folder"}…],"truncated":false,"private":false}` ([folders](#folders)) | 503 |
| `POST /api/dash/v1/folders` | `{"uid":"…","title":"…","parent":"…"}` (`uid` optional) | 201 `Folder` `{"uid","title","parent"}`, headers `ETag` and `Location` | 400, 409, 503 |
| `GET /api/dash/v1/folders/{uid}` | — | 200 `Folder`, header `ETag` | 404, 503 |
| `PATCH /api/dash/v1/folders/{uid}` | `If-Match` optional; `{"title":"…","parent":"…","confirm":true,"shares":12}`, at least one of the first two | 200 `Folder`, header `ETag` | 400, 404, 409, 503 |
| `DELETE /api/dash/v1/folders/{uid}?ifEmpty=true` | `If-Match` and `ifEmpty` optional | 200 `{"parent","boards","folders"}`: where the contents went and how many | 400, 404, 409, 503 |
| `GET /api/dash/v1/me/starred-boards` | — | 200 `{"items":[{"uid","title"}…],"applied":{},"truncated":false}`, by title, at most 200 (`truncated` is true when more are starred) | 503 |
| `PUT /api/dash/v1/me/starred-boards/{uid}` | — | 204; starring twice is a no-op | 404, 503 |
| `DELETE /api/dash/v1/me/starred-boards/{uid}` | — | 204; also for a board that is not starred, unknown or deleted | 503 |
| `GET /api/dash/v1/me/recent-boards?limit=n` | `limit` 1–50, default 5 (0 or less counts as 1, over 50 as 50) | 200 `{"items":[{"uid","title"}…],"applied":{},"truncated":false}`, most recent first (`truncated` is true when more than `limit` were viewed) | 503 |
| `PUT /api/dash/v1/me/recent-boards/{uid}?at=ms` | `at` optional: the client's navigation time in ms since the Unix epoch, 0–253402300799999 (else 400 `invalid`, "invalid request"; not an integer: 400) | 204; records a view at `at` clamped to now − 1 day … now + 5 min (absent: now); the greater of the stored and the new time wins | 400, 404, 503 |

`BoardSummary` is `{uid, title, version, updated_at, updated_by, tags}`, and `Board` adds `etag`,
`schema_version` and `spec` (a `Board` has no `tags` member of its own: they are in `spec`).
`updated_at` is the time of the head version and `updated_by` its author,
`{"kind":"local","name":"Local user"}`. `tags` is the head spec's tags (`[]` when it has none), or
`null` when the server does not know them yet ([listing and search](#listing-and-search)). A
board's uid is 14 characters of `[0-9a-z]` from a cryptographic random source, unless the create names one. A new board goes
into `folder`, or into the organisation's root folder without one.

### Ids of the caller's choice

`uid` in a create of a board, a folder or an [alert rule](alert-rules-api.md#ids-of-the-callers-choice) is the uid of the new thing:
`^[a-z0-9-]{1,40}$`, else 400 at `/uid` (`board.uid.invalid`, `folders.uid.invalid`; `folders.uid.reserved` for `root` and `personal`).

- **In use:** 409 `conflict` `the uid is taken`, `hint.reason` `uid_taken`. `hint.uid` is there when the caller may see what has the uid. Without it that is
  in somebody else's Personal area, live or deleted, and no more is said. For a folder the uid is looked at before the title.
- **Free again after a deletion.** The create makes a new thing with a new inner id at version 1. The deleted row stays as it was, under a random uid, so its versions, stars, views and
  import records stay with it. What it was can't be read through the new one. The event `board.uid.free` or `folder.uid.free` says so.
- **The new board's ETag goes on** from the deleted one's: whoever still has that open gets 409 instead of saving over the new board.
- **Links of alert rules** to the deleted board don't go over to the new one ([rule link lifecycle](rule-link-lifecycle.md#a-uid-used-again)).
- **A deleted folder's alert rules** go to the top level of Shared when its uid is used again: they would show its random uid otherwise.
- Only one of several creates at once gets the uid (`TestOwnUIDRace`).

### Listing and search

`GET /api/dash/v1/boards` takes two optional filters (T24-021); both must match when both are
given:

| Parameter | Valid | Matches |
|---|---|---|
| `q` | 1 to 100 characters of UTF-8, no control character (U+0000–001F, U+007F–009F); kept as sent, not trimmed | a board whose title contains `q`, or one of whose known tags equals `q`. Case is folded for ASCII letters only (`checkout` finds `CHECKOUT`, `zürich` does not find `ZÜRICH`); `%` and `_` are literal characters; tags match whole (`fin` does not find `finance`) |
| `tag` | a tag, `^[a-z0-9][a-z0-9_.:/-]{0,63}$` | a board one of whose known tags equals `tag` exactly |

A refused value answers 400 `invalid` `invalid request` before the store is touched, with
`fields` `[{"pointer":"/q","message_key":"boards.q.invalid"}]` or
`[{"pointer":"/tag","message_key":"boards.tag.invalid"}]`; when both are refused, only `/q` is
reported. A repeated `q` or `tag` answers 400 with `field.type` at its pointer. `q=` (empty) is
refused; leave the parameter out to list every board.

The answer:

| Member | Meaning |
|---|---|
| `items` | at most 1000 matching boards, most recently updated first (then by uid) |
| `truncated` | more than 1000 boards matched |
| `applied` | the filters the server applied, echoed: `{}`, `{"q":"…"}`, `{"tag":"…"}` or both. A server without this member predates search and ignored the filters |
| `tagsStale` | how many live boards of the organisation have tags the server does not know yet |

**Tags not yet known.** The list reads tags from a cache in `boards` that every save by this
release keeps current. A board last saved by an older release (or created before migration 4) has
a stale cache row: it is listed with `tags: null`, matches `q` by its title only, never matches
`tag`, and counts in `tagsStale`. Each list first repairs at most 200 stale rows of the
organisation, from their head specs, in a short transaction of its own (2 s statement and 500 ms
lock timeouts, skipping rows a save holds), so the count falls by up to 200 per list. A failed
repair is logged at `warn` (`msg="boards: tag repair failed"`, `op=repair_tags`, `sqlstate`,
`request_id`; never the error text, titles or tags) and does not fail the list. The rows,
`truncated` and `tagsStale` of one answer come from one statement, so they agree with each other.
The repair writes no audit event and does not change any ETag.

```bash
curl -s "$B/boards?q=checkout"
# {"items":[{"uid":"k3v9x0q2m7a1zp","title":"Checkout overview","version":3,
#   "updated_at":"2026-11-26T10:00:00Z","updated_by":{"kind":"local","name":"Local user"},
#   "tags":["team:payments"]}],"truncated":false,"applied":{"q":"checkout"},"tagsStale":0}
curl -s "$B/boards?tag=team:payments&q=overview"
curl -s "$B/boards?q=$(printf 'a%.0s' {1..101})"
# 400 {"error":{"code":"invalid","message":"invalid request",
#   "fields":[{"pointer":"/q","message_key":"boards.q.invalid"}]}}
```

### Examples

```bash
B=http://localhost:8080/api/dash/v1

# Create a board.
curl -si -X POST "$B/boards" -H 'Content-Type: application/json' \
  -d '{"spec":{"title":"New board","panels":[],"sections":[]}}'
# HTTP/1.1 201 Created
# Etag: "1"
# Location: /api/dash/v1/boards/k3v9x0q2m7a1zp

# Read it, then save a change with the ETag that was read.
curl -s "$B/boards/k3v9x0q2m7a1zp"
curl -si -X PUT "$B/boards/k3v9x0q2m7a1zp" -H 'If-Match: "1"' -H 'Content-Type: application/json' \
  -d '{"spec":{"title":"Checkout","time":{"from":"now-1h","to":"now"},"panels":[],"sections":[]},"message":"rename"}'

# List, then delete (soft delete) with the current ETag.
curl -s "$B/boards"
curl -si -X DELETE "$B/boards/k3v9x0q2m7a1zp" -H 'If-Match: "2"'

# Star a board, record a view, and list both.
curl -si -X PUT "$B/me/starred-boards/k3v9x0q2m7a1zp"
curl -si -X DELETE "$B/me/starred-boards/k3v9x0q2m7a1zp"
curl -s "$B/me/starred-boards"
curl -si -X PUT "$B/me/recent-boards/k3v9x0q2m7a1zp"
# A view at the client's navigation time (ms since the epoch), as the web client sends it.
curl -si -X PUT "$B/me/recent-boards/k3v9x0q2m7a1zp?at=$(date +%s%3N)"
curl -s "$B/me/recent-boards?limit=10"
```

### Folders

Boards lie in folders of up to five levels (#877). `root` names the top level of Shared and `personal` that of
the caller's [Personal area](#shared-and-personal); neither is a folder of the lists. The routes are in `gateway/folders.go`, the rules in `boards/folders.go`, the statements in
`store/folders.go`.

**The tree.** `GET /board-tree` answers every live folder and board the caller may see, each sorted by lower-case title and
then uid, from one read-only snapshot, without the specs. It is cut at 2,000 boards of each area (`truncated`); search
([listing and search](#listing-and-search)) finds the boards past the cut, by a part of the title or a whole tag.
A board or folder whose folder is deleted comes back at the top level of its area, so none is ever lost from view.

**Rules.** Every write trims the title. A refusal is 400 `invalid request` with one entry in `fields`; a title that is taken is
409 `conflict` with the same entry, `hint.reason` `title_taken` and the uid of the folder that has it as `hint.uid`:

| Pointer | `message_key` | When |
|---|---|---|
| `/title` | `folders.title.required` | empty after trimming |
| `/title` | `folders.title.tooLong` | over 100 characters |
| `/title` | `folders.title.invalid` | a control character |
| `/title` | `folders.title.taken` | a folder beside it has the title, ignoring case; at `/parent` when a move without `title` meets it |
| `/parent` | `folders.parent.unknown` | no such live folder |
| `/parent` | `folders.parent.ownSubtree` | the folder itself or one inside it |
| `/parent` | `folders.parent.tooDeep` | the folder, with what it holds, would pass five levels |
| `` | `folders.change.required` | a `PATCH` with neither key |
| `` | `folders.tooMany` | the area has 500 live folders, or would pass them by a move from the other one |
| `/parent` | `folders.move.tooLarge` | a move to the other area of over 10,000 boards, deleted ones too: move its folders one by one |
| `` | `folders.root` | a change of `root` or `personal` |
| `` | `folders.delete.nameTaken` | a folder inside has the title of one in the parent: `hint.title` names it, and nothing changes |
| `/folder` | `boards.folder.unknown` | no such live folder, on a board's create or move |

Titles are compared by PostgreSQL's `lower()`, so which letters fold depends on the database's locale
(with `C`, ASCII only). Board titles may repeat. An unknown folder in the path is 404 `folder not found`. A folder
with `managed_by` answers every change, and a delete of its parent, with 409 `conflict`, `hint.reason` `managed`.

**Delete.** The folder is soft-deleted; its folders and boards, deleted ones too, move to its parent. Alert rules
keep their own folder and stay in the deleted one: their filter, export and import answer as before. An import refuses a new rule for a deleted folder (`unknownFolder`).

**`ifEmpty=true`** on the delete refuses a folder with a live board, folder or alert rule in it: 409, `hint.reason` `not_empty`, and nothing about what it is, since it
may be a rule that the caller can't read. The folder's row is held first, so a board or rule that is on its way into it counts.

**ETag.** A folder's `ETag` is a hash of its inner id, title and parent, so no column holds it. What is in the
folder doesn't change it. `If-Match` on `PATCH` and `DELETE` is optional: without it the later wins, with another ETag than the folder's the answer is 409, `hint.reason` `stale`, with `current`. Anything but one
strong ETag is 400.

**Two writers.** Each folder write locks the organisation's root row `FOR NO KEY UPDATE` first and checks
the rules on the rows as they are then. So of "A into B" and "B into A" at once the second is refused
`ownSubtree`, and of two moves of one folder the later wins. A board written into a folder holds that folder
`FOR SHARE`, which the folder's delete waits for: with the board first, it moves up with the rest; with the delete first,
the write is refused `boards.folder.unknown`. The lock order is root, folders, rules, boards, link locks, audit chain, the rows of a kind in byte order of their uids. A lock not had
in 5 s answers 503. A board's move changes neither its version nor its ETag: an open editor saves without a conflict.

### Shared and Personal

Every folder, and so every board, is in one of two areas (#879, IA-029): Shared, or one user's Personal. The rules
are in `boards/areas.go`.

- **Names.** `root` is the top level of Shared, `personal` that of the caller's own area, wherever a route takes a
  folder. The area's own folder has a random uid that no answer carries and no request can use; the first
  write to `personal` makes it. No answer names an owner. Rows of the caller's own boards have `"personal": true` in the list and in the
  starred and recent lists.
- **Who sees it.** A board or folder in another user's Personal area answers every route exactly as a uid that never
  existed: status, headers and body, before an ETag is compared. It is in no list, count, search, cut or
  clash of names. A star or a recent view of it is kept but not shown, and returns if the board is shared again;
  unstarring it is 204 without effect.
- **While sign-in is off** everyone is the one local principal, so everyone sees the same Personal area. `private` in the
  tree follows the [switch](authentication.md#the-switch): `false` while it is off. A client must not call the area private then.
- **When sign-in is turned on**, that area becomes the ordinary folder "Personal, before sign-in" in Shared. It may hold a sixth level or
  pass the limits below; what is there stays, and only a change that goes deeper or adds a folder is refused.
- **The area of a disabled user** can be moved to Shared as one folder, or deleted ([users](authentication.md#the-users)). A board write into Personal holds the
  area's root or its folder, so a board that is on its way is either in the area when that is shared, with its `shared_version`, or goes to a new
  area (its folder: 400 `boards.folder.unknown`). When a whole area is shared, deleted boards count for the limit below only when a rule links to them.
- **Limits.** Five levels, 500 folders and the tree's 2,000 boards count within one area.
- **Size of a move.** A folder with over 10,000 boards, deleted ones too, can't change area as a whole
  (`folders.move.tooLarge`): each board takes a lock, and PostgreSQL at its defaults has room for some 12,000 in all.
- **History.** `boards.shared_version` is the version a board had when it was last moved to Shared. With the marks of [the history](#history) it tells what was written in private.
- **Deleted boards.** Of a folder that goes from a person's Personal to Shared, the boards that were deleted there in private stay, at the top of that Personal: in Shared nobody would see them and their
  owner would lose them. A leaver's area goes to Shared with them, and nobody sees them there.

**Moving between the areas** is a normal move of a board or folder. Versions, ETags and uids stay. In the same
transaction:

| | To Personal | To Shared |
|---|---|---|
| Links of alert rules | become `unlinked · boardMissing`; the rules go on firing with their own queries | recomputed, so they hold again |
| Alert rules filed in the folder or below, deleted ones too | go to the top level of Shared, without a new version | none |

A move to Personal by which a rule loses its link or its folder needs `"confirm": true`. Without it the answer is 409, and nothing is written. Once `private` is
true, every move from Shared to Personal needs it:

```json
{"error":{"code":"conflict","message":"the move needs to be confirmed","hint":{"reason":"confirm"}},
 "boards":12,"links":{"count":3,"hidden":true},"filed":{"count":2,"hidden":false}}
```

`boards` is the live boards that would move, `links` the rules that would lose a link that holds now, `filed` the live rules in the
folder. `count` is those the caller may read, `hidden` whether there are others. They are counted under the locks of
the move.

**A move to Shared shows what only its owner saw.** Once `private` is true, a move of a board or folder from Personal to Shared names the number of
live boards that everybody will see: `"shares": 12`, 1 for a board, 0 for a folder without any. Without it, or with another number than
the server counts under the locks of the move, the answer is 409 and nothing is written:

```json
{"error":{"code":"conflict","message":"the move shows boards to everyone and needs their number","hint":{"reason":"share"}},"boards":13}
```

So a client that read the tree before a folder was shared, or before a board came into it, publishes nothing unseen; `confirm` is no answer to this.
`shares` is ignored where nothing is asked: inside an area, to Personal, and while `private` is false. Only these two routes move a board or folder between the
areas. A new board in a shared folder, by a create or an import, is made there; a save or an import over a board and the delete of a folder stay in their area; an
administrator's move of the area of a disabled user has its own confirmation, in a dialog that names their number, and the user's ETag. A client of an earlier release takes the 409 for a failed change: it says
"The change could not be saved. Try again." and leaves the board where it is, until its page is loaded again. An earlier release of the server refuses `shares` as an
unknown member (400), so during a rolling deploy such a move may have to be made again.

To alerting a personal board is a missing board, for its owner too ([alert rules](alert-rules-api.md#personal-boards)).

### Imported boards

The server doesn't convert dashboards of other tools; the client does
([ADR-0091](../../designs/adr/0091-one-dashboard-converter-in-the-client.md)). It stores such a board like any other and
beside it a record: where the board came from, and the report of the conversion (#888, SRF-025). The code is in
`boards/imports.go`, `store/board_imports.go` and `gateway/imports.go`.

`import` in a create or a save:

| Member | |
|---|---|
| `key` | names the board at its source, 1 to 200 characters |
| `hash` | the SHA-256 of the board at its source, 64 lower-case hex digits |
| `name` | the file's name, at most 200 characters |
| `converter` | the version of the converter, from 1 |
| `report` | a JSON object of at most 512 KiB, not deeper than 32. It is stored and answered as data, its values as they were sent, never read. With the spec it must fit the 2 MiB of a body |
| `again` | creates only: `true` makes another board of a key that has one |

Board, version (`source` is `import`) and record are written in one transaction, or none of them. A bad member is
400 at `/import/<member>` (`imports.<member>.invalid`, `imports.report.tooLarge`).

- **Create.** 409 `conflict` with `hint.reason` `imported` and `hint.uid` when a live board that the caller may see, in the same
  [area](#shared-and-personal), has the key, unless `again` is true. Two imports of one key at once make one board.
- **Replace.** A `PUT` with `import` is a new version with its own record. 409 with `hint.reason` `edited` when somebody has
  saved the board since its last import, or it was never imported; a stale `If-Match` is the usual
  409. An unchanged spec writes nothing: `changed` is false, and the record stays as it was, report included.
  A `key` that isn't the one of the board's record is 400 at `/import/key` (`imports.key.other`).
- **Lookup.** `POST /board-imports/lookup` answers which of the keys have live boards that the caller may see, at most
  1,000, in both areas: `{"key","hash","converter","uid","title","folder","etag","edited"}`. A key can have several.
- **Report.** `GET /boards/{uid}/import` is the newest record. A board without one is 404 like an unknown board.

**After a move to Shared** the records written before it are their author's alone: for everyone else the board has none, in the
report, the lookup and the refusals. They were written in private (IA-029). Records written while sign-in was off are everybody's. So it is with every import of a board that somebody moves to Personal and
back: it becomes private to its author with the second move, and for others the board counts as edited though nobody has saved it. A replace after the move writes one that
all can read. A release before migration 49 refuses `import` with `board.json.unknownKey` and writes nothing.

### Delete

A delete is a soft delete: the board gets `deleted_at` and a new ETag, and its versions, its [history](#history) and its audit
events stay. A deleted board answers 404 and leaves the list, the starred list and the recent list, until it is [brought back](#deleted-boards).

### History

Every version stays, those of deleted boards too. Beside its spec a version keeps what it changed, and beside the versions stand the moves, deletions and returns, which make none (migration 55, [the tables](database.md#schema-migration-55)).
The code is in `boards/history.go`, `boards/specs.go`, `boards/restore.go`, `boards/deleted.go` and `queries/board_history.sql`.

**Reading.** `GET …/versions` has a page of versions and in `events` what happened from the oldest of them on and before `before`, on the last page also what is older; at most 200, the newest. `GET …/versions/{n}` has the spec in
the newest schema; `schemaVersion` is the one it was written in, and `importName` the file that an import was made from, by its [record](#imported-boards). `GET …/versions/{n}/diff/{other}` works out every fact between the two, uncut, and the RFC 6902 patch. All three also answer for a deleted board, to
callers with `board.write`; to others it is unknown.

**Who sees what** ([T11-031](../../designs/technical/T11-postgres-schema.md#t11-031--what-was-written-in-private-stays-private)). Everything here is for a caller who may open the board:

| | Everybody | Its author |
|---|---|---|
| A version written in Shared, or in the one area of all while sign-in is off | yes | yes |
| A version written in somebody's Personal | only if it was live when the board came to Shared: who and when and the spec, without `source`, `message`, `importName`, `restoredFrom` and `changes` | yes, with `private` true; `others` says whether anybody else sees it |
| What a version changed | if the version before shows too | the same |
| A move, a deletion | unless it was inside somebody's Personal | yes |
| A deleted board | unless it was deleted in somebody's Personal | yes, if they may edit boards |

- What is hidden is a number that was never used: 404 `board not found`, the same bytes. `more` counts only what shows.
- The conditions are in the `WHERE` of `HistoryBoard`, `BoardVersions` and `BoardEvents`; `itest:board-history-who` holds them by random sequences against a model.
- Of a version without the mark, from before migration 55 or by an older server, those show that were readable when the board left Shared, or above `shared_version`. The one that had come to Shared
  stays everybody's through later moves: the event of a move to Personal keeps its number, which counts only if the board was `live` then. Of a deletion without an event the head
  decides. So less may show than there was, never more.

**Specs are read apart** (T11-030). The rows are read in one snapshot, without a spec. Then `versionSpecs.Read` gets those that are asked for, outside any transaction; today from the database (`dbSpecs`). When the
source is away the answer is 503 with the reason `versions_away`. A list reads specs only for facts that are missing or have another `v`: newest first, until 4 MiB are read, from the database alone. What is left has
no `changes`, and nothing is written back. A page of 50 reads some 160 blocks of versions, whatever the versions weigh and however many there are (`itest:board-history-cost`).

A spec that can't be read leaves its row in the list. `unreadable` says `newer` (a newer release wrote it), `invalid` (today's rules refuse it) or `gone` (its source no longer has it); what the next version changed is then
`other` with the name `unreadable`. A diff with it is 409 with `hint` `{"reason": "version_unreadable", "why", "version"}`.

**What a save changed** (`spec.Changes`, [ADR-0104](../../designs/adr/0104-what-changed-in-a-board-is-worked-out-at-the-save.md)) is a list of facts, at most 50, the most telling first, and how many `more` there are. A save, an import over a board and an alert
rule pinned to a new panel write them; the first version has none.

```json
{"v": 2, "more": 0, "items": [
  {"what": "panel", "did": "changed", "id": "p-3", "name": "Latency", "parts": ["query", "thresholds"]},
  {"what": "panel", "did": "changed", "id": "p-4", "name": "CPU Usage", "parts": ["kind"], "from": "line", "to": "table"},
  {"what": "layout", "did": "changed", "n": 4}]}
```

| `what` | Its members |
|---|---|
| `title` | `from`, `to` |
| `section` | `id`, `name`; changed: `parts` of `title` (with `from`, `to`) and `open`. Without an id, `parts` `["order"]`: the sections came into another order |
| `panel` | `id`, `name`; changed: `parts` of `title`, `query`, `kind`, `look`, `thresholds`, `fields`, `options`, `description`, `step`, `section`. `from` and `to` are the titles or the kinds; a panel whose title and kind both changed has two facts |
| `variable` | `id`, its name; `name`, its label or else its name. Without them, `parts` `["order"]` |
| `time`, `refresh`, `zone` | `from`, `to`, each absent for none; of the time the two ends with a space between |
| `tags` | `n`, how many were put on and taken off |
| `layout` | `n`, how many panels were moved or resized within their section |
| `other` | Nothing: something changed that none of these says |

`did` is `added`, `removed` or `changed`. Panels are paired by id over the whole board, then by title and kind where both boards have one such panel; `was` is then the id in the older board. Sections are paired by title and panels, by id and title, by title where both
boards have one such section, then by id, since an import numbers them by their place. A panel or section of which only the id changed has a fact
with `was` and no `parts`, after all others and not counted in `more`: no news, but whoever reads several saves as one can follow it, as an id is free again once its panel is removed. Variables are paired by name: one whose name changed is one removed and one added. Names and texts have at
most 80 code points. `look` is the legend, the unit, the names of series, the axes and the options of drawing; `options` the other options. Facts under another `v` are worked out again by whoever reads them.

**Moves, deletions and returns** (`boards/events.go`). One event for a board that is moved, deleted or brought back; for a folder that goes to the other area one for each board in it; for a folder that is deleted one for each live board, which goes to the folder around it. There
is none for a folder moved within its area, for the deletion of a leaver's area and for the day sign-in is turned on. A deleted board gets one when its folder goes to Personal, not when it comes to Shared. An event has no name of a folder in Personal.

**Private** is what is written or done in the Personal area of a person, and nothing in the one area of all while sign-in is off. It stays marked when the board goes to Shared
([T11-031](../../designs/technical/T11-postgres-schema.md#t11-031--what-was-written-in-private-stays-private)).

### Restoring a version

`POST …/versions/{n}/restore` saves the board as it was in version n, as the next version: `source` is `restore`, `restoredFrom` is n, and `message` the note. Nothing is taken out of the history, so Undo is another restore. Only a live
board can be restored; a deleted one is 404 until it is brought back.

1. The version's row is read as the caller may see it, and its spec through `versionSpecs.Read`, in no transaction that holds a lock.
2. Then it is a save, with its checks, link states and audit event (`board.restore`). Under the board's row lock the server asks again whether this is the same board and the caller still sees the version, and then
   compares: a board that is as the version already is answered with `changed` false, whatever `If-Match` says. So a request can be sent twice and makes one version.

| Refusal | |
|---|---|
| 404 | the board or the version isn't there or is hidden, always the same bytes |
| 409 with `current` | somebody saved meanwhile, as for a save |
| 409 `version_unreadable`, with `why` and `version` | that version can't be read, or the live board: then `version` is the live one. Nothing is written over a board by a newer release |
| 409 `private` | the version was written in private and never was live in Shared, and the board is in Shared now. Not for the version that came to Shared, which everybody has seen, and not when nothing would be written. With `showPrivate` true it is restored, and everyone who can open the board sees it |
| 400 | what a save would refuse, such as a time zone that this server doesn't know and the live board doesn't have |

**The preview** (`GET`) writes nothing. `same` says that a restore would change nothing, `private` that it needs `showPrivate`, `changes` has at most 50 facts from the live board to the version. `rules` has the alert rules
whose link would become unlinked (`after` `unlinked`, with `reason`) or come to differ (`drifted`), by `linkstate.Preview`, the same rules that the save uses. A rule that is unlinked or differs already isn't there. `state` is how the rule is now. Of
rules that the caller may not read only `hidden` is told.

### Deleted boards

`GET /deleted-boards` has those that the caller may bring back, the last deleted first: with [what of a history shows](#history), so what somebody deleted in their Personal area is in nobody else's list. Only who may edit boards has the list. A row says beforehand:

| Member | |
|---|---|
| `folder`, `place`, `area` | where the board would come back to: the folder's uid and the titles on the way to it |
| `folderGone` | the way to the folder it was deleted in, if that is deleted too. The board is in the folder around that one by now |
| `private` | it was deleted in somebody's Personal area and came to Shared with its folder: a leaver's area, or a folder that an older server shared. Only that person finds it, and everybody sees it once it is back |
| `linkTaken`, `linkOpens` | another board [got its uid](#ids-of-the-callers-choice), so it has another one; and which board its old link opens, if the caller may see that. For a board that has no event in its history the [audit log](database.md) tells, for 13 months and not of a board in Personal: there `linkTaken` may be false though the uid went away |
| `deletedBy` | absent for a board deleted before migration 55, by an older server, or with the area of a leaver |

`uid` is the one that the board has now. `nextCursor` goes into `cursor` for the next page.

`POST /deleted-boards/{uid}/restore` brings it back: the same board with its versions, its stars and its new ETag. Its version stays. Without `folder` it goes where it is, at the top of its area if that folder is deleted. `folder` has to be
in the same area (400 `boards.folder.area`), since a return doesn't change the area.

- **Who sees it.** A board whose row has `private` true needs `showPrivate` true, as everybody who can open boards sees it afterwards. Without it the answer is 409 with the reason `private`, and nothing is written. So a board that was private
  never shows to others without somebody saying so, here as with a move to Shared and a restore.

- **Locks.** It holds the folder, then the board's row, and then asks for the board again. If the board got another folder, uid or area meanwhile it starts again, three times at most, and answers 503 after that. So a board never comes back
  into a folder that is being deleted.
- **Alert rules** that were linked to the board are linked to it again ([a board that comes back](rule-link-lifecycle.md#a-board-that-comes-back)).
- **Sent twice.** If coming back was the last that happened to a live board the answer is 200 with `changed` false. Any other live board is 409 with the reason `not_deleted`.
- The audit event is `board.undelete`, with both folders when it came back into another one in Shared.

### Starred and recent boards

The starred and recent lists belong to the principal, in its organisation. Each view recorded with
`PUT /me/recent-boards/{uid}` stores a view time for the board, and the recent list is ordered by
it, newest first:

- With `at`, the view time is the client's navigation time, clamped to [now − 1 day, now + 5 min]
  (now is the transaction's start, `now()`); without `at`, it is now. A fast client clock can
  therefore not pin a board at the top for more than 5 minutes.
- The greater of the stored and the new time wins, so a view whose request commits late (for
  example after the client gave up waiting) never moves a board above a later view of the same
  app instance, as long as both times are inside the window. Clamped views (and views without
  `at`) order by the transaction start, best effort, which is not commit order; views from other
  browsers or app instances order by their clocks, best effort.
- On an equal time, the later write sorts first: when the new time falls in the same millisecond
  as other boards' times, those keep their order a microsecond apart below it and the new view
  takes the millisecond's last microsecond. A tie never moves a view into a later millisecond.

**Ordering guarantee:** Recent follows navigation order within one app instance (stamps are
monotonic per app); across browsers or app instances the order is best effort and subject to clock
skew; ties on an equal timestamp are broken by the later write; clamped views use the server
transaction start time (`now()`), best effort.

The server keeps the 200 most recent views per principal and drops older ones; concurrent views of
one principal are serialised by a transaction-scoped advisory lock on the organisation and user, so
the limit and the tie-break also hold under concurrency. A list returns at most 50.

## Audit events

Every create, change and delete writes one row of `audit_events` in the same transaction as the
change, so the two commit or roll back together (T11-006, T06-004):

| `action` | When | `diff` |
|---|---|---|
| `board.create` | `POST` | `[{"op":"add","path":"","value":<spec>},{"op":"add","path":"/folder","value":<uid>}]`, the folder as `board.move` has it |
| `board.update` | a `PUT` that changed the spec | the RFC 6902 JSON Patch from the previous spec to the new one |
| `board.delete` | `DELETE` | none (`NULL`) |
| `board.uid.free`, `folder.uid.free` | a create under the uid of a deleted one, before its `create`; the uid is the event's `resource_id` | `test`, then `replace`, of `/uid` with the deleted one's new uid; for a folder also `add` of `/rules`, the uids of the alert rules that moved |
| `board.move` | a move to another folder | `test`, then `replace`, of `/folder`; to the other area, of `/area` (`shared`, `personal`) before it |
| `folder.create` | `POST /folders` | `[{"op":"add","path":"","value":{"title","parent"}}]` |
| `folder.rename`, `folder.move` | `PATCH /folders/{uid}`: one event each when both change, the rename first | `test`, then `replace`, of `/title` or `/parent` |
| `folder.delete` | `DELETE /folders/{uid}` | a `test` of `{title, parent, boards, folders}` (the uids moved up), then `remove` |

In a Personal area they say the same ([ADR-0106](../../designs/adr/0106-the-audit-log-tells-everything-to-administrators.md)); `personal` is the uid of its top. A
`folder.move` between the areas has `/area` and `/parent`, and adds `/boards` and `/rules`, the uids of the live boards moved and of the rules refiled. Events from before this have no diff of what was personal.

`resource_kind` is `board` or `folder`, `resource_id` the uid, `actor_kind` `local`, `actor_id` the local
principal's id, and `request_id` the request's `X-Request-Id`. The patch compares the two canonical
specs: objects key by key in sorted order (remove, add, or compare the values), arrays index by
index, then removes from the end and adds at the end; anything else is a `replace`.

The events of an organisation form a hash chain (T11-017):
`hash = SHA-256(prev_hash ‖ canonical event)`, where the event is the JSON object of `action`,
`actor_id`, `actor_kind`, `at` (UTC, microseconds, `2006-01-02T15:04:05.000000Z`), `diff`, `id`,
`org_id`, `request_id`, `resource_id` and `resource_kind`, with `null` for an absent `actor_id`,
`request_id` or `diff`. The first event has no `prev_hash`. Appends are serialised per organisation
by an advisory lock; each event's `at` is strictly after the previous one. The chain head is kept
in `audit_chain_heads`, so the chain continues when older events pass the retention floor. The app
role cannot update or delete audit events (T11-017).

## Errors

| Status | `error.code` | Message | When |
|---|---|---|---|
| 400 | `invalid` | `invalid board` (with `fields`) | the spec is refused ([validation](#validation)) |
| 400 | `invalid` | `invalid request` (with `fields`) | the envelope is refused ([request bodies](#request-bodies)), or a list's `q` (`boards.q.invalid`) or `tag` (`boards.tag.invalid`) is ([listing and search](#listing-and-search)) |
| 400 | `invalid` | `invalid request` (with `fields`) | `before` (`boards.before.invalid`) or `limit` (`boards.limit.invalid`) of a [history](#history) |
| 400 | `invalid` | `bad request` | the body cannot be read, or a parameter does not parse |
| 400 | `invalid` | `message must be valid text of at most 500 characters` | `message` too long or containing U+0000 |
| 400 | `invalid` | `If-Match must be an ETag from this API` | see [concurrency](#concurrency-etag-and-if-match) |
| 404 | `not_found` | `board not found`, `folder not found` | see [routes](#routes) |
| 409 | `conflict` | `the uid is taken` | see [ids of the caller's choice](#ids-of-the-callers-choice) |
| 409 | `conflict` | `folder is managed from its source`, `a folder with this title is here already`, `folder changed since it was read`, `folder is not empty` | see [folders](#folders) |
| 409 | `conflict` | `the move needs to be confirmed`, `the move shows boards to everyone and needs their number` | see [Shared and Personal](#shared-and-personal) (body `MoveConflict`) |
| 409 | `conflict` | `version 3 can't be read` | see [history](#history) |
| 409 | `conflict` | `board changed since it was read` | stale `If-Match` (body `BoardConflict`) |
| 413 | `invalid` | `request body too large` | a body over 2 MiB |
| 428 | `invalid` | `If-Match is required` | `PUT` or `DELETE` without `If-Match` |
| 503 | `unavailable` | `the earlier versions of boards can't be read now` | the source of their specs doesn't answer (`hint.reason` `versions_away`) |
| 503 | `unavailable` | `board saved by a newer server version` | the head was written by a newer schema version; logged at `warn` |
| 503 | `unavailable` | `configuration store unavailable` | no store, or Postgres failed (logged at `error` as `msg=boards` with `op` and `error`), including a save whose month has no audit partition |

A request whose client went away is rolled back and writes nothing.

## Designs

IA-001, IA-002 (the saved time range), IA-003, IA-006, IA-021 (Starred and Recent, the ordering
guarantee) and ENT-022 (subsets) in
[02](../../designs/product/02-information-architecture.md) and
[11](../../designs/product/11-enterprise.md); T06-021 (body limit) and §5.2 (`conflict`) in
[T06](../../designs/technical/T06-bff-architecture.md); T11-005, T11-006, T11-016, T11-017 and §4.3
(`recent_views.viewed_at`) in
[T11](../../designs/technical/T11-postgres-schema.md); gates `unit:board-spec`, `itest:board-crud`,
`itest:board-prefs`, `itest:board-find`, `itest:board-tags`, `itest:board-list-snapshot` and
`itest:board-tags-old-binary`, for folders (IA-006, SRF-026, T11 §4.3) `itest:folder-tree` to
`itest:folders-migration`, for the areas (IA-029, ALR-101) `itest:board-visibility` to `itest:personal-migration`, for board spec v9 (board variables, IA-006, SRF-017; plan #289)
`unit:board-spec` and `itest:board-spec-old-binary` (v8 against v9), and for board spec v5 `unit:board-spec-widgets`,
`itest:board-zones-grandfathered` and `itest:board-spec-old-binary`, and for board spec v6
`unit:board-spec-board-list`, in
[T05](../../designs/technical/T05-testing-and-performance.md) §7.1;
board tags and the board search (T24-021, T24-029, §5.5, §5.6, §6; VIZ-053, SRF-026), and the
widgets version (T24-002, T24-003, §5.1; VIZ-053 staged, VIZ-031, VIZ-057), and the board-list
version (T24-020, T24-021, §5.0, §5.5; VIZ-031, VIZ-065) in
[T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md); T11-015 (mixed versions) in
[T11](../../designs/technical/T11-postgres-schema.md);
board spec v3 (`vis.options`, T22-002, §6.1; VIZ-031, VIZ-086) and board spec v15 (the
multi-query version, §6.6; SRF-030, gate `unit:board-spec-queries`) and board spec v30 (the
grouped-bars version, §4.9.2; gates `unit:board-spec-grouped`, `itest:board-spec-old-binary`) and
board spec v35 (the pie-style version, §6.5.3; gates `unit:board-spec-pie-style`,
`itest:board-spec-old-binary`) in
[T22](../../designs/technical/T22-value-categorical-and-table-panels.md); board spec v31 (the
field-config version, §6, T28-008; gates `unit:board-spec-fields`, `itest:board-spec-old-binary`)
in [T28](../../designs/technical/T28-field-configuration-and-import.md), as are board spec v34 (the
series-style version, #565; the same gates) and v36 (the table-fields version, #888; gates
`unit:board-spec-table-fields`, `itest:board-spec-old-binary`) and v39 (the tile-fields version, #565; gates
`unit:board-spec-tile-fields`, `itest:board-spec-old-binary`); board spec v37 (the min-step version, #888;
gates `unit:board-spec-min-step`, `itest:board-spec-old-binary`) in
[ADR-0092](../../designs/adr/0092-a-minimum-step-and-a-data-interval.md); board spec v38 (the all-listed
version, SRF-017, #888; gates `unit:board-spec-all-listed`, `itest:board-spec-old-binary`) in
[04](../../designs/product/04-surfaces.md); board spec v40 (the description version, VIZ-152, #888; gates
`unit:board-spec-description`, `itest:board-spec-old-binary`) in
[05](../../designs/product/05-visualisation-catalogue.md); board spec v41 (the legend-table version, T22-019, §6.4.1, #888; gates
`unit:board-spec-legend`, `itest:board-spec-old-binary`) in
[T22](../../designs/technical/T22-value-categorical-and-table-panels.md); board spec v42 (the field-colour version, T28-004, §6, #888; gates
`unit:board-spec-colour`, `itest:board-spec-old-binary`), v43 (the field-mappings version, T28-005, §6, #423; gates `unit:board-spec-mappings`,
`itest:board-spec-old-binary`), v44 (the field-thresholds version, T28-003, §6, #422; gates `unit:board-spec-field-thresholds`,
`itest:board-spec-old-binary`) and v45 (the colour-by-value version, T28-004, §6, #422; gates `unit:board-spec-colour-by-value`,
`itest:board-spec-old-binary`) in
[T28](../../designs/technical/T28-field-configuration-and-import.md); board spec v32 (the tooltip
version, T27-016, §6; gates `unit:board-spec-style`, `itest:board-spec-old-binary`) in
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md); board spec v33 (the
log-patterns version, T26-051, §5.3; gates `unit:board-spec-log-patterns`,
`itest:board-spec-old-binary`) in [T26](../../designs/technical/T26-log-panel.md); the expressions over a
panel's queries (§4.14 v1, `itest:planner-expressions`) in
[T07](../../designs/technical/T07-scene-query-planner.md);
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md),
[ADR-0015](../../designs/adr/0015-go-bff.md).
