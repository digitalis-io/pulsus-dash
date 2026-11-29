# Boards API

The server stores boards as versioned documents in Postgres and serves them over REST under
`/api/dash/v1`. Each save writes an immutable version and one audit event, with optimistic
concurrency through `ETag` and `If-Match`. The same API keeps the starred and recently viewed
boards of the principal. The contract is in `api/openapi.yaml` (tag `boards`), and the client's
TypeScript types are generated from it.

Boards belong to the organisation: every tenant binding of the organisation sees the same boards.
There is no authentication or permission check yet (decision D12 in
[the designs README](../../designs/README.md)). Every request acts as the fixed local principal:
id `00000000-0000-0000-0000-000000000001`, kind `local`, shown as `Local user`. It is the author of
every version, the actor of every audit event, and the owner of the starred and recent lists.

The tables are described in [the database page](database.md#schema-migration-2), and the board
tags cache in [migration 4](database.md#schema-migration-4).

## Board spec v21

A board is a JSON object, called the spec. The server stores it with `schema_version` 21. Version 2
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
versions 16 to 20 are those of #370, #372, #170, #414 and #405, which stack below this one;
version 21, the histogram version (#208), adds the data kind `histogram` and its options
([histogram](#histogram-v21)).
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
      "query": {
        "lang": "promql",
        "text": "sum(rate(http_requests_total[5m]))"
      },
      "vis": { "kind": "line" }
    }
  ],
  "sections": [
    { "id": "s-1", "title": "Latency", "collapsed": true, "panels": [] }
  ]
}
```

| Field                       | Type                                                                               | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`                     | string, required                                                                   | not empty after trimming; at most 200 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `time`                      | object, optional                                                                   | the saved time range: `from` and `to`, both required (IA-002). Omit the key for none; `null` is refused                                                                                                                                                                                                                                                                                                                                                                                               |
| `time.from`, `time.to`      | string                                                                             | `now`, `now/d`, `now-<n><unit>` (`n` 1–99999, unit `s`, `m`, `h`, `d` or `w`), or an RFC 3339 time with minutes, optional seconds and milliseconds, and `Z` or an offset                                                                                                                                                                                                                                                                                                                              |
| `tags`                      | array, optional (v4)                                                               | 0 to 16 unique tags, each `^[a-z0-9][a-z0-9_.:/-]{0,63}$` (the `AnnotationTag` of the annotations API). Their order is kept; `[]` is the same as no key (the canonical form drops it); `null` is refused. The list's search and tag filter match them ([listing and search](#listing-and-search))                                                                                                                                                                                                     |
| `panels`                    | array, required                                                                    | the ungrouped panels, drawn above the sections                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `sections`                  | array, required                                                                    | at most 50                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `sections[].id`             | string                                                                             | `^[a-z0-9-]{1,40}$`, unique in the board                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `sections[].title`          | string                                                                             | at most 200 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sections[].collapsed`      | boolean                                                                            | a collapsed section renders and queries nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `sections[].panels`         | array                                                                              | the section's panels, in their own grid                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `panels[].id`               | string                                                                             | `^[a-z0-9-]{1,40}$`, unique in the board (panels and sections share one namespace)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `panels[].title`            | string                                                                             | at most 200 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `panels[].grid`             | object                                                                             | `x` 0–11, `w` 1–12, `x + w` ≤ 12, `y` 0–9999, `h` 1–100, all integers. The grid has 12 columns; two panels of the same grid (the top level, or one section) must not overlap                                                                                                                                                                                                                                                                                                                          |
| `panels[].query`            | object; required on a data panel unless it has `queries`, refused on a widget (v5) | `lang` `promql` or `logql`; `text` at most 16 384 bytes                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `panels[].queries`          | array, optional (v15)                                                              | 2 to 4 queries `{ref, lang, text, legendFormat?}` in place of `query` ([below](#multiple-queries-v15)); refused on a widget and on a `logs` panel                                                                                                                                                                                                                                                                                                                                                     |
| `panels[].vis`              | object                                                                             | `kind`: a data kind `auto`, `line`, `bars`, `heatmap`, `stat`, `logs`, `barchart`, `pie` or `geomap` (v7), or a widget `text` or `clock` (v5), or `boardList` (v6). The web client draws `barchart` (#173 Part 3b) but not `pie` or `geomap` yet: such a panel sends no query and says so ([the panel runtime](../client/boards.md#bar-chart-panels-173-part-3b), [map panels](../client/boards.md#map-panels-234-part-1)); nor `text`, `clock` and `boardList` yet ([widgets](../client/widgets.md)) |
| `panels[].vis.thresholds`   | object, optional                                                                   | `direction` `above` or `below`, and `steps`: 1 to 8 objects of `value` (a number: 0, or 1e-9 ≤ \|value\| ≤ 1e15; no two equal), `state` (`watch`, `degraded` or `failing`) and `label` (at most 200 characters; `""` shows the value). Valid on every data kind; drawn on line, bars and stat. Refused on a widget                                                                                                                                                                                    |
| `panels[].vis.legend`       | object, optional                                                                   | `mode` `table`, `list` (v11) or `hidden`; absent means `table`. A `list` may set `placement` and `value` ([below](#list-legends-v11)). Refused on a widget                                                                                                                                                                                                                                                                                                                                            |
| `panels[].vis.unit`         | object, optional (v8)                                                              | the panel's unit, `PanelUnit`: `id` required, `suffix` with `custom` only ([below](#panel-units-v8)). Valid on every data kind; refused on a widget                                                                                                                                                                                                                                                                                                                                                   |
| `panels[].vis.legendFormat` | string, optional (v10)                                                             | the series name template, such as `{{instance}} select`: 1 to 256 code points ([below](#legend-names-v10)). Valid on every data kind; refused on a widget                                                                                                                                                                                                                                                                                                                                             |
| `panels[].vis.options`      | object, optional                                                                   | the kind's options, every key optional (below). `{}` is valid on every kind; `null` is refused                                                                                                                                                                                                                                                                                                                                                                                                        |

#### `vis.options` (v3)

Which keys a kind allows, their types and their values (T22 §6.1). Any other key is
`board.json.unknownKey`, whatever its value. The server reads the members of `vis` in any order:
`options` may come before `kind`.

| Key              | Type    | Values                                                                                                        | Kinds                             |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `reducer`        | string  | `last`, `first`, `mean`, `min`, `max`, `sum`, `count`                                                         | auto, barchart, geomap, pie, stat |
| `baselineOffset` | string  | `1h`, `1d`, `7d`, `28d`                                                                                       | barchart, stat                    |
| `categoryBy`     | string  | `""` (use the effective label), or a label name `^[A-Za-z_][A-Za-z0-9_.]{0,99}$`                              | barchart, pie                     |
| `sort`           | string  | `valueDesc`, `valueAsc`, `label`, `none` (a board list has its own values, [below](#board-list-boardlist-v6)) | barchart, pie, stat               |
| `orientation`    | string  | `horizontal`, `vertical`; on stat also `auto`                                                                 | barchart, stat                    |
| `valueLabels`    | boolean |                                                                                                               | barchart                          |
| `min`, `max`     | number  | \|v\| ≤ 1e15; when both are set, `min` < `max`                                                                | barchart, stat                    |
| `donut`          | boolean |                                                                                                               | pie                               |
| `labels`         | string  | `percent`, `value`, `name`, `none` (a geomap has its own values, [below](#geomap-geomap-v7))                  | geomap, pie                       |
| `parts`          | boolean |                                                                                                               | auto, pie                         |
| `layout`         | string  | `single`, `grid`                                                                                              | stat                              |
| `colourMode`     | string  | `value`, `background`, `none`                                                                                 | stat                              |
| `textMode`       | string  | `auto`, `value`, `valueAndName`, `name`; not `value` with `layout` `grid`                                     | stat                              |
| `graphMode`      | string  | `sparkline`, `none`                                                                                           | stat                              |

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

| Key         | Type    | Values                                                                                                                                                                                                                                                                                                                            | Default                  | Kinds |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ----- |
| `mode`      | string  | `markdown`, `code`                                                                                                                                                                                                                                                                                                                | `markdown`               | text  |
| `content`   | string  | at most 65 536 UTF-8 bytes                                                                                                                                                                                                                                                                                                        | `""`                     | text  |
| `language`  | string  | `plaintext`, `json`, `yaml`, `sql`, `promql`, `logql`, `go`, `shell`; only with `mode` `code`                                                                                                                                                                                                                                     | `plaintext`              | text  |
| `zones`     | array   | 1 to 12 objects `{tz, label}`, both required strings: `tz` `""` (the Context zone) or a zone name ([zones](#clock-zones)), no two the same; `label` at most 64 characters (`""` shows the city)                                                                                                                                   | `[{"tz":"","label":""}]` | clock |
| `hourCycle` | string  | `auto`, `h12`, `h23`                                                                                                                                                                                                                                                                                                              | `auto`                   | clock |
| `seconds`   | boolean |                                                                                                                                                                                                                                                                                                                                   | `false`                  | clock |
| `date`      | boolean |                                                                                                                                                                                                                                                                                                                                   | `true`                   | clock |
| `countdown` | object  | `{to, label, after}`, all required strings: `to` an RFC 3339 time with seconds and `Z` or an offset (`2026-11-26T14:00:00+09:00`, fractions up to 9 digits) naming a real time (29 February only in leap years, hour 0–23, minute and second 0–59, offset at most 23:59); `label` 1 to 64 characters; `after` `countUp` or `hide` | absent: no countdown     | clock |

The defaults are the client's (`client/src/widgets/spec.ts`): the server stores only the keys that
are sent. `text` allows only `mode`, `content` and `language`; `clock` only the other five.

#### Board list: `boardList` (v6)

A board list is a widget (no `query`, no `thresholds` or `legend`, as above) that lists boards: the
principal's Starred or Recent boards, a title search, or the boards with one tag (T24-020, T24-021).
Its `vis.options` keys, every one optional (T24 §5.5):

| Key     | Type   | Values                                                                                                             | Default   |
| ------- | ------ | ------------------------------------------------------------------------------------------------------------------ | --------- |
| `mode`  | string | `starred`, `recent`, `search`, `tag`                                                                               | `starred` |
| `query` | string | at most 100 characters, no control character (U+0000–001F, U+007F–009F); only with `mode` `search` (`""` included) | `""`      |
| `tag`   | string | a tag `^[a-z0-9][a-z0-9_.:/-]{0,63}$`; required with `mode` `tag`, refused otherwise                               | absent    |
| `limit` | number | a whole number from 1 to 50 (`10`, `1e1`; not `2.5`)                                                               | `10`      |
| `sort`  | string | `default`, `incidents`                                                                                             | `default` |

`mode` and `sort` are shared keys: on a `boardList` they take these values, on `text` (`mode`) and
the charts (`sort`) their own. The rules, in key order (`sort`, `mode`, `query`, `tag`, `limit`):

| Key           | Valid when                                                                                    | Else, at `…/vis/options/<key>`                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `sort`        | `default` or `incidents`                                                                      | `board.options.sort.invalid`                                                                                   |
| `mode`        | `starred`, `recent`, `search` or `tag`                                                        | `board.options.mode.invalid`; then `query` and `tag` are checked only for their own form, not against the mode |
| `query`       | at most 100 code points, no control character, and the mode (absent is `starred`) is `search` | `board.options.query.invalid`                                                                                  |
| `tag` present | a valid tag and the mode is `tag`                                                             | `board.options.tag.invalid`                                                                                    |
| `tag` absent  | the mode is not `tag`                                                                         | `board.options.tag.invalid` at `…/tag`                                                                         |
| `limit`       | a whole number from 1 to 50                                                                   | `board.options.limit.invalid` (a string is `board.json.type`)                                                  |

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

| Route                           | Envelope                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------ |
| `POST /api/dash/v1/boards`      | `{"spec": …}`: `spec` required, no other key                                               |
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

| Key                    | Type             | Values                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Default                           |
| ---------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `location`             | object           | `{mode}` plus the members of its mode only: `auto` (none); `coords` with `lat` and `lon`, the label keys of the latitude and the longitude; `geohash` with `field`, the geohash label; `lookup` with `field` and `gazetteer` (`country`, `region`, `iata` or `cloud`) and, with `region` only, an optional `country` of two upper-case letters (`GB`) that prefixes a value without `-`. Each label key is a label name `^[A-Za-z_][A-Za-z0-9_.]{0,99}$` | `{"mode":"auto"}`                 |
| `reducer`              | string           | as above: a range result's series are reduced with it; an instant result has one value                                                                                                                                                                                                                                                                                                                                                                   | `last`                            |
| `size`                 | object           | `{by, min, max}`, every member optional: `by` `value` or `fixed`; with the defaults applied, 2 ≤ `min` ≤ `max` ≤ 40 (CSS px radii)                                                                                                                                                                                                                                                                                                                       | `{"by":"value","min":4,"max":20}` |
| `colour`               | string           | `group`; `state` only when the panel has `vis.thresholds` with at least one step                                                                                                                                                                                                                                                                                                                                                                         | `group`                           |
| `groupBy`              | string or `null` | a label name; its values group the markers (colour and pattern)                                                                                                                                                                                                                                                                                                                                                                                          | `null`                            |
| `symbol`               | string           | `circle`, `square`, `triangle`, `diamond`                                                                                                                                                                                                                                                                                                                                                                                                                | `circle`                          |
| `labels`               | string           | `auto`, `none`                                                                                                                                                                                                                                                                                                                                                                                                                                           | `auto`                            |
| `cluster`, `wheelZoom` | boolean          |                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `true`                            |
| `view`                 | object or `null` | `{lat, lon, zoom}`, all required numbers: \|`lat`\| ≤ 85.0511, −180 ≤ `lon` < 180, 0 ≤ `zoom` ≤ 14; `null` fits the shown markers                                                                                                                                                                                                                                                                                                                        | `null`                            |

`groupBy` and `view` are the only keys that may be `null`; `null` and an absent key are one stored
value: the server stores the parsed board, so a `null` is read back absent. `perspective`,
`projection`, `depth`, `tilt`, `shadow` and `3d` are `board.json.unknownKey` (the map is honest 2D,
T24-001). Each rule reports one error at its key (`location`, `size` and `view` as a whole), in key
order after the shared keys (`reducer`, `labels`, then `location`, `size`, `colour`, `groupBy`,
`symbol`, `view`):

| Key        | Valid when                                                                                                                       | Else, at `…/vis/options/<key>`                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `location` | a listed mode with exactly its members, each label key a label name, the gazetteer listed and `country` only with `region`       | `board.options.location.invalid` (a member of the wrong type is `board.json.type` at it, an absent `mode` `board.json.required`) |
| `size`     | `by` listed; 2 ≤ `min` ≤ `max` ≤ 40 with the defaults 4 and 20 for an absent member (`{"min":30}` is refused: the maximum is 20) | `board.options.size.invalid`                                                                                                     |
| `colour`   | `group`, or `state` with a threshold step                                                                                        | `board.options.colour.invalid`                                                                                                   |
| `groupBy`  | `null` or a label name                                                                                                           | `board.options.groupBy.invalid`                                                                                                  |
| `symbol`   | listed                                                                                                                           | `board.options.symbol.invalid`                                                                                                   |
| `labels`   | `auto` or `none`                                                                                                                 | `board.options.labels.invalid`                                                                                                   |
| `view`     | `null`, or inside the bounds above                                                                                               | `board.options.view.invalid`                                                                                                     |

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

| Condition                                                                                                                                                                                                                 | Pointer             | `message_key`               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | --------------------------- |
| a `unit` on a widget                                                                                                                                                                                                      | `…/vis/unit`        | `board.json.unknownKey`     |
| `id` not one of the ids above                                                                                                                                                                                             | `…/vis/unit/id`     | `board.unit.id.invalid`     |
| `id` `custom` without a `suffix`                                                                                                                                                                                          | `…/vis/unit`        | `board.unit.suffix.invalid` |
| a `suffix` with any other `id`                                                                                                                                                                                            | `…/vis/unit/suffix` | `board.unit.suffix.invalid` |
| a `suffix` of 0 or more than 16 code points (Go `utf8.RuneCountInString`; a character outside the BMP counts once), or with a Unicode `White_Space` or `Cc` code point (a space, a no-break space, U+3000, U+0085, a tab) | `…/vis/unit/suffix` | `board.unit.suffix.invalid` |

A member other than `id` and `suffix`, a missing `id`, or a value that is not a string is a shape
error (`board.json.unknownKey`, `board.json.required`, `board.json.type`) as anywhere else.

#### Legend names (v10)

`vis.legendFormat` is a text template that names each series the panel shows (T22-018): every
`{{label}}` is replaced by that series' value of `label`, and by nothing when the series has no
such label. The server stores the text as it is and checks only its length; the rendering is the
client's ([legend names](../client/boards.md#legend-names-204)).

```json
{ "kind": "line", "legendFormat": "{{instance}} select" }
```

The rules, after the unit and before the options:

| Condition                                                                                             | Pointer              | `message_key`                |
| ----------------------------------------------------------------------------------------------------- | -------------------- | ---------------------------- |
| a `legendFormat` on a widget                                                                          | `…/vis/legendFormat` | `board.json.unknownKey`      |
| not a string                                                                                          | `…/vis/legendFormat` | `board.json.type`            |
| 0 or more than 256 code points (Go `utf8.RuneCountInString`; a character outside the BMP counts once) | `…/vis/legendFormat` | `board.legendFormat.invalid` |

Any text is allowed within the bound (a NUL is `board.string.nul`, as in every string): braces
that are not a `{{label}}` placeholder are shown as written.

#### List legends (v11)

`vis.legend.mode` `list` draws the legend as a dense list of swatch, name and last value instead of
the table (VIZ-057; [the client](../client/boards.md#list-legends-295)). Two optional members go
with it, and only with it:

| Member      | Values                                                  | Absent means |
| ----------- | ------------------------------------------------------- | ------------ |
| `placement` | `bottom` (under the plot) or `right` (beside it)        | `bottom`     |
| `value`     | `last` (each series' last value) or `none` (names only) | `last`       |

```json
{
  "kind": "line",
  "legend": { "mode": "list", "placement": "right", "value": "none" }
}
```

The rules, in the legend's place (after the thresholds, before the unit), in this order:

| Condition                                   | Pointer                                        | `message_key`                    |
| ------------------------------------------- | ---------------------------------------------- | -------------------------------- |
| `mode` not `table`, `list` or `hidden`      | `…/vis/legend/mode`                            | `board.legend.mode.invalid`      |
| `placement` or `value` not a string         | `…/vis/legend/placement`, `…/vis/legend/value` | `board.json.type`                |
| a `placement` with a mode other than `list` | `…/vis/legend/placement`                       | `board.json.unknownKey`          |
| a `placement` not `bottom` or `right`       | `…/vis/legend/placement`                       | `board.legend.placement.invalid` |
| a `value` with a mode other than `list`     | `…/vis/legend/value`                           | `board.json.unknownKey`          |
| a `value` not `last` or `none`              | `…/vis/legend/value`                           | `board.legend.value.invalid`     |

#### Stat query type (v14)

A `stat` panel's `vis.options` may hold `queryType`: `range` (the default: a range query reduced to
the value, with its sparkline) or `instant` (one instant query at the end of the window, no
sparkline; T22-020, the client's [instant stat](../client/boards.md#instant-stat-292)). Any other
kind refuses the key (`board.json.unknownKey`).

```json
{ "kind": "stat", "options": { "queryType": "instant" } }
```

| Condition                | Pointer                   | `message_key`                     |
| ------------------------ | ------------------------- | --------------------------------- |
| not a string             | `…/vis/options/queryType` | `board.json.type`                 |
| not `range` or `instant` | `…/vis/options/queryType` | `board.options.queryType.invalid` |

#### Refresh and zone (v13)

Two optional board keys say what the board opens with (the client's
[first open](../client/boards.md#the-boards-time-on-first-open-ia-002)):

| Key        | Values                                                                                  | Absent means        |
| ---------- | --------------------------------------------------------------------------------------- | ------------------- |
| `refresh`  | `off`, `10s`, `30s`, `1m`, `5m`, `15m`                                                  | the link's interval |
| `timeZone` | `browser` (the viewer's own) or a zone name, 1 to 64 bytes, of the form of a clock zone | the link's zone     |

```json
{
  "title": "ClickHouse",
  "refresh": "1m",
  "timeZone": "UTC",
  "panels": [],
  "sections": []
}
```

The rules, after the time and before the tags:

| Condition                                                                                                     | Pointer                 | `message_key`            |
| ------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------ |
| not a string                                                                                                  | `/refresh`, `/timeZone` | `board.json.type`        |
| `refresh` not one of the intervals                                                                            | `/refresh`              | `board.refresh.invalid`  |
| `timeZone` empty, over 64 bytes, `Local`, or not of the form `Area/Location` (letters, digits, `_`, `+`, `-`) | `/timeZone`             | `board.timeZone.invalid` |
| on a write, a `timeZone` other than `browser` that is not a zone of this build (and not already on the head)  | `/timeZone`             | `board.timeZone.invalid` |

The existence check is the clock zones' (`CheckZones`): the build's embedded zone list, before the
panels' zones, so a zone stored once stays valid on later saves.

#### Log display (v12)

A `logs` panel's `vis.options` may hold its display (the client's
[saved log display](../client/boards.md#saved-log-display-298)); every key is optional, and any
other kind refuses them (`board.json.unknownKey`):

| Key         | Type             | Values                                                       | Absent means |
| ----------- | ---------------- | ------------------------------------------------------------ | ------------ |
| `wrap`      | bool             |                                                              | false        |
| `order`     | string           | `newest`, `oldest`                                           | `newest`     |
| `rowLabels` | array of strings | 1 to 8 unique label names (`^[A-Za-z_][A-Za-z0-9_.]{0,99}$`) | none         |
| `level`     | string           | `tag`, `none`                                                | `tag`        |

```json
{
  "kind": "logs",
  "options": {
    "wrap": true,
    "order": "oldest",
    "rowLabels": ["app", "pod"],
    "level": "none"
  }
}
```

The rules, after the other option keys, in this order:

| Condition                                                       | Pointer                   | `message_key`                     |
| --------------------------------------------------------------- | ------------------------- | --------------------------------- |
| a key not of its type                                           | `…/vis/options/<key>`     | `board.json.type`                 |
| `order` not `newest` or `oldest`                                | `…/vis/options/order`     | `board.options.order.invalid`     |
| `rowLabels` empty, over 8, a name not matching, or a name twice | `…/vis/options/rowLabels` | `board.options.rowLabels.invalid` |
| `level` not `tag` or `none`                                     | `…/vis/options/level`     | `board.options.level.invalid`     |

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
    {
      "ref": "A",
      "lang": "promql",
      "text": "sum(rate(http_requests_total{code=~\"5..\"}[5m]))"
    },
    {
      "ref": "B",
      "lang": "promql",
      "text": "sum(rate(http_requests_total[5m]))"
    },
    {
      "ref": "C",
      "lang": "expression",
      "text": "A / B",
      "legendFormat": "ratio"
    }
  ],
  "vis": { "kind": "line" }
}
```

The rules, after `query` and before `vis.kind`:

| Condition                                                                 | Pointer                      | `message_key`                   |
| ------------------------------------------------------------------------- | ---------------------------- | ------------------------------- |
| `queries` on a widget (nothing else of it is checked)                     | `…/queries`                  | `board.panel.query.forbidden`   |
| both `query` and `queries` (nothing else of it is checked)                | `…/queries`                  | `board.panel.queries.conflict`  |
| fewer than 2 or more than 4 entries                                       | `…/queries`                  | `board.queries.count`           |
| `queries` on a `logs` panel                                               | `…/queries`                  | `board.queries.kind`            |
| a `ref` not `A`, `B`, `C` or `D`                                          | `…/queries/<i>/ref`          | `board.queries.ref.invalid`     |
| else a `ref` used by an earlier entry                                     | `…/queries/<i>/ref`          | `board.queries.ref.duplicate`   |
| a `lang` not `promql`, `logql` or `expression`                            | `…/queries/<i>/lang`         | `board.query.lang.invalid`      |
| else a data `lang` unlike the first data entry's (one language per panel) | `…/queries/<i>/lang`         | `board.queries.lang.mixed`      |
| a `text` over 16 384 bytes                                                | `…/queries/<i>/text`         | `board.query.text.tooLong`      |
| a `legendFormat` of 0 or more than 256 code points                        | `…/queries/<i>/legendFormat` | `board.legendFormat.invalid`    |
| every entry an `expression`                                               | `…/queries`                  | `board.queries.expression.only` |

Each entry is checked in that order (`ref`, `lang`, `text`, `legendFormat`), entry by entry.
`queries` and an entry's keys follow the shape rules of every object: an unknown key is
`board.json.unknownKey`, a missing `ref`, `lang` or `text` `board.json.required`, `null`
`board.json.null`. The web client writes `query` for one query and `queries` for two or more, so a
panel has one form for each list of queries.

#### Board variables (v9)

`variables` is an array of at most 32 `BoardVariable` objects (#289, IA-006): saved definitions
whose values the board's queries reference as `$name` or `${name}`. Their values live in the board
URL (`var-<name>`, repeated for several values) and are resolved by the client
([board variables](../client/boards.md#board-variables-289)); the server stores the definitions only.

| Key          | Type                                                       | Meaning                                                                                                                                                                         |
| ------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | string, required                                           | `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, not starting with `__` (the macros), unique on the board                                                                                       |
| `label`      | string, required                                           | at most 100 code points; `""` shows the name                                                                                                                                    |
| `kind`       | `query`, `custom` or `constant`, required                  | where the values come from                                                                                                                                                      |
| `query`      | `Query`                                                    | `query` only: `{lang, text}`, `text` `label_values(label)` or `label_values(selector, label)`, at most 4 096 bytes; it may reference only the variables defined before this one |
| `values`     | array of 1 to 200 distinct strings of 1 to 200 code points | `custom`: the values; `constant`: exactly one                                                                                                                                   |
| `multi`      | boolean                                                    | more than one value may be picked                                                                                                                                               |
| `includeAll` | boolean                                                    | All may be picked                                                                                                                                                               |
| `allValue`   | string, 1 to 4 096 bytes                                   | All's regex; absent: `.*`. Only with `includeAll: true`                                                                                                                         |
| `default`    | array of 1 to 200 strings of 1 to 200 code points          | the values used without a `var-` in the URL, written as the URL writes them: `["$__all"]` is All, and a literal that starts with `$` has one more `$`                           |
| `sort`       | `none`, `alphaAsc`, `alphaDesc`, `numAsc` or `numDesc`     | the list order                                                                                                                                                                  |
| `refresh`    | `load` or `timeChange`                                     | `query` only: fetch the list once per board open, or again for every new time range                                                                                             |

```json
{ "name": "node", "label": "Node", "kind": "query",
  "query": { "lang": "promql", "text": "label_values(ClickHouseAsyncMetrics_Uptime{job=\"clickhouse\"}, instance)" },
  "multi": true, "includeAll": true, "allValue": ".+", "default": ["$__all"], "sort": "alphaAsc", "refresh": "timeChange" }
{ "name": "env", "label": "Environment", "kind": "custom", "values": ["prod", "staging"],
  "multi": false, "includeAll": false, "sort": "none" }
{ "name": "dc", "label": "", "kind": "constant", "values": ["eu-west-1"] }
```

The fixture `api/fixtures/board-spec/v9-variables.json` holds these three. The rules (Go
`spec/variables.go`, mirrored by the client's `boards/variablesSpec.ts`), after the tags and before
the panels, pointer `/variables/<i>/<key>`:

| Condition                                                                                                                                                                                     | Pointer                      | `message_key`                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------- |
| more than 32 variables                                                                                                                                                                        | `/variables`                 | `board.variables.tooMany`                                              |
| a name that does not match, or starts with `__`                                                                                                                                               | `…/name`                     | `board.variable.name.invalid`                                          |
| a name equal to an earlier one                                                                                                                                                                | `…/name`                     | `board.variable.name.duplicate`                                        |
| a label over 100 code points                                                                                                                                                                  | `…/label`                    | `board.variable.label.tooLong`                                         |
| a kind not in the list (no other rule then runs)                                                                                                                                              | `…/kind`                     | `board.variable.kind.invalid`                                          |
| `query`: `query`, `multi`, `includeAll`, `sort` or `refresh` missing; `values` present                                                                                                        | `/variables/<i>`; `…/values` | `board.variable.<key>.required`; `board.variable.values.forbidden`     |
| `custom`: `values`, `multi`, `includeAll` or `sort` missing; `query` or `refresh` present                                                                                                     | `/variables/<i>`; `…/<key>`  | `board.variable.<key>.required`; `board.variable.<key>.forbidden`      |
| `constant`: `values` missing; any other optional key present                                                                                                                                  | `/variables/<i>`; `…/<key>`  | `board.variable.values.required`; `board.variable.<key>.forbidden`     |
| `allValue` without `includeAll: true`; or out of its bounds                                                                                                                                   | `…/allValue`                 | `board.variable.allValue.forbidden`; `board.variable.allValue.invalid` |
| `values` out of their bounds, with a duplicate, or (constant) not exactly one                                                                                                                 | `…/values`                   | `board.variable.values.invalid`                                        |
| `query.lang` not `promql` or `logql`, `query.text` over 4 096 bytes or not `label_values(…)`                                                                                                  | `…/query`                    | `board.variable.query.invalid`                                         |
| `query.text` references its own name or a later variable (an earlier one, or a name the board does not define, whose value comes from the URL, is allowed)                                    | `…/query`                    | `board.variable.query.order`                                           |
| `sort` or `refresh` not in its list                                                                                                                                                           | `…/sort`, `…/refresh`        | `board.variable.<key>.invalid`                                         |
| `default` out of its bounds, with a duplicate (decoded), more than one entry without `multi`, `$__all` without `includeAll` or not on its own, or (custom) an entry (decoded) not in `values` | `…/default`                  | `board.variable.default.invalid`                                       |
| a `multi` default whose decoded values, as a JSON array, are over 65 536 bytes                                                                                                                | `…/default`                  | `board.variable.default.tooLarge`                                      |

A member other than these, a missing `name`, `label` or `kind`, or a value of the wrong JSON type
is a shape error (`board.json.unknownKey`, `board.json.required`, `board.json.type`).

### Validation

The server decodes the spec strictly before anything is written (`internal/spec`). A refused spec
answers 400 with `error.code` `invalid`, message `invalid board`, and `error.fields`: one entry per
problem, `{"pointer": "<JSON pointer>", "message_key": "<key>"}`. Problems are listed in document
order, at most 50. A key in a pointer is escaped (`~` → `~0`, `/` → `~1`).

The first pass checks the shape, token by token:

| Problem                                                                                                                                                               | Pointer   | `message_key`             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------- |
| not JSON, empty, or data after the object                                                                                                                             | `""`      | `board.json.invalid`      |
| a key repeated in one object                                                                                                                                          | the key   | `board.json.duplicateKey` |
| a key that is not in the table above, including a wrongly cased one (`Title`), and an option key the panel's kind does not allow                                      | the key   | `board.json.unknownKey`   |
| a required key absent (reported after the object's last key)                                                                                                          | the key   | `board.json.required`     |
| a `null` value (except a geomap's `groupBy` and `view`, v7)                                                                                                           | the key   | `board.json.null`         |
| a value of the wrong type, including `1.5`, `1e2` or `2147483648` for a grid value, and a threshold `value` that is not a number or not a finite one (`"1"`, `1e400`) | the value | `board.json.type`         |

`vis.options` is checked after the rest of its `vis` object (its problems follow that object's
own), against the keys of the kind: an unknown key first, its value skipped, then types and
`null`. A `vis.options` that is `null` or not an object is reported in place. When `kind` is not a
string, its type error is the only problem; when it is a string but not a kind, the options are
not checked and the rules report the kind.

Only a spec with a clean shape goes on to the rules:

| Rule                                                                                                                                                                                                           | Pointer                                            | `message_key`                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| title empty after trimming                                                                                                                                                                                     | `/title`                                           | `board.title.required`                                                                                                                                                 |
| title over 200 characters                                                                                                                                                                                      | `/title`                                           | `board.title.tooLong`                                                                                                                                                  |
| a time not in the forms above                                                                                                                                                                                  | `/time/from`, `/time/to`                           | `board.time.invalid`                                                                                                                                                   |
| more than 16 tags                                                                                                                                                                                              | `/tags`                                            | `board.tags.invalid`                                                                                                                                                   |
| a tag not matching `^[a-z0-9][a-z0-9_.:/-]{0,63}$` (every tag is checked, even past 16)                                                                                                                        | `/tags/<i>`                                        | `board.tags.invalid`                                                                                                                                                   |
| else a tag equal to an earlier one                                                                                                                                                                             | `/tags/<i>` of the later one                       | `board.tags.duplicate`                                                                                                                                                 |
| more than 200 panels in total                                                                                                                                                                                  | `/panels`                                          | `board.panels.tooMany`                                                                                                                                                 |
| more than 50 sections                                                                                                                                                                                          | `/sections`                                        | `board.sections.tooMany`                                                                                                                                               |
| an id not matching `^[a-z0-9-]{1,40}$`                                                                                                                                                                         | `…/id`                                             | `board.id.invalid`                                                                                                                                                     |
| an id used earlier in the board                                                                                                                                                                                | `…/id` of the later one                            | `board.id.duplicate`                                                                                                                                                   |
| a panel or section title over 200 characters                                                                                                                                                                   | `…/title`                                          | `board.panel.title.tooLong`, `board.section.title.tooLong`                                                                                                             |
| a grid out of bounds                                                                                                                                                                                           | `…/grid`                                           | `board.grid.outOfBounds`                                                                                                                                               |
| a grid overlapping an earlier panel of the same grid                                                                                                                                                           | `…/grid` of the later one                          | `board.grid.overlap`                                                                                                                                                   |
| a `query` on a widget (its `lang` and `text` are not checked)                                                                                                                                                  | `…/query`                                          | `board.panel.query.forbidden`                                                                                                                                          |
| neither `query` nor `queries` on a data panel (a panel whose kind is not a kind at all reports only its kind)                                                                                                  | `…/query`                                          | `board.panel.query.required`                                                                                                                                           |
| `query.lang` not `promql` or `logql`                                                                                                                                                                           | `…/query/lang`                                     | `board.query.lang.invalid`                                                                                                                                             |
| `query.text` over 16 384 bytes                                                                                                                                                                                 | `…/query/text`                                     | `board.query.text.tooLong`                                                                                                                                             |
| `queries` against the [multiple query rules](#multiple-queries-v15) (v15)                                                                                                                                      | `…/queries`, `…/queries/<i>/…`                     | `board.panel.query.forbidden`, `board.panel.queries.conflict`, `board.queries.*`, `board.query.lang.invalid`, `board.query.text.tooLong`, `board.legendFormat.invalid` |
| `vis.kind` not one of the twelve kinds                                                                                                                                                                         | `…/vis/kind`                                       | `board.vis.kind.invalid`                                                                                                                                               |
| `thresholds` or `legend` on a widget                                                                                                                                                                           | `…/vis/thresholds`, `…/vis/legend`                 | `board.json.unknownKey`                                                                                                                                                |
| `thresholds.direction` not `above` or `below`                                                                                                                                                                  | `…/vis/thresholds/direction`                       | `board.thresholds.direction.invalid`                                                                                                                                   |
| no step, or more than 8                                                                                                                                                                                        | `…/vis/thresholds/steps`                           | `board.thresholds.steps.count`                                                                                                                                         |
| a step value not 0 and smaller than 1e-9 or larger than 1e15 in size (every step is checked)                                                                                                                   | `…/vis/thresholds/steps/<k>/value`                 | `board.thresholds.value.range`                                                                                                                                         |
| else a step value equal to an earlier step's                                                                                                                                                                   | `…/vis/thresholds/steps/<k>/value`                 | `board.thresholds.value.duplicate`                                                                                                                                     |
| a step state not `watch`, `degraded` or `failing`                                                                                                                                                              | `…/steps/<k>/state`                                | `board.thresholds.state.invalid`                                                                                                                                       |
| a step label over 200 characters                                                                                                                                                                               | `…/steps/<k>/label`                                | `board.thresholds.label.tooLong`                                                                                                                                       |
| `legend.mode` not `table`, `list` or `hidden`                                                                                                                                                                  | `…/vis/legend/mode`                                | `board.legend.mode.invalid`                                                                                                                                            |
| a list legend's `placement` or `value` against the [list legend rules](#list-legends-v11) (v11)                                                                                                                | `…/vis/legend/placement`, `…/vis/legend/value`     | `board.json.unknownKey`, `board.legend.placement.invalid`, `board.legend.value.invalid`                                                                                |
| a `unit` against the [unit rules](#panel-units-v8) (v8)                                                                                                                                                        | `…/vis/unit`, `…/vis/unit/id`, `…/vis/unit/suffix` | `board.json.unknownKey`, `board.unit.id.invalid`, `board.unit.suffix.invalid`                                                                                          |
| a `legendFormat` against the [legend name rules](#legend-names-v10) (v10)                                                                                                                                      | `…/vis/legendFormat`                               | `board.json.unknownKey`, `board.legendFormat.invalid`                                                                                                                  |
| an option value outside its values (an enum, a `categoryBy` that is neither `""` nor a label name, a `min` or `max` over 1e15 in size, `orientation` `auto` off stat, `textMode` `value` with `layout` `grid`) | `…/vis/options/<key>`                              | `board.options.<key>.invalid`                                                                                                                                          |
| both bounds set and `min` ≥ `max` (only when `min` itself is valid)                                                                                                                                            | `…/vis/options/max`                                | `board.options.max.invalid`                                                                                                                                            |
| `mode` not `markdown` or `code` (a board list: not one of its four modes)                                                                                                                                      | `…/vis/options/mode`                               | `board.options.mode.invalid`                                                                                                                                           |
| `content` over 65 536 bytes                                                                                                                                                                                    | `…/vis/options/content`                            | `board.options.content.tooLong`                                                                                                                                        |
| `language` not a listed language, or set while `mode` is not `code` (absent is `markdown`)                                                                                                                     | `…/vis/options/language`                           | `board.options.language.invalid`                                                                                                                                       |
| no zone, or more than 12                                                                                                                                                                                       | `…/vis/options/zones`                              | `board.options.zones.invalid`                                                                                                                                          |
| a `tz` of the wrong form (every zone is checked, even past 12)                                                                                                                                                 | `…/zones/<i>/tz`                                   | `board.options.zones.invalid`                                                                                                                                          |
| else a `tz` equal to an earlier zone's                                                                                                                                                                         | `…/zones/<i>/tz` of the later one                  | `board.options.zones.duplicate`                                                                                                                                        |
| a zone `label` over 64 characters                                                                                                                                                                              | `…/zones/<i>/label`                                | `board.options.zones.invalid`                                                                                                                                          |
| `hourCycle` not `auto`, `h12` or `h23`                                                                                                                                                                         | `…/vis/options/hourCycle`                          | `board.options.hourCycle.invalid`                                                                                                                                      |
| `countdown.to` not an RFC 3339 time with an offset naming a real time                                                                                                                                          | `…/countdown/to`                                   | `board.options.countdown.invalid`                                                                                                                                      |
| `countdown.label` empty or over 64 characters                                                                                                                                                                  | `…/countdown/label`                                | `board.options.countdown.invalid`                                                                                                                                      |
| `countdown.after` not `countUp` or `hide`                                                                                                                                                                      | `…/countdown/after`                                | `board.options.countdown.invalid`                                                                                                                                      |
| a board list's `query`, `tag` or `limit` against the [board list rules](#board-list-boardlist-v6)                                                                                                              | `…/vis/options/query`, `/tag`, `/limit`            | `board.options.query.invalid`, `.tag.invalid`, `.limit.invalid`                                                                                                        |
| a geomap's `location`, `size`, `colour`, `groupBy`, `symbol`, `labels` or `view` against the [geomap rules](#geomap-geomap-v7)                                                                                 | `…/vis/options/<key>`                              | `board.options.<key>.invalid`                                                                                                                                          |
| a string containing U+0000                                                                                                                                                                                     | that string                                        | `board.string.nul`                                                                                                                                                     |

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
names, a list not in letter order, a LogQL panel in a section) beside a one-query panel), the option table `option-keys.json`, the unit ids `unit-ids.json`, and `invalid.json` with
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

A save of a spec whose canonical form differs from the head writes version `n + 1` and moves the
head (T11-006). A save of an identical spec is a no-op: no version, no audit event, the same ETag,
and `changed: false` in the response. Versions are never updated or deleted.

Every stored spec is read through the upcaster (T11 §4.0, T11-016). Version 15 is the current
version; a version 1 to 14 spec is a subset of it and reads unchanged (the identity upcast:
versions 1 to 15 decode unchanged; a one-query panel keeps its `query`). Every write stores version 15. The spec itself needs no SQL migration
(`schema_version` is an existing column); migration 4 adds only the tags cache the list reads. A
spec stored by a newer server (a rolling upgrade) answers 503 `board saved by a newer server
version`, and is never overwritten by the older server.

| Server                                               | Reads a v1 to v14 row | Reads a v15 row                                 | Writes              |
| ---------------------------------------------------- | --------------------- | ----------------------------------------------- | ------------------- |
| this release                                         | unchanged             | parsed                                          | `schema_version` 15 |
| the previous release (v14), during a rolling upgrade | yes                   | 503 `unavailable` (too new); nothing is written | 14                  |

During a rolling upgrade (T11-015), the previous release still lists a board this release saved at
v15 (`GET /boards`), but its `GET` and `PUT` of that board answer 503 and write nothing. A spec
with a panel's `queries` sent to the previous release (`POST`, or `PUT` over a board it can read)
is 400, the first field `board.json.unknownKey` at `/panels/<i>/queries`: it knows no such key, so
nothing is written. The web client shows that refusal as "This server does not support multiple
queries yet". The v14 → v13 upgrade behaved the same way for a stat's `queryType`, with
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

| Key          | Type           | Values                                                                                       | Rule key                           |
| ------------ | -------------- | -------------------------------------------------------------------------------------------- | ---------------------------------- |
| `groupBy`    | string or null | `""` or null (no groups), or a label name `^[A-Za-z_][A-Za-z0-9_.]{0,99}$`                   | `board.options.groupBy.invalid`    |
| `binMode`    | string         | `auto` (default), `count`, `width`                                                           | `board.options.binMode.invalid`    |
| `binCount`   | number         | a whole number 1 to 200; only with `binMode: count` (default 20)                             | `board.options.binCount.invalid`   |
| `binWidth`   | number         | 0 < w ≤ 1e15; required with `binMode: width`; refused with another mode or with `scale: log` | `board.options.binWidth.invalid`   |
| `scale`      | string         | `linear` (default), `log`                                                                    | `board.options.scale.invalid`      |
| `groupMode`  | string         | `stack` (default), `overlay`                                                                 | `board.options.groupMode.invalid`  |
| `cumulative` | string         | `none` (default), `cdf`, `ecdf`                                                              | `board.options.cumulative.invalid` |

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

| `If-Match`                                                                                  | Response                                               |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| absent or empty                                                                             | 428 `invalid` `If-Match is required`                   |
| not one strong tag `"<n>"` with `n` ≥ 1 (for example `W/"1"`, `*`, `"1", "2"`, `1`, `"01"`) | 400 `invalid` `If-Match must be an ETag from this API` |
| not the board's current `etag`                                                              | 409 `conflict`                                         |
| the board's current `etag`                                                                  | the write proceeds                                     |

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

| Route                                           | Request                                                                                                                                                | Success                                                                                                                                                                     | Errors                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `GET /api/dash/v1/boards?q=…&tag=…`             | `q`, `tag` optional ([listing and search](#listing-and-search))                                                                                        | 200 `BoardList` `{"items":[BoardSummary…],"truncated":false,"applied":{},"tagsStale":0}`, most recently updated first, at most 1000 (`truncated` is true when more matched) | 400, 503                     |
| `POST /api/dash/v1/boards`                      | `{"spec":{…}}`                                                                                                                                         | 201 `Board`, headers `ETag` and `Location: /api/dash/v1/boards/<uid>`                                                                                                       | 400, 413, 503                |
| `GET /api/dash/v1/boards/{uid}`                 | —                                                                                                                                                      | 200 `Board`, header `ETag`                                                                                                                                                  | 404, 503                     |
| `PUT /api/dash/v1/boards/{uid}`                 | `If-Match`; `{"spec":{…},"message":"…"}` (`message` optional, at most 500 characters)                                                                  | 200 `{"board":Board,"changed":true}`, header `ETag`                                                                                                                         | 400, 404, 409, 413, 428, 503 |
| `DELETE /api/dash/v1/boards/{uid}`              | `If-Match`                                                                                                                                             | 204                                                                                                                                                                         | 400, 404, 409, 428, 503      |
| `GET /api/dash/v1/me/starred-boards`            | —                                                                                                                                                      | 200 `{"items":[{"uid","title"}…],"applied":{},"truncated":false}`, by title, at most 200 (`truncated` is true when more are starred)                                        | 503                          |
| `PUT /api/dash/v1/me/starred-boards/{uid}`      | —                                                                                                                                                      | 204; starring twice is a no-op                                                                                                                                              | 404, 503                     |
| `DELETE /api/dash/v1/me/starred-boards/{uid}`   | —                                                                                                                                                      | 204; also for a board that is not starred, unknown or deleted                                                                                                               | 503                          |
| `GET /api/dash/v1/me/recent-boards?limit=n`     | `limit` 1–50, default 5 (0 or less counts as 1, over 50 as 50)                                                                                         | 200 `{"items":[{"uid","title"}…],"applied":{},"truncated":false}`, most recent first (`truncated` is true when more than `limit` were viewed)                               | 503                          |
| `PUT /api/dash/v1/me/recent-boards/{uid}?at=ms` | `at` optional: the client's navigation time in ms since the Unix epoch, 0–253402300799999 (else 400 `invalid`, "invalid request"; not an integer: 400) | 204; records a view at `at` clamped to now − 1 day … now + 5 min (absent: now); the greater of the stored and the new time wins                                             | 400, 404, 503                |

`BoardSummary` is `{uid, title, version, updated_at, updated_by, tags}`, and `Board` adds `etag`,
`schema_version` and `spec` (a `Board` has no `tags` member of its own: they are in `spec`).
`updated_at` is the time of the head version and `updated_by` its author,
`{"kind":"local","name":"Local user"}`. `tags` is the head spec's tags (`[]` when it has none), or
`null` when the server does not know them yet ([listing and search](#listing-and-search)). A
board's uid is 14 characters of `[0-9a-z]` from a cryptographic random source. A new board goes
into the organisation's root folder.

### Listing and search

`GET /api/dash/v1/boards` takes two optional filters (T24-021); both must match when both are
given:

| Parameter | Valid                                                                                                    | Matches                                                                                                                                                                                                                                                             |
| --------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `q`       | 1 to 100 characters of UTF-8, no control character (U+0000–001F, U+007F–009F); kept as sent, not trimmed | a board whose title contains `q`, or one of whose known tags equals `q`. Case is folded for ASCII letters only (`checkout` finds `CHECKOUT`, `zürich` does not find `ZÜRICH`); `%` and `_` are literal characters; tags match whole (`fin` does not find `finance`) |
| `tag`     | a tag, `^[a-z0-9][a-z0-9_.:/-]{0,63}$`                                                                   | a board one of whose known tags equals `tag` exactly                                                                                                                                                                                                                |

A refused value answers 400 `invalid` `invalid request` before the store is touched, with
`fields` `[{"pointer":"/q","message_key":"boards.q.invalid"}]` or
`[{"pointer":"/tag","message_key":"boards.tag.invalid"}]`; when both are refused, only `/q` is
reported. A repeated `q` or `tag` answers 400 with `field.type` at its pointer. `q=` (empty) is
refused; leave the parameter out to list every board.

The answer:

| Member      | Meaning                                                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `items`     | at most 1000 matching boards, most recently updated first (then by uid)                                                                                |
| `truncated` | more than 1000 boards matched                                                                                                                          |
| `applied`   | the filters the server applied, echoed: `{}`, `{"q":"…"}`, `{"tag":"…"}` or both. A server without this member predates search and ignored the filters |
| `tagsStale` | how many live boards of the organisation have tags the server does not know yet                                                                        |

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

### Delete

A delete is a soft delete: the board gets `deleted_at` and a new ETag, and its versions and audit
events stay. A deleted board answers 404 and leaves the list, the starred list and the recent list.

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

| `action`       | When                          | `diff`                                                        |
| -------------- | ----------------------------- | ------------------------------------------------------------- |
| `board.create` | `POST`                        | `[{"op":"add","path":"","value":<spec>}]`                     |
| `board.update` | a `PUT` that changed the spec | the RFC 6902 JSON Patch from the previous spec to the new one |
| `board.delete` | `DELETE`                      | none (`NULL`)                                                 |

`resource_kind` is `board`, `resource_id` the uid, `actor_kind` `local`, `actor_id` the local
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

| Status | `error.code`  | Message                                                | When                                                                                                                                                                             |
| ------ | ------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid`     | `invalid board` (with `fields`)                        | the spec is refused ([validation](#validation))                                                                                                                                  |
| 400    | `invalid`     | `invalid request` (with `fields`)                      | the envelope is refused ([request bodies](#request-bodies)), or a list's `q` (`boards.q.invalid`) or `tag` (`boards.tag.invalid`) is ([listing and search](#listing-and-search)) |
| 400    | `invalid`     | `bad request`                                          | the body cannot be read, or a parameter does not parse                                                                                                                           |
| 400    | `invalid`     | `message must be valid text of at most 500 characters` | `message` too long or containing U+0000                                                                                                                                          |
| 400    | `invalid`     | `If-Match must be an ETag from this API`               | see [concurrency](#concurrency-etag-and-if-match)                                                                                                                                |
| 404    | `not_found`   | `board not found`                                      | see [routes](#routes)                                                                                                                                                            |
| 409    | `conflict`    | `board changed since it was read`                      | stale `If-Match` (body `BoardConflict`)                                                                                                                                          |
| 413    | `invalid`     | `request body too large`                               | a body over 2 MiB                                                                                                                                                                |
| 428    | `invalid`     | `If-Match is required`                                 | `PUT` or `DELETE` without `If-Match`                                                                                                                                             |
| 503    | `unavailable` | `board saved by a newer server version`                | the head was written by a newer schema version; logged at `warn`                                                                                                                 |
| 503    | `unavailable` | `configuration store unavailable`                      | no store, or Postgres failed (logged at `error` as `msg=boards` with `op` and `error`), including a save whose month has no audit partition                                      |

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
`itest:board-tags-old-binary`, for board spec v9 (board variables, IA-006, SRF-017; plan #289)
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
multi-query version, §6.6; SRF-030, gate `unit:board-spec-queries`) in
[T22](../../designs/technical/T22-value-categorical-and-table-panels.md); the expressions over a
panel's queries (§4.14 v1, `itest:planner-expressions`) in
[T07](../../designs/technical/T07-scene-query-planner.md);
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md),
[ADR-0015](../../designs/adr/0015-go-bff.md).
