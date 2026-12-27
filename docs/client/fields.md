# Field configuration (F-1)

A line, stat or table panel can set properties per *field*: a field is one series of a line, one tile
of a stat or one column of a table ([its columns](tables.md#the-columns-own-names-and-formats-v36)). The panel stores defaults for every field and an ordered list of overrides; each
override selects fields with a matcher and sets their unit, decimals, min and max, no-value text,
display name and (on a line) axis placement. This is the first part (F-1, issue #421) of
[T28](../../designs/technical/T28-field-configuration-and-import.md); colours, mappings, the value
matcher, hiding, links and import are later parts.

| | |
|---|---|
| Board spec | v31, the field-config version ([boards API](../server/boards-api.md#field-configuration-v31)); a table's from v36 ([boards API](../server/boards-api.md#a-tables-columns-v36)) |
| Kinds | `line`, `stat`, `table`, with what each takes: `FIELD_KIND_PROPS` (`boards/fields.ts`) and Go `fieldKindProps`, one table on each side; a new kind is a row in both. Any other kind refuses `vis.fields` |
| Resolver | `client/src/vis/fields.ts` (`resolveFields`, main thread) |
| Format | `client/src/vis/fieldFormat.ts` (`formatField`, `formatOf`; also exported by `fields.ts`) |
| Rules | `client/src/boards/fields.ts` (`checkFields`), `server/internal/spec/fields.go` (`fieldConfig`) |
| Line plan | `client/src/boards/panelFields.ts` (`withFields`, `renamedInput`) |
| Stat plan | `client/src/vis/stat.ts` (`statPlan` with `fields`) |
| Regex matcher | `client/src/vis/regexVm.ts` (Pike VM), Go `regexp`, Rust `regex` |
| Engine mirror | `engine/crates/dash-fieldcfg` (`resolve_fields`, `format_field`) |
| Seam | [ADR-0071](../../designs/adr/0071-field-formats-on-the-chart-seam.md): `fieldFormat`, `AxisSpec.unit`, `tileRange` |

## The stored shape

```json
{
  "kind": "line",
  "unit": { "id": "bytes" },
  "legendFormat": "{{iface}}",
  "fields": {
    "defaults": { "decimals": 1, "noValue": "n/a" },
    "overrides": [
      { "match": { "by": "regex", "pattern": "^rx.*" },
        "set": { "unit": { "id": "bits" }, "displayName": "{{iface}} in" } },
      { "match": { "by": "name", "name": "tx0" },
        "set": { "axisPlacement": "right", "min": 0, "max": 1000000000 } }
    ]
  }
}
```

- `defaults`: `decimals`, `min`, `max` (a line's only; a stat's home is `options.min`/`max`) and
  `noValue`.
- `overrides`: up to 32, each `{ match, set }`. `match.by` is `name`, `regex`, `type` or `query`,
  with exactly its member (`name`, `pattern`, `type`, `ref`). `set` holds 1 to 24 of `unit` (a
  `PanelUnit`, the `vis.unit` rules), `decimals`, `min`, `max`, `noValue`, `displayName` and, on a
  line, `axisPlacement` (`left`, `right` or `hidden`) and `style` (v34: the option keys of a line's
  style, [below](#a-style-per-series)).
- No effect, so the panel draws exactly as before (the same spec and data objects), when
  `vis.fields` is absent, or holds no overrides (absent or `[]`) and no default (`defaults` absent
  or `{}`): `{}`, `{"overrides": []}`, `{"defaults": {}}`. A default alone still applies to every
  field (for example `{"defaults": {"decimals": 2}}` formats every series with two decimals).

The panel editor's [Overrides section](#the-panel-editors-overrides-section) edits it, or the
board's JSON through the [boards API](../server/boards-api.md) (`POST` or `PUT`). A kind change keeps it between line, stat and table,
without what the new kind refuses (`axisPlacement` and `style` but on a line, a table's date units on any
other kind) and any override left empty, and drops it for any other kind (`keepFields`). What it leaves out is held in the editor's state
([below](#held-over-a-change-of-kind)).

## Matchers

Names are compared *normalised*: line feed, carriage return, U+2028 and U+2029 read as a space.

| `by` | Selects a field when |
|---|---|
| `name` | its shown name (the legend name, T22-018; a stat tile's name, T22-004; a table column's built-in header, and its id) or its label text (`seriesName(labels)`, `scalar` for a scalar) equals `name` |
| `regex` | `pattern` fully matches its shown name (as `^(?:pattern)$`) |
| `type` | its type equals `type` (`number`, `string`, `time`, `boolean`; series and tiles are `number`) |
| `query` | the ref that produced it (`A` to `D`) equals `ref`; a one-query panel's fields are `A`, a multi-query panel's each its own part's |

A display name set by an override is never matched, so overrides cannot chain.

### The portable regex subset

A pattern is valid when it gives the same answer in Go, the browser and Rust, and every match runs
in linear time. The validator refuses (`board.fields.regex.invalid`):

| Rule | Refused |
|---|---|
| R1 | an empty pattern, or one over 200 code points |
| R2 | `(?` not followed by `:` (flags, lookahead, lookbehind) |
| R3 | a backslash before anything but `d D w W t f v ^ $ \ . * + ? ( ) [ ] { } \| /` (in a class: no `D W`, and `-` too); so no `\b`, `\n`, `\s`, `\p{…}`, backreferences, `\x`, `\u` |
| R4 | a raw line terminator; a class starting `[]` or `[^]`; in a class an unescaped `[`, `&&`, `--` or `~~` |
| R5 | an unescaped `{` that does not start `{n}`, `{n,}` or `{n,m}` with n ≤ m ≤ 16 (no leading zero); an unescaped `}` or `]` outside a class |
| R6 | a quantifier on a group that already holds one (`(a+)+`, `(a{2})*`) |
| R7 | the pattern does not compile (Go `regexp.Compile("^(?:p)$")`; the browser's compiler refuses the same patterns) |

`\d` and `\w` are ASCII (`[0-9]`, `[0-9A-Za-z_]`). A shown name over 256 code points never
matches. A stored pattern the rules refuse or that does not compile (an older or hand-edited spec)
matches nothing in every engine: the browser compiles only the subset, and the engine's
`dash-fieldcfg` checks R1 to R6 (and the nested repeats R7 refuses) before its `regex` compile.

The browser never builds a `RegExp` from a pattern. `regexVm.ts` compiles the subset into a
Thompson program (`{n,m}` unrolled, at most about 9 600 instructions for the longest valid pattern)
and runs it as a Pike VM over code points: each instruction at most once per position, so a match
costs at most program size × name length steps. Programs are compiled once per field
configuration object.

## Precedence

Lowest first, each property replaced whole (T28-001):

| Property | Built-in, panel | `defaults` | Override |
|---|---|---|---|
| unit | `vis.unit` (`panelUnits`), rated per the field's own ref when the planner rated it (T22-017) | — | `set.unit`, rated the same way |
| decimals, noValue | none | yes | yes |
| min, max | none; a stat's `options.min`/`max` | a line's only | yes |
| displayName | the shown name | — | `set.displayName`, its `{{label}}`s rendered on the field's labels |
| axisPlacement | `left` | — | a line's only |
| style | the panel's `vis.options` | — | a line's only |

Every matching override applies in list order, so a later one wins per property. `style` merges key by
key (`overStyle`): a later card's `lineWidth` leaves an earlier one's `drawStyle`. The one pair that
goes together is `nulls` and `connectBelowMs`: a style that sets `nulls` brings its own span or none, so
**Connect** can undo an earlier **Connect below**.

## A style per series

`ResolvedField.style` holds a series' merged option keys, or null. `resolveOwn` (`vis/style.ts`), called by
`boards/panelFields.ts`, turns it into
the seam's `seriesStyle[key].own`, a complete `LineStyle` ([ADR-0090](../../designs/adr/0090-a-line-style-per-series.md)):
its keys over what the series is drawn with when nothing styles it. That is `vis.options`, or on the
right axis beside left series `plainOptions(vis.options)`: a plain line of the panel's width, stack,
transform and missing data. `own` is there whenever an override sets a `style`, even one that changes
nothing. The renderers never see option keys or overrides; how they draw it is in
[Charts](charts.md#a-style-per-series).

## Formats on every surface

A field's value text is `formatField(v, format, missing)`: a missing value (no sample, `NaN`) is
the field's `noValue`, else the surface's own text; with `decimals`, exactly that many fraction
digits after the unit's scaling (`1234` with 2 decimals in `none` is `1.23k`, in SI bytes
`1.23 kB`; a zero time `0.00 s`); without, the unit's three significant digits.

The spec carries the formats that differ from the panel's as `fieldFormat` by key (ADR-0071), and
every surface reads it: the tooltip rows (missing: the field's text, else "no value"; the stacked
total stays in the panel unit) and the crosshair's text, the legend table and compact and list
legends (missing: else `—`), the stat tiles drawn on canvas, their buttons and readout, the
Inspector's point value and a tile's unit. Isolating a series keeps the formats. The CSV keeps raw
values; its names are the display names.

Display names rename the series of a line before its frame is planned, so the legend, tooltip,
table view, CSV, Inspector and the 3D lane labels all read them; a store-backed line renames both
its held span and its visible slice. A stat renames its tiles before the cap, the table rows and
the summary.

## Axes of a line

| What | Rule |
|---|---|
| Side | `axisPlacement` set by an override wins. Otherwise, when no field is placed right (a stored right axis changes nothing here), the visible left fields' unit *dimensions* in field order decide: the first stays left, the unplaced fields of the second go right (a plain right axis is added), a third or later stays left |
| Apart from the panel's stack | with no field on the right after that, the fields whose own style takes them out of the panel's percent stack, or into one, go right (`sidesOf`). The others keep their axis and look, whichever comes first. With the right axis taken they stay, and the note shows. Two units never share a percent stack through a style |
| Dimension | bytes and bits (any prefix) each split by per second; time by base; `percent`; `percentunit`; `none` and `plain` together; a suffix by its text |
| Unit | each axis's ticks are in the unit of its first visible field when it differs from the panel's (`AxisSpec.unit`); once a series has a style, percent for a percent stack, by the first field that stacks as the panel does; both renderers draw it |
| Limits | the least `min` and the greatest `max` of every field on the axis's scale, where `vis.axes` stores none; none when min ≥ max. A `hidden` field is drawn on the left scale and counts there. A field apart from the panel's stack counts with its own limits alone, not those of `defaults`, unless its unit is percent (`limitsOf`) |
| Band | with no visible field on the left, the left axis is `hidden` (no band, no reserved width), whatever its stored placement |
| Note | when a side's visible fields mix dimensions, or shares and values, the header shows "Some series use other units than their axis" |

## Stat

A stat's fields are its tiles (`tileFieldInfos`). The tile range is the panel's `options.min`/`max`
unless an override sets `min` or `max`: then that tile's sparkline axis is `resolveBounds` of its
own samples (`tileRange`), and the coverage meter counts each tile's values outside its own range.

## Limits and errors

| Rule | Key |
|---|---|
| `fields` on a kind other than `line`, `stat` or `table` | `board.json.unknownKey` at `…/vis/fields` |
| more than 32 overrides | `board.fields.overrides.count` |
| a `set` with no member | `board.fields.set.count` |
| `by` unlisted or its member absent; `name` empty or over 256; `type` or `ref` unlisted | `board.fields.match.invalid` |
| a matcher member other than its `by`'s; a later part's key (`colour`, `mappings`, …) | `board.json.unknownKey` |
| a refused pattern | `board.fields.regex.invalid` |
| `decimals` not a whole number 0 to 10 | `board.fields.decimals.invalid` |
| `min` or `max` beyond ±1e15; `min ≥ max` in one object (at `max`) | `board.fields.min.invalid`, `board.fields.max.invalid` |
| `noValue` over 64; `displayName` empty or over 256 | `board.fields.noValue.invalid`, `board.fields.displayName.invalid` |
| `axisPlacement` unlisted | `board.fields.axisPlacement.invalid` |
| a property the kind does not take (`FIELD_KIND_PROPS`): `axisPlacement`, `defaults.min` or `defaults.max` on a stat; those, `min` and `max` on a table | `board.json.unknownKey` |
| `set.unit` | the `vis.unit` keys (`board.unit.id.invalid`, `board.unit.suffix.invalid`); a date unit (`DATE_UNIT_IDS`) is an unknown id but on a table |
| `style` on a stat or in `defaults`; `tooltip`, `colourBy` or an unknown key in it | `board.json.unknownKey` |
| a `style` without a key | `board.fields.style.invalid` |
| a `style` key its option rule refuses, or without the key it needs in the same `style` | `board.options.<key>.invalid` |

A server before v31 refuses `vis.fields` with `board.json.unknownKey` at `…/vis/fields`; the client
shows "This server does not support field overrides yet" (`fieldsUnsupported`); so does one before v36 for a
table's. One before v34 refuses
`style` the same way ("This server does not support a style per series yet", `fieldStyleUnsupported`).

## The panel editor's Overrides section

`pages/board/FieldsSection.tsx` (#565; T28 §4.2) on `line`, `stat` and `table`, over the pure model of
`boards/fieldsEditor.ts`. The controls of the properties are in `FieldControls.tsx`: a column's own popover
has them too ([Tables](tables.md#setting-them-in-the-editor)).

- **Cards.** A `FieldCard` holds the matcher as typed (`match`), the last valid one (`valid`, what
  is stored), the properties (`set`) and those shown without a value (`rows`). `overridesOf` gives
  the stored list: a card with no valid matcher or no value is a **draft** (`isDraft`) and is left
  out. `useFieldCards` keeps the cards in the panel editor, so a collapsed section or a kind change
  loses no draft, and `reconcile` takes in a stored list changed elsewhere (undo, discard).
- **Closing with a draft** asks once: `PanelEditor` keeps the window open, sets `asked`, and the
  section focuses what the first draft lacks. The next close drops it.
- **Another version's keys** stay: `fitCard` drops only properties it knows the kind refuses, a card
  keeps the unknown members of its override (`other`), and `propError` judges known keys only. An
  unknown kind of matcher is shown as such and stored again as it was. Such a card (and All series, for a default)
  says that a newer version set it and to reload the page, in red once a save is refused for it.
- **Checks.** `matchError` and `propError` run the board validator on the edit alone
  (`visErrors`), so an invalid value is shown and never stored. `usePropEdits` keeps a refused
  value and applies it with the edit that makes it valid (a limit once the other allows it). An
  emptied matcher goes back to the one from before the edit.
- **Counts and colours.** `fieldInfosOf` gives the preview's fields with their names before any
  display name; `matchedFields` gives those each card selects. The rail, the dots and the wash use
  the series' colours, and stay neutral where a scale or thresholds colour the chart.
- **Focus.** Add and Duplicate go to the matcher's value, Move to the same card's menu, Remove to
  Undo, Undo to the restored card's menu, a new property to its control, a removed one to Add
  property.
- **Style** (`OwnStyle.tsx`) shows the panel's Style groups (`StyleGroups.tsx`, shared with
  `StyleSection.tsx`) over the card's own keys, one group at a time behind a strip of their names.
  `inheritedStyles` gives what each matched series has without the card, and `sharedValue` the value
  they share, else "Mixed". An inherited choice is outlined (`SegmentedControl` `isCurrent`), an
  inherited number is the placeholder. `withOwn` stores a choice as made, also when it equals the
  inherited one, and keeps keys that need each other in the same `style`.
- A stored `boolean` type matcher is shown and kept; the list offers it only then, as no query
  answers booleans yet.

### Held over a change of kind

`changeKind` (`boards/heldFields.ts`) splits `fields` (`splitFields`) into what the new kind takes and
the rest. The rest is `held` in the board page's editor state, by panel, set in the same action as the
panel's change and undone with it; `joinFields` (in `changeKind`) puts it back when the kind returns, and the editor says
how many are held (`data-held-fields`). It is never in the spec: loading, saving, and removing the
panel or its section drop it. A duplicated panel copies it.

A held part goes by place, not by matcher: `at` counts the overrides that stayed, and `kept` says whether
the rest of its override is the one there. So two cards of one matcher keep their order and which one
wins. `moveHeld` takes the parts along when the cards move, go or come; a card that is empty while a value
is typed keeps its part by its id. Remove takes the card's own part, Undo brings both back.

## Parity and tests

`api/fixtures/field-config/` is the shared corpus: `resolve.json` (resolver cases), `format.json`
(about 12 000 formatted values, written by `npm run field-config-fixtures -- --write` from
`formatField`) and `regex.json` (refused and valid patterns with matched and missed names). The
client (`fields.parity.test.ts`, `fields.test.ts`), the server (`TestRegexCorpus`) and the engine
(`dash-fieldcfg/tests/parity.rs`) read it.

| Gate | Where |
|---|---|
| `unit:field-config` | `vis/fields.test.ts`, `vis/regexVm.test.ts` (its time budgets: `vis/regexVm.perf.test.ts`), `boards/panelRun.fields.test.ts`, `boards/mergeRuns.test.ts`, `vis/stat.test.ts`, the surface tests |
| `unit:field-format-parity` | `vis/fields.parity.test.ts`, `scripts/field-config-fixtures.test.ts`, `dash-fieldcfg` |
| `unit:board-spec-fields` | `boards/spec.test.ts`, `server/internal/spec/fields_test.go`, the `fields-*` rows of `invalid.json` |
| `unit:number-format` | the zero time with decimals in `i18n/format.test.ts` and `dash-units` |
| `bench:field-resolve` | `vis/fields.bench.test.ts` (1 000 fields × 32 overrides, median ≤ 2 ms main-thread CPU time per call; the Vitest `perf` project). The steady state is measured (`src/test/steady.ts`): up to 10 rounds of 9 samples, each the mean of a batch of 10 calls, and the best round's median counts; a slower resolver is slower in every round, so it still fails. Once more with a `style` in a third of the overrides |
| `e2e:panel-field-overrides` | `e2e/board-field-overrides.spec.ts` (Chromium); its style case also in the engine suite, on each engine tier |
| `e2e:panel-fields-editor`, `golden:panel-fields-editor` | `e2e/panel-fields-editor.spec.ts`, `e2e/golden-panel-fields-editor.spec.ts` (Chromium); the unit tests `boards/fieldsEditor.test.ts`, `boards/heldFields.test.ts`, `pages/board/FieldsSection.test.tsx`, `pages/board/FieldsSection.style.test.tsx`, `pages/board/PanelEditorFields.test.tsx` |

## Design references

[T28](../../designs/technical/T28-field-configuration-and-import.md) T28-001, T28-002, T28-003,
T28-006, T28-008 and §6;
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) T27-006;
[T22](../../designs/technical/T22-value-categorical-and-table-panels.md) T22-016, T22-017, T22-018;
[ADR-0071](../../designs/adr/0071-field-formats-on-the-chart-seam.md);
[ADR-0043](../../designs/adr/0043-line-spec-style.md), [ADR-0051](../../designs/adr/0051-chart-seam-stat-tiles.md).
Requirements VIZ-140, VIZ-144, VIZ-057, VL-012.
