# Field configuration (F-1)

A panel can set properties per *field*: a field is one series of a line, one tile
of a stat, gauge or bullet, one bar of a bar gauge or bar chart, one slice of a pie, or one column of a table
([its columns](tables.md#the-columns-own-names-and-formats-v36)). The panel stores defaults for every field and an ordered list of overrides; each
override selects fields with a matcher and sets their unit, decimals, min and max, no-value text,
display name and (on a line) axis placement. This is the first part (F-1, issue #421) of
[T28](../../designs/technical/T28-field-configuration-and-import.md); a [colour of its own](#a-colour-of-its-own-v42) came with v42, [value mappings](#value-mappings-v43) with v43, [thresholds of its own](#thresholds-of-a-fields-own-and-in-percent-v44) with v44, [a bar gauge by value](#a-bar-gauge-by-value-v45) with v45; the value
matcher, hiding and links are later parts.

| | |
|---|---|
| Board spec | v31, the field-config version ([boards API](../server/boards-api.md#field-configuration-v31)); a table's from v36 ([boards API](../server/boards-api.md#a-tables-columns-v36)); a gauge's, bullet's, bar gauge's, bar chart's and pie's from v39 ([boards API](../server/boards-api.md#tiles-bars-and-slices-v39)); a colour of its own from v42 ([boards API](../server/boards-api.md#a-colour-of-its-own-v42)) |
| Kinds | `line`, `stat`, `table`, `gauge`, `bullet`, `bargauge`, `barchart`, `pie`, with what each takes: `FIELD_KIND_PROPS` (`boards/fields.ts`) and Go `fieldKindProps`, one table on each side ([below](#what-each-kind-takes)); a new kind is a row in both. Any other kind refuses `vis.fields` |
| Resolver | `client/src/vis/fields.ts` (`resolveFields`, main thread) |
| Format | `client/src/vis/fieldFormat.ts` (`formatField`, `formatOf`; also exported by `fields.ts`) |
| Rules | `client/src/boards/fields.ts` (`checkFields`), `server/internal/spec/fields.go` (`fieldConfig`) |
| Line plan | `client/src/boards/panelFields.ts` (`withFields`, `renamedInput`) |
| Stat plan | `client/src/vis/stat.ts` (`statPlan` with `fields`) |
| Tiles, bars and slices | `client/src/vis/tileFields.ts` (`markFields`, `ownScales`), used by `gauge.ts`, `bargauge.ts`, `barchart.ts` and `pie.ts` |
| Value mappings | `client/src/vis/mappings.ts` (`mappingOf`), `mappedLooks.ts` (`lookOf`, `hasStates`, `plainFormat`, `formatBoth`), `tileFields.ts` (`mappedMarks`), `table/textMappings.ts` |
| Thresholds | `client/src/vis/thresholds.ts` (`stepsInForce`, `percentOf`), `tileFields.ts` (`judgedMarks`), `boards/fieldJudges.ts` (the editor) |
| Regex matcher | `client/src/vis/portableRegex.ts` (the rules), `client/src/vis/regexVm.ts` (the subset for the matcher of `client/src/security/matcher.ts`), Go `regexp`, Rust `regex` |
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

- `defaults`: `decimals`, `min`, `max` (a line's only; the home of a stat, gauge, bullet and bar gauge is `options.min`/`max`) and
  `noValue`.
- Both take [`mappings`](#value-mappings-v43), on every kind.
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
board's JSON through the [boards API](../server/boards-api.md) (`POST` or `PUT`). A kind change keeps it between the kinds with fields,
without what the new kind refuses (`axisPlacement` and `style` but on a line, a table's date units on any
other kind, a unit and limits on a bar chart or pie) and any override left empty, and drops it for any other kind (`keepFields`). What it leaves out is held in the editor's state
([below](#held-over-a-change-of-kind)).

## What each kind takes

| Kind | A field is | `defaults` | `set` |
|---|---|---|---|
| `line` | a series | `decimals`, `noValue`, `min`, `max` | `unit`, `decimals`, `noValue`, `displayName`, `min`, `max`, `axisPlacement`, `style` |
| `stat`, `gauge`, `bullet`, `bargauge` | a tile or bar | `decimals`, `noValue` | `unit`, `decimals`, `noValue`, `displayName`, `min`, `max`, `thresholds` |
| `barchart`, `pie` | a bar or slice | `decimals`, `noValue` | `decimals`, `noValue`, `displayName` |
| `table` | a column | `decimals`, `noValue` | `unit` (dates too), `decimals`, `noValue`, `displayName`, `thresholds` |

All of them take `mappings` in both, and [colours](#a-colour-of-its-own-v42) as that section says.

These take none. They refuse `vis.fields` (`board.json.unknownKey`) and never ignore it, the editor has no Overrides section for
them, and a change to one of them holds the settings ([below](#held-over-a-change-of-kind)):

| Kind | Why |
|---|---|
| `stateTimeline` | a category is a raw value over all rows, with one colour and one legend text: a unit per row would give it two texts, and decimals would give two categories the same one |
| `histogram` | the series share one axis of bins, and the counts are whole numbers: a series has no value to format |
| `auto` | it can draw a stat or a heatmap, which would ignore a line's settings; choose the kind first |
| `bars` | the bars share one stacked axis and unit; a `line` with `drawStyle: bars` takes all of a line's |
| `heatmap` | a cell counts all series, so it is of no one field |
| `geomap` | the marks have one unit and the legend's names; no use for more is known |
| `logs`, `text`, `clock`, `boardList` | they draw no values |

## Matchers

Names are compared *normalised*: line feed, carriage return, U+2028 and U+2029 read as a space.

| `by` | Selects a field when |
|---|---|
| `name` | its shown name (the legend name, T22-018; a tile's, bar's or slice's name, T22-004; a table column's built-in header, and its id) or its label text (`seriesName(labels)`, `scalar` for a scalar) equals `name` |
| `regex` | `pattern` fully matches its shown name (as `^(?:pattern)$`) |
| `type` | its type equals `type` (`number`, `string`, `time`, `boolean`; series and tiles are `number`) |
| `query` | the ref that produced it (`A` to `D`) equals `ref`; a one-query panel's fields are `A`, a multi-query panel's each its own part's |

A display name set by an override is never matched, so overrides cannot chain. One whose `{{label}}`s leave nothing
to read is not used: the field keeps its shown name.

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

The browser never builds a `RegExp` from a pattern. `regexVm.ts` has it read by [the
matcher of all patterns that people write](log-page.md) (`security/matcher.ts`), which refuses what isn't in
the subset (`isPortable`), here with up to 10 000 states (`{n,m}` written out, at most about 9 600 for the
longest valid pattern). It goes through the code points of a name once, each state at most once per
position, so a match costs at most states × name length steps. Programs are compiled once per field
configuration object.

## Precedence

Lowest first, each property replaced whole (T28-001):

| Property | Built-in, panel | `defaults` | Override |
|---|---|---|---|
| unit | `vis.unit` (`panelUnits`), rated per the field's own ref when the planner rated it (T22-017) | — | `set.unit`, rated the same way |
| decimals, noValue | none | yes | yes |
| min, max | none; a stat's `options.min`/`max` | a line's only | yes, but on a bar chart, a pie and a table |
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

## A colour of its own (v42)

`colour: { mode: 'fixed', token }` (#888, T28-004) is one of the eight series colours, in an override of a line, stat, bar gauge, bar chart or pie and
in a stat's and a bar gauge's defaults. `COLOUR_TOKENS` are all of them, `tokensOf(kind)` those that a kind takes: a stat's tile only the five of
`CALM_SERIES`. `resolveFields` gives `ResolvedField.colour`, 0 to 7; the last override that sets one wins.

| Where | How it gets there |
|---|---|
| A line | `applyLine` writes `seriesStyle[key].colour` on the seam, never into the data, so a change uploads no samples; a configuration of colours alone writes nothing else, no unit, format or side ([ADR-0094](../../designs/adr/0094-a-series-own-colour-is-on-the-seam.md)). It makes no style group, no second axis and no shape of a swatch |
| Everything that draws or names a line's series | `seriesColourOf(spec, series)` (`engine/canvas2d/seriesColour.ts`): the colour on the spec (chosen, or settled where another series has its usual one, [Charts](charts.md#colours-vl-002-vl-006-t01-010-t02-004-t02-005)), else the level's or the key's. Canvas 2D's strokes, fills, points, bars, axis texts and hover rows; `legendRows(result, format, spec)` for the table, list and chips |
| The GPU engine | `LineSpec.colours` (`SeriesColours`), read once from `seriesStyle`; every mark, right-axis text and hover row, in 2D, in the lanes and for a comparison's layers, asks `colours.of(series)` |
| Tiles, bars, slices | `shownAs` (`vis/tileFields.ts`) sets `Mark.colourIndex`. The chosen colours are given first, and the other marks settle among those left (`withDistinct`, `vis/distinctColours.ts`) |
| The Inspector | `InspectOrigin.colours` (`drawnColours`), by key, for the accent of a point or a value; a mark carries its own |
| The picker | `resolveFields`: only what the fields choose. A settled colour is Automatic there, and is never stored |

**A state always wins**, `ok` included. With thresholds every value has a state, so a tile or bar never shows its own colour. `colourNote(vis)` is the sentence
that the editor and the legend's picker show then; there is one for a line coloured by value, and one for a stat with colour None, where only the trend has
the colour. A gauge, a bullet and a table have no colour of their own.

### A bar gauge by value (v45)

`colour: { mode: 'value' }` (#422, T28-004) on a bar gauge, in its defaults or an override: each bar has the colour of its value on its scale, from the one ramp (`valueRampLut`, T30-002). `colourModes(kind)` says
which kinds have it. `resolveFields` gives `ResolvedField.byValue` in place of `colour`, `shownAs` sets `Mark.byValue`, and `drawBargauge` draws it:

| Mode | A bar by value |
|---|---|
| `basic` | one colour, that of its value between the ends of its scale; a scale of its own counts |
| `gradient` | the ramp along the whole track, as the thresholds' colours go: a colour is the same value on every row, and the bar ends in the colour of its value |
| `lcd` | each lit segment the colour of its place |

`rampedBar(mark)` (`engine/canvas2d/seriesColour.ts`) is the one test for it: a state in force and a value mapping's colour win, and `colourNote` says so in the editor. A bar that its thresholds can't judge is muted as any other. In forced colours a bar
has its own. As the colour doesn't say which bar it is, the tooltip has no swatch, the Inspector no accent and the editor's card no dot, and the other bars settle their colours
as if it weren't there (`Coloured.byValue`).

**From the legend.** In Edit mode, and in the editor's preview, `LegendSwatch` lies over each swatch of a time chart's or a pie's legend (not over `other (n)`, whose parts have none of their own): 24 px to press, a sibling of the
row's button, placed by `--swatch-x`, so nothing moves between the modes. What it opens (`SeriesColourPicker`) is a chunk of its own, asked for as an edit starts. It is out of the tab order: the left arrow goes to it from its row, the right
arrow back (`rowColourKeys`). A save leaves it and its picker where they are. Its popover changes the draft at once; Undo puts back the fields that the panel had when it opened. `seriesTarget` picks the
name that the override is stored under: the shown name; where another series has that, the label text; else it says why there is none (too long for a
matcher, or another query's series with the same labels). `formatCards` stores it, as it does a table column's settings, after any
override that would win over it. The colours' names are in `i18n/colourNames.ts`.

## Value mappings (v43)

`mappings` in the defaults or an override says what a value shows (#423, T28-005; the stored form is in the [boards
API](../server/boards-api.md#value-mappings-v43)). `resolveFields` gives a field the last matching override's list, else the defaults'.
There are two halves, each in one place ([ADR-0096](../../designs/adr/0096-mapped-texts-in-the-format-looks-on-the-marks.md)).

**The text is in the format.** `FieldFormat.mappings` rides on the seam with the unit and the decimals, and `formatField` returns the mapped text: every surface
that writes a value of a field through it is right. Also:

| Function | For |
|---|---|
| `plainFormat(f)` | a number that is none of the field's values: a target, a scale, the ends of a range |
| `formatBoth(v, f, missing)` | the tooltip and the Inspector: `DOWN · 0` |
| `mappedText(v, f)` | what treats a text otherwise than a number: a tile cuts it like a name and never splits a unit off it (`splitValue`), and `statDelta` gives no percentage between texts |

**States and colours are on the marks.** Every plan of tiles, bars or slices calls `mappedMarks(marks, fields)`, in this order:

1. `judgedMarks` gives each mark the state of the thresholds in force for its field, or none ([below](#thresholds-of-a-fields-own-and-in-percent-v44));
2. the chosen colours (`MarkFields.shown`), then `withDistinct`, which tells the others apart;
3. **`mappedMarks`**: the state or the series colour of the mapping that takes the value, and `mapped: true`;
4. the order by the worst and the cap, which so see the mapped states.

A renderer that finds `mapped` asks no threshold about that mark: an LCD bar's lit segments all have its colour, and there is no "No thresholds" beside a mapped state.
`glyphState` (`theme/stateColours.ts`) says which state is written as a glyph: any that isn't OK, and Unknown where a mapping says so.

**A stat settles its colours in the drawing** (`withDistinctTiles`), from `colourIndex`. A mapped colour there would move the other tiles', so it is a member of its own,
`StatTile.mappedColour`, which only the ground, the light and `drawnColours` read.

What is easy to get wrong:

- **Whether a panel has states isn't `thresholds !== null`.** Of a configuration ask `hasStates(vis)`; of what is drawn, its marks. `panelHealth` goes by the states that the tiles
  show, and a grid is ok only if a tile has a value and every one with a value is ok; one whose state gave way to a mapped series colour leaves it without a verdict.
- **`looksOnly`**: a configuration of colours, mappings and thresholds alone moves no axis and changes no unit. Its formats have the panel's unit and three digits.
- **A refresh** doesn't count from one mapped value to another, and a number that counts through a mapped range is written as a number (`Canvas2DEngine`, `drawOne`).
- **±∞, NaN and null** never match, so a row or tile without a value is never healthy. No more does an empty text match a pattern: a missing label is one.
- **A table's text columns** get from `resolveFields` those of the defaults' mappings that are about texts (`aboutTexts`); an override's list they get whole.
- **A line** has the texts and no colour. The engine in WebAssembly gets neither.
- **A board of a newer version** ([`newer.ts`](boards.md)): an unknown colour is Unknown; a match that nobody knows ends the list, and nothing is judged then.

## Thresholds of a field's own, and in percent (v44)

An override's `thresholds` replace the panel's for its fields, whole, and are in the field's unit; `mode: "percent"` makes steps percents (#422, T28-003; the stored form is in the [boards
API](../server/boards-api.md#thresholds-of-a-fields-own-and-in-percent-v44)). `resolveFields` gives the last override's as they are stored.

**There is one way from what is stored to what judges a value: `stepsInForce(vis, field?, rate?)`** (`vis/thresholds.ts`). It answers values, without a mode, or null: no thresholds, or none in force. Everything
that draws, counts, warns or promotes asks it: `panelRun.ts`, `tableData.ts`, `table/columns.ts`, `PanelFrame.tsx`, `colourNote.ts`, `fromPanel.ts`, `fieldJudges.ts`. Only the editor's field,
the rules and `newer.ts` read `vis.thresholds` or `set.thresholds`.

| Question | Rule |
|---|---|
| Whose | its own, always; else the panel's, if they are about it: not for a gauge's, bullet's or bar gauge's mark in a unit of another dimension |
| Percent of what (`percentOf`) | its own `min` and `max`, else the panel's `options` where those are about it, a missing one from the unit (percent 0 to 100, percentUnit 0 to 1). `'limits'`: one isn't known. `'order'`: min isn't below max. Then none is in force. Never the range of the values: a state would change with its neighbours |
| The value (`percentAt`) | `min + (p × (max − min)) / 100`, rounded to 15 digits of the larger limit, so that a value at a step has its state |

- **A mark with thresholds of its own alone stays on the shared scale**, which doesn't take them in, or its length would lie. `tileScale[key]` has its `thresholds`, `direction` and `ranges` with the shared `scale`, and `tileSpec`
  puts them in the spec's place. `thresholds: []`: the panel's aren't in force here. `noTarget`: the panel's target is in another unit.
- **Set, and none in force** (percents without limits): `hasThresholds(vis, field?)` is true and `stepsInForce` null. The mark is unjudged, never in a series colour: `spec.unjudged` for all on the shared scale of a gauge, bullet or bar gauge,
  `tileScale[key].noThresholds` for one, `StatTile.unjudged` on a stat (`isUnjudged`: no mapping colours it either). `unjudgedText` and the stat's readout say "No thresholds". `hasStates` counts them, so a stat grid keeps a glyph's room and nothing moves when limits come.
- **A plan's cache** is keyed by the stored thresholds as well: two sets of percents without limits are both null for the panel, and differ for a tile with limits.
- **`view.thresholds`** of one stat, gauge or bullet are those of its field, so its threshold line and chip are right; of several, the panel's.
- **A table's column**: `withFormats` works its states out anew, before the mappings, and marks the field `judged`.
- **The editor.** `ThresholdsField` is the panel's and a card's. `inMode` converts the numbers where the limits are known. A percent has as many digits as it takes for its value to be the one typed (`percentFor`): with fewer, 2 of 0 to 3 would be a little over 2, and a value of 2 look healthy. Where no percent says a step (274.99999999999994, an imported "red below 275"), the steps stay values and the field says why (`unsayable`). A percent outside 0 to 100 says which value it is, over Max or under Min. `judgesOf` gives what judges a card's fields (`judgesOfAll`: those of the panel's mappings), which
  `healthyOver` and `colourNote` go by. What is typed is stored as it is, as the panel's is, and a save stops on it.

## The mappings editor

`pages/board/MappingsField.tsx` (#423; T28 §4.2) edits one list. It is in three places: the panel editor's section Mappings (`MappingsSection.tsx`, `defaults.mappings`), an
override's card (`FieldsSection.tsx`), and the popover of a table column's **Values…** ([Tables](tables.md#setting-them-in-the-editor)). What it knows is in pure modules:

| Module | What |
|---|---|
| `boards/mappingText.ts` | `parseMatch(text, holds)` and `matchText(match)`: what is typed under When, both ways. `parseMatch(matchText(m), 'both')` is `m` for every valid match. What looks like a number or a range and is neither is refused, not taken for a text; quotes make it one. `holds` says what the values can be (`holdsOf`): `numbers`, `texts` (a label column: no range, and `007` or `1e3` is a text) or `both`. `refusalOf` says why something is no match |
| `boards/mappingRows.ts` | The rows: what is typed beside the last valid mapping (`stored`), which stays in force. Only the last row can have none; `withEmpty` adds it, and never lets more than 32 store something: at the limit the last row goes when it is empty, or waits with what is typed in it. `reconcileRows` takes in a list changed from outside, and keeps what is typed in the rows whose mapping is still there |
| `boards/mappingNotes.ts` | What a list is warned about: `takenBy`, `healthyOver` (of what no row before takes, one value of each part between two ends), `meanGap`, `rangeGap`; `readsOf`, how a number reads without a mapping; `mapsElsewhere`, whether others apply until there is one here |
| `boards/fieldValues.ts` | `valuesOfView` and `valuesOfTable`: the preview's values by field, by reference; `valuesNow`: the six most frequent, none of more than twelve different ones. They are the raw numbers, never their rounded texts |

- **An emptied list** is removed, or is `[]` where the defaults or an earlier card would otherwise come back in its place.
- **Nothing moves with the focus**: how a number reads fades in on the colours' line, so a press on another row hits what it was aimed at.
- **Drafts.** What is typed and not stored (`isDraftRow`) is reported to the window over a context (`mappingDrafts.ts`), the panel editor's or the column's. Its close asks once (`useMappingDrafts`): the
  first editor with a draft opens its section, focuses the field that lacks something and shows why; any edit asks anew. A folded section is hidden, not unmounted, so its rows stay.
  The rows with something typed are held there too, by the card or the panel (`Owner`): another visualisation builds the sections anew, and one without mappings has none; they aren't asked about
  then. Only `commit` makes a mapping of a row that waits (`settleRows`), and stores it in the same step; a list changed from outside never does (`reconcileRows`).
- **A keystroke draws one row**: a row's props are strings, stable callbacks and `reads`, which is the same object while it says the same.
- **A mapping of a newer version** (an unknown kind of match or role of colour, `isNewer`) shows as such, can be moved and removed, and is stored as it was; `propError` doesn't judge it. Unknown members beside a known match stay too.
- **The colours** (`MappingColour.tsx`) have the states worst first, so that Failing is one arrow from No colour.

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
| A percent stack | is of one unit. On an axis with fields of others in the same stack (a third unit, or fields placed there by hand), each other unit's fields pile up in a stack of their own, named by the group and the unit, and are drawn as plain lines, which cover nothing, but for what an override's style says (`strayOf`) |
| Dimension | bytes and bits (any prefix) each split by per second; time by base; `percent`; `percentunit`; `none` and `plain` together; a suffix by its text |
| Unit | each axis's ticks are in the unit of its first visible field when it differs from the panel's (`AxisSpec.unit`); once a series has a style, percent for a percent stack, by the first field that stacks as the panel does; both renderers draw it |
| Limits | the least `min` and the greatest `max` of every field on the axis's scale, where `vis.axes` stores none; none when min ≥ max. A `hidden` field is drawn on the left scale and counts there. A field apart from the panel's stack counts with its own limits alone, not those of `defaults`, unless its unit is percent (`limitsOf`) |
| Band | with no visible field on the left, the left axis is `hidden` (no band, no reserved width), whatever its stored placement |
| Note | when a side's visible fields mix dimensions, or shares and values, the header shows "Some series use other units than their axis" |

## Stat

A stat's fields are its tiles (`tileFieldInfos`). The tile range is the panel's `options.min`/`max`
unless an override sets `min` or `max`: then that tile's sparkline axis is `resolveBounds` of its
own samples (`tileRange`), and the coverage meter counts each tile's values outside its own range.

## Tiles, bars and slices

Board spec v39 (#565 part C). The plan of each kind takes `fields` (`PlanFields`: the panel's `vis` and the source of each
field) and resolves the marks by the names they have before any display name. The spec carries the formats
that differ from the panel's (`fieldFormat`, as on a line) and, for a gauge, bullet and bar gauge, `tileScale`.
Without field settings a spec has neither key and is what it was.

**A scale of its own** (`ownScales`). A tile or bar has one when an override sets its min or max, or gives it a unit of
another dimension than the panel's (`unitDimension`, compared at the rate of the mark's own query). Its value then
leaves the shared scale. `tileScale[key]` is `{ scale, ranges, judged }`; `tileSpec(spec, key)`
(`engine/canvas2d/gaugeTiles.ts`) is the spec as that mark is drawn, and every surface reads it: the canvas, the
buttons, the tooltip, the table view, the CSV and the Inspector.

| | Rule |
|---|---|
| Range | the kind's own rule (`gaugeScale`, `bargaugeScale`) over that one value, in its unit, with its min and max |
| What the panel sets: thresholds, target, min and max | applies when the panel has no unit (none, `none` or `count`) or the mark's unit is of the panel's dimension (`appliesTo`; percents by the mark's own limits, [above](#thresholds-of-a-fields-own-and-in-percent-v44)); the mark's own min and max always win. A target or a step that applies is an input of the range |
| Where it does not apply | the mark is *unjudged* (`judged: false`) if the panel has thresholds or a target: no state, bands, ticks or target, in `text-muted` without light. `unjudgedText` says "No thresholds" ("No target" where the panel has only that) in the place of the state: on the mark, in its accessible name, tooltip, Inspector, table view and CSV. The header has no state when every tile is unjudged |
| Alerts | the lines and states of alert rules are the rules' own and do not change |

**Names.** A display name is given after the order, the states and the colours, so a renamed bar or slice keeps its key,
place and colour. A pie's `other (n)` and its total are no fields: they take `defaults`, under the key `other:pie`.

**Formats.** A value, its baseline and a target are in the mark's unit and decimals; the ends of a scale and axis
ticks in its unit alone. The table view shows them so where a panel has formats or scales of its own, and the
CSV keeps the raw numbers (`rowCells`); on any other panel the view's cells are the raw numbers, as before. The rows
stay in the order of the raw values.

## Limits and errors

| Rule | Key |
|---|---|
| `fields` on a kind that is not in `FIELD_KIND_PROPS` | `board.json.unknownKey` at `…/vis/fields` |
| more than 32 overrides | `board.fields.overrides.count` |
| a `set` with no member | `board.fields.set.count` |
| `by` unlisted or its member absent; `name` empty or over 256; `type` or `ref` unlisted | `board.fields.match.invalid` |
| a matcher member other than its `by`'s; a later part's key (`colour`, `mappings`, …) | `board.json.unknownKey` |
| a refused pattern | `board.fields.regex.invalid` |
| `decimals` not a whole number 0 to 10 | `board.fields.decimals.invalid` |
| `min` or `max` beyond ±1e15; `min ≥ max` in one object (at `max`) | `board.fields.min.invalid`, `board.fields.max.invalid` |
| `noValue` over 64; `displayName` empty or over 256 | `board.fields.noValue.invalid`, `board.fields.displayName.invalid` |
| `axisPlacement` unlisted | `board.fields.axisPlacement.invalid` |
| a property the kind does not take (`FIELD_KIND_PROPS`): `axisPlacement`, `defaults.min` or `defaults.max` on a stat; those, `min` and `max` on a table; those and `unit` on a bar chart or pie | `board.json.unknownKey` |
| `set.unit` | the `vis.unit` keys (`board.unit.id.invalid`, `board.unit.suffix.invalid`); a date unit (`DATE_UNIT_IDS`) is an unknown id but on a table |
| `style` on a stat or in `defaults`; `tooltip`, `colourBy` or an unknown key in it | `board.json.unknownKey` |
| a `style` without a key | `board.fields.style.invalid` |
| a `style` key its option rule refuses, or without the key it needs in the same `style` | `board.options.<key>.invalid` |

A server before v31 refuses `vis.fields` with `board.json.unknownKey` at `…/vis/fields`; the client
shows "This server does not support field overrides yet" (`fieldsUnsupported`); so does one before v36 for a
table's, and one before v39 for a gauge's, bullet's, bar gauge's, bar chart's or pie's. One before v34 refuses
`style` the same way ("This server does not support a style per series yet", `fieldStyleUnsupported`).

## The panel editor's Overrides section

`pages/board/FieldsSection.tsx` (#565; T28 §4.2) on every kind with fields, over the pure model of
`boards/fieldsEditor.ts`. The controls of the properties are in `FieldControls.tsx`: a column's own popover
has them too ([Tables](tables.md#setting-them-in-the-editor)).

- **Cards.** A `FieldCard` holds the matcher as typed (`match`), the last valid one (`valid`, what
  is stored), the properties (`set`) and those shown without a value (`rows`). `overridesOf` gives
  the stored list: a card with no valid matcher or no value is a **draft** (`isDraft`) and is left
  out. `useFieldCards` keeps the cards in the panel editor, so a collapsed section or a kind change
  loses no draft, and `reconcile` takes in a stored list changed elsewhere (undo, discard).
- **Closing with a draft** asks once: `PanelEditor` keeps the window open, sets `asked`, and the
  section focuses what the first draft lacks. The next close drops it.
- **What a kind does not have.** On a bar chart and a pie **Unit** is in the list of properties, off, and the section says
  why: the marks share one axis, or one whole. A card that gives tiles a unit of another dimension says which of the panel's
  thresholds, target and limits do not apply to them (`apartFrom`), by the rate of each tile's query as the drawing does.
- **Min and Max** of a card that matches one tile or bar show the range it is drawn on; with several, or none, nothing.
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

A property is held where the new kind doesn't take it, and also where it doesn't take its **value** (`refusedValues`): a date off a table, a
colour on a stat that would read as a warning, a colour by value off a bar gauge, thresholds in percent on a table. The panel's own in percent are held beside them (`HeldFields.thresholds`) on every kind
without limits, until one takes them or the panel has others. The Min and Max that held percents are of, the panel's or an override's, are held with them.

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
| `unit:tile-fields`, `unit:field-surfaces` | `vis/tileFields.test.ts`, `charts/fieldSurfaces.test.tsx`, `boards/panelRun.fields.test.ts`, the own scales in `engine/canvas2d/gauge.test.ts` and `bargauge.test.ts` |
| `unit:board-spec-tile-fields` | `boards/spec.test.ts`, `server/internal/spec/tilefields_test.go`, the `tilefields-*` rows of `invalid.json` |
| `e2e:tile-fields` | `e2e/tile-fields.spec.ts` (Chromium) |
| `unit:series-colour`, `unit:legend-swatch`, `unit:board-spec-colour`, `unit:series-colour-engine` | `boards/seriesColour.test.ts`, `pages/board/LegendSwatch.test.tsx`, `boards/spec.test.ts` and `server/internal/spec/colour_test.go` with the `colour-v42-*` rows of `invalid.json`, `dash-scene/tests/mixed.rs` |
| `e2e:series-colour`, `golden:series-colour` | `e2e/series-colour.spec.ts`, `e2e/golden-series-colour.spec.ts` (Chromium) |
| `unit:number-format` | the zero time with decimals in `i18n/format.test.ts` and `dash-units` |
| `unit:mapping-text`, `unit:mapping-rows`, `unit:mapping-notes`, `unit:field-values` | `boards/mappingText.test.ts` (10,000 random matches there and back), `boards/mappingRows.test.ts`, `boards/mappingNotes.test.ts`, `boards/fieldValues.test.ts` |
| `unit:mapping-drafts` | `pages/board/MappingDrafts.test.tsx` |
| `unit:mappings-editor`, `unit:mappings-section`, `e2e:mappings-editor` | `pages/board/MappingsField.test.tsx`, `pages/board/MappingsSection.test.tsx`, `pages/board/MappingsField.rows.test.tsx`, `e2e/mappings-editor.spec.ts` (Chromium) |
| `bench:field-resolve` | `vis/fields.bench.test.ts` (1 000 fields × 32 overrides, median ≤ 2 ms main-thread CPU time per call; the Vitest `perf` project). The steady state is measured (`src/test/steady.ts`): up to 10 rounds of 9 samples, each the mean of a batch of 10 calls, and the best round's median counts; a slower resolver is slower in every round, so it still fails. Once more with a `style` in a third of the overrides |
| `e2e:panel-field-overrides` | `e2e/board-field-overrides.spec.ts` (Chromium); its style case also in the engine suite, on each engine tier |
| `e2e:panel-fields-editor`, `golden:panel-fields-editor` | `e2e/panel-fields-editor.spec.ts`, `e2e/golden-panel-fields-editor.spec.ts` (Chromium); the unit tests `boards/fieldsEditor.test.ts`, `boards/heldFields.test.ts`, `pages/board/FieldsSection.test.tsx`, `pages/board/FieldsSection.style.test.tsx`, `pages/board/PanelEditorFields.test.tsx` |

## Design references

[T28](../../designs/technical/T28-field-configuration-and-import.md) T28-001, T28-002, T28-003,
T28-004, T28-006, T28-008 and §6;
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) T27-006;
[T22](../../designs/technical/T22-value-categorical-and-table-panels.md) T22-016, T22-017, T22-018, T22-028, T22-032, T22-033;
[ADR-0071](../../designs/adr/0071-field-formats-on-the-chart-seam.md);
[ADR-0043](../../designs/adr/0043-line-spec-style.md), [ADR-0051](../../designs/adr/0051-chart-seam-stat-tiles.md).
Requirements VIZ-140, VIZ-144, VIZ-057, VL-012.
