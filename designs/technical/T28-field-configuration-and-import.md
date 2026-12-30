# T28 — Field configuration and import parity

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.18-rc · 2026-12-29 |
| **Milestone** | M-UI1 (defaults, overrides, units and decimals per field, colour modes, value mappings, the editor) · M-UI5 (data links, the import corpus) |
| **Related ADRs** | [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0022](../adr/0022-chart-thresholds-and-stat-sparkline.md), [ADR-0031](../adr/0031-gpu-engine-default-renderer.md), [ADR-0071](../adr/0071-field-formats-on-the-chart-seam.md), [ADR-0096](../adr/0096-mapped-texts-in-the-format-looks-on-the-marks.md) |
| **Source draft** | plans (not tracked) |

## 1. Context & problem

A panel stores one unit (T22-015), one threshold set and the kind's options. Nothing can differ per
series: no unit or decimals per field, no colour mode, no value or range mappings outside the state
timeline (T21-011), no overrides, no links. Imported panels that rely on these lose their meaning
([05](../product/05-visualisation-catalogue.md) §10, VIZ-057, VIZ-060).

This design adds the **field configuration**: panel defaults, ordered overrides that set any field
property on the fields a matcher selects, one precedence, and the field-level import conversion. A
*field* is one value column of a panel's result: each series of a time result, each value column of a
table. The style and axis properties are [T27](T27-time-series-style-axes-and-overlays.md)'s; this
design matches them to series.

## 2. Goals / non-goals

**Goals.** `vis.fields` (§6); matchers by name, regex, type, query ref and reduced value; units, decimals,
min/max, display name, colour modes and schemes, no-value text, value, range, text and regex mappings with
text and colour, data links, hide-from; the resolver in TS with its Rust mirror on one fixture
corpus (T02-018, VIZ-057); the Fields editor; `importFieldConfig` with disclosed notes.

**Non-goals.** Transformations (VIZ-058), repeat, tooltip options beyond hide-from, the import pipeline
and its upload UI (#17, SRF-025), pivot chips (T25).

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| VIZ-057 | T28-001 to T28-008, §6 | `unit:field-config`, `unit:field-format-parity`, `unit:board-spec-fields` |
| VIZ-140 | T28-001, T28-002, T28-003 | `unit:field-config`, `e2e:panel-fields-editor` |
| VIZ-141 | T28-005 | `unit:value-mappings`, `golden:field-mappings`, `e2e:mappings-editor` |
| VIZ-142 | T28-009, §4.3 | `unit:import-fields` |
| VIZ-143 | T28-007 | `unit:data-links`, `e2e:panel-data-links` |
| VIZ-144 | §4.2 | `e2e:panel-fields-editor`, `golden:panel-fields-editor` |
| VIZ-060 | T28-009 (field level) | `unit:import-fields`, `unit:import-options` |
| VIZ-067 | T28-004, T28-005 (state colour keeps its glyph) | `golden:greyscale` |
| VL-012 | T28-003 | `unit:number-format` |

## 4. Design

### 4.1 Design rules

#### T28-001 — One precedence
**MUST** — A field's resolved properties are, lowest first: the built-in defaults; the panel properties
(`vis.unit`, `vis.thresholds`, `vis.legendFormat`, the kind's `vis.options` including T27's style keys,
`vis.axes`); `vis.fields.defaults`; then every override whose matcher selects the field, in list order.
A later source replaces a property whole; `style` and `hideFrom` merge key by key; a `style` that sets
`nulls` brings its own `connectBelowMs`, or none. Each panel default
has exactly one home: `vis.fields.defaults` holds no unit, thresholds, display name or style key (those
are refused there with `board.json.unknownKey`), while an override sets any property that the kind takes (§6). One pure function,
`resolveFields(vis, kind, fields)` (`client/src/vis/fields.ts`, main thread; each field carries its source's rate), gives every
field's resolved properties; every surface reads them (axes, legend, tooltip, table, CSV, stat, Inspector,
accessible text, both engines).

#### T28-002 — Matchers
**MUST** — Names are matched *normalised*: U+000A, U+000D, U+2028 and U+2029 read as a space. `name`
equals the field's shown name (T22-018; the name of a tile, bar or slice, T22-004; a table column's built-in header or its id, T22-024) or its label text
(`seriesName(labels)`, `scalar` for a scalar); `regex` fully matches (`^(?:p)$`) the shown name with
the **portable subset** below, the same in Go, the browser and Rust, and every match is linear in
time (Go RE2, Rust `regex`, and in the browser a Pike VM over code points, never `RegExp`); a subject
over 256 code points never matches, and a stored pattern that does not compile matches nothing;
`type` is the field's type (`number`, `string`, `time`, `boolean`); `query` is the ref (`A`–`D`,
SRF-030) that produced it (a merged panel: per series, its part's ref); `value` compares the field's reduction (`last`, `mean`, `min`, `max`, `sum`, `count`, over the drawn
window) with `gt`, `gte`, `lt`, `lte`, `eq` or `ne` and a number. On a table, a `name` that is a column's id selects that column alone; else `name` and `regex` read the column's id too, and over time its series' label
text; `query` is a number column's own ref. A value matcher re-evaluates on every
run; a field that leaves it returns to its other properties in the same frame. An override that matches
nothing is kept and the editor shows "matches 0 series".

The portable subset (`board.fields.regex.invalid` when refused; `\d` and `\w` are ASCII):

| Rule | Refused |
|---|---|
| R1 | empty, or over 200 code points |
| R2 | `(?` not followed by `:` (flags, lookaround) |
| R3 | `\` + a character outside `d D w W t f v ^ $ \ . * + ? ( ) [ ] { } \| /` (inside a class without `D W`, plus `-`): no `\b`, `\n`, `\s`, `\p`, backreferences, `\x`, `\u` |
| R4 | a raw line terminator; a class starting `[]` or `[^]`; in a class an unescaped `[`, `&&`, `--` or `~~` |
| R5 | an unescaped `{` that does not start `{n}`, `{n,}` or `{n,m}` (n ≤ m ≤ 16, no leading zero); an unescaped `}` or `]` outside a class |
| R6 | a quantifier on a group that holds a quantifier |
| R7 | Go's `regexp.Compile("^(?:" + p + ")$")` fails (the browser's compiler refuses the same) |

#### T28-003 — Units, decimals, min/max
**MUST** — An override's `unit` is a T22 `PanelUnit`; T22-017 rates it after the planner's rewrite, per
field, by the field's own producing ref (a merged panel's refs may differ). `decimals` (0–10) fixes
the digits after the point of the scaled value (`1.20k` with 2; a zero time `0.00 s`), on
every surface but compact axis labels (T02-011); absent keeps the three significant digits of T22-016.
On a table's override (v36) the unit may also be a date, `dateTime` (ms since 1970) or `dateTimeSeconds`: the cell
reads as a time in the board's zone (T22-025), is never per second, and no renderer or engine gets such a unit.
`min`/`max` bound the field: a stat's or gauge's range, what percent thresholds are of, the span of a
`scheme` colour; on time kinds they are the hard limits of the field's axis when `vis.axes` sets none
(the axis takes the least min and the greatest max of its fields). Marks that share one axis (a bar chart's bars) or one whole (a pie's slices)
have one unit and one range, the panel's; the editor MUST show Unit there as not available, with the reason.
A gauge's or bullet's tile or a bar gauge's bar with a unit of another dimension (T27-006), or a `min` or `max` of its own, has a scale of its
own (T22-028, T22-032). The panel's thresholds, target, `min` and `max` are in the panel's unit: they MUST apply to such a
tile when the panel has no unit (none, `none` or `count`) or the dimensions are the same, and MUST NOT otherwise.

**Thresholds of a field's own** (#422, v44), on the tile kinds, a bar gauge's bars and a table's columns: they replace the panel's whole and are in the field's unit, so they always judge it. A mark
with thresholds of its own alone MUST stay on the shared scale, which doesn't take them in. A line has none: its thresholds are lines across one axis (T27-003); nor have a bar chart and a pie: one axis, one whole.
**Percent** (`mode: 'percent'`, the panel's or a field's own), where values have limits (stat, gauge, bullet, bar gauge): of the field's own `min` and `max`, else of the panel's where they apply to it, a missing one from its
unit (percent 0 to 100, percentUnit 0 to 1). Where one isn't known, or min is not below max, **no thresholds are in force**: the mark MUST be unjudged (T22-032), never drawn as if nobody had asked, and the editor says so. It MUST NOT be of the range of the data: a state would change with
its neighbours. Its value is that of §4.3's formula. Everything that shows, counts, warns of or promotes a state reads the thresholds in force, as values, through one function.

`noValue` (≤ 64 chars) replaces the
"no value" text where a reduction has no finite sample. `defaults.min`/`max` are refused on kinds with
`options.min`/`max` (stat, bar chart, T22 §6.1). Formatting stays in `i18n/format.ts` and its Rust
mirror `dash-units`, byte for byte on `format.json` with the decimals cases.

#### T28-004 — Colour modes
**MUST** — `colour.mode`: `fixed` (a token: `series-1`
to `series-8`, never a health state nor `text-muted`: a line in the failing red reads as an alarm, VL-003) or, on a bar gauge, `value` (#422). Without a `colour` a field has the palette's (T02-005, stable per series key), or its state's
where thresholds judge it: neither is a mode. A line by value or by thresholds is the panel's `colourBy` ([T30](T30-colour-by.md)). Colours
come only from tokens (T02-004). There is **one ramp** for what is by value, T30-002's, and no list of schemes: a scale from green to red would claim health (VL-003).

**`fixed` (#888, v42).** The last matching override's colour goes before a level's and the key's (T02-005), in its own panel only. A stat takes `series-1`, `3`, `4`, `5` and `7`
alone, in its defaults too: the grounds of the others mean a warning or a failure (T22-023). A gauge, a bullet and a table take none.
A state MUST win over it, `ok` included: with thresholds every value has a state, so a tile, bar or slice shows no colour of its own, and the editor
MUST say so at the field, as it does for a line coloured by value. The chosen colours go first, and the other series, tiles, bars and slices settle among those left (T02-005, T22-004). A settled colour is never stored, and the picker MUST show it as Automatic. The
chart, legend, tooltip, Inspector, lanes and comparison layers MUST have the same colour. A change of kind holds back a colour that the new kind doesn't take, by its
value too (§4.7). A bar gauge takes one in its defaults as well (v45). A value mapping's colour goes before it (T28-005). Only `fixed` needs a `token`: a mode without one MUST be refused for its mode alone, so that a page of this version knows a later mode by it (T11-016).

**`value` (#422, v45)**, on a bar gauge alone, in its defaults and in an override, without a token. A bar has the colour of its value on its scale, its own scale where it has one, from the value ramp (`valueRampLut`); T22-030 has the three modes.
A state in force MUST win over it, and so does a value mapping's colour; the editor MUST say so. In forced colours the bar has its own. The colour doesn't say which bar it is: no tooltip swatch, Inspector accent
or editor's dot MUST show a series colour for it, and the other bars settle theirs as if it weren't there. Another kind holds it back (§4.7).

#### T28-005 — Value mappings
**MUST** — `mappings` (≤ 32) are tried in order, and the first one that matches counts, whole: its text and its colour. An
override's list replaces the one before it whole (T28-001); an empty one means none for its fields. A `match` is one of

| `kind` | Takes |
|---|---|
| `value` | a number equal to `value`; on a table's text column also a text that is that number as people write it (`200`; not `007`, an id) |
| `range` | a number between `gt` or `gte` and `lt` or `lte`; at least one bound |
| `text` | on a table's text column a text equal to `text`; an empty one takes an empty cell: a label that is missing or empty |
| `regex` | on a table's text column a whole text, by the portable subset (T28-002); never an empty one, whatever the pattern (`.*`, `(up)?`), or "all the rest is fine" would call a missing label healthy |

What is compared is the number as it is, after the panel's reducer and rate, never its rounded text: a mean of 0 and 1 is neither. **A
value that is missing, not a number or infinite MUST NOT match, on any surface**: it reads as the no-value text, which is the one home of
that text, and has the state it has without mappings. A time column has no mappings.

**In a table the defaults' mappings about numbers (`value`, `range`) are for number columns only.** A label column takes of the defaults those about
texts (`text`, `regex`), in their order: `shard="0"` is a name, and MUST NOT read as DOWN because 0 does elsewhere. An override's list counts whole for the columns it
matches, label columns too: there `value` takes `200`.

A mapping has a `text` (1 to 64 code points, plain), a `colour`, or both. There is no icon: a state always has its glyph (VIZ-067), a mapped
Unknown too.

- **`text`** replaces the figure and its unit wherever a value stands: tile, dial, bar, slice, table cell, legend, tooltip, Inspector,
  accessible text. The Inspector and the tooltip of a mark have the number beside it (`DOWN · 0`). A target, a pie's total, a scale and its ticks and a stacked
  total are none of the field's values: they stay numbers. A long text is cut before the name beside it, and takes no room from a number; in a stat's tile it keeps clear of the edges, and where
  nothing readable would be left of it the tile shows its glyph and colour alone. The notice of a panel too small for its marks has the numbers.
  From one text to another there is no percentage: the tooltip says what it was (`was UP 1 d ago`), and a refresh MUST NOT count through the numbers between.
- **`colour` of role `state`**: the value has that state **instead of** the one by thresholds, `ok` too: its author judged this very value.
  It is a state as any other: the panel's chip, the order by the worst, caps, the issue counts and "Show issues only" go by it (T22-023), on a tile that
  the panel's thresholds are not about as well.
- **`colour` of role `series`** (0, 2, 3, 4 or 6, the ones that nobody reads as trouble, on every kind): no state, and that colour before
  the field's own. It MUST NOT hide a state by thresholds that isn't OK. It moves no other mark's colour (ADR-0095).
- **No colour**: state and colour as without the mapping.

A line shows the texts and no colour, since a colour is its identity; a gauge and a bullet show no series colour, as they have none of their
own. Both are kept there and not refused, so that a change of kind keeps the list whole: the one exception to "refuse, never ignore"
(T28-008). An `auto` table cell shows a mapped state as `colorText` does, and a mapped series colour as a swatch before its text; so does a `state` cell
whose state gave way to a series colour, which would be empty otherwise.
A list of nothing but mappings and colours changes no unit, axis or side (ADR-0094).

**A panel's own verdict** goes by the states its tiles show. One tile: its state. Several: the worst of watch, degraded and failing; else Unknown, if a tile is; else ok,
**only if at least one has a value and every one with a value is ok**; else none, or Unknown under thresholds. Where all that keeps it from ok is a tile whose mapped series colour took
the place of its state, there MUST be none, neither ok nor Unknown: the value is known, and nobody judged it. Unknown stays for a grid without any value. A tile that the
thresholds are not about doesn't count; one whose percents have no limits (T28-003) keeps the panel from ok.

A state timeline keeps `options.mappings` (T21-011) and takes no `vis.fields`, so the two never meet. It matches the same values, but
its range is `from` ≤ v < `to`, and its `nan` names missing data, which here the no-value text does. Not taken over from other tools: groups of a
pattern in the text (`$1`), `true` and `false` (no query answers them), an icon.

#### T28-006 — Hide and display name
**MUST** — `hideFrom` `{ legend, tooltip, chart }` booleans: `chart` removes the field's marks but keeps
its row in the table view and CSV (VIZ-066); hidden from all three is still listed in the coverage meter
as "N hidden by field rules". `displayName` (T22-018 template rules) renames the field on every surface;
matching never reads a display name set by an override (no cycles). On a table it is the column's header and
nothing else: the id stays, so stored columns, sorts, filters and links hold (T22-024). A renamed tile, bar or slice
MUST keep its key, its place and its colour: it is named after the sort and the colours.

#### T28-007 — Data links
**MUST** — `links` (≤ 8): `{ title ≤ 64, url ≤ 2 048, newTab }`. The template takes `${__field.name}`,
`${__field.labels.<key>}`, `${__value.raw}`, `${__value.text}`, `${__value.time}`, `${__from}`, `${__to}`
and board variables; each substitution is URL-encoded for its position. The result MUST pass the T18-011
scheme allowlist (`https`, `http`, or a same-origin path); anything else is not offered and the editor
shows why. Links show in a pinned tooltip and in the Inspector, after the T25 pivot chips.

#### T28-008 — Validation and limits
**MUST** — ≤ 32 overrides, each with 1 to 24 properties; ≤ 32 mappings per list; what a kind can't show is refused, never ignored, but for a mapping's colour (T28-005); regexes compiled once
per spec; an unknown property is `board.json.unknownKey`; every value obeys the rule of its owning design
(T22, T27, this one). Go `internal/spec` and TS `boards/spec.ts` validate on the shared fixtures
`api/fixtures/board-spec/vN-fields.json` and `invalid.json`.

#### T28-009 — Import is field-exact or disclosed
**MUST** — `importFieldConfig(source, kind, refOf, at)` (`client/src/import/fieldConfig.ts`, pure) converts a
standard panel's field configuration (§4.3) into `vis.unit`, `vis.thresholds`, `vis.axes`, the kind's
options and `vis.fields`, every output valid at the field-config version, with one ordered report note
per property that is dropped, approximated or clamped: its JSON pointer, what was done and why.
Nothing is dropped silently, but the colour of a name that no series of the panel can have (§4.3), which changes nothing.

Each note has a rank (#888): **missing**; **approximated**, when a number, a state's colour or a selection may differ from the
source; **look**, when something isn't drawn and the numbers are the source's; **info**. A panel with a note of the first two is
never reported as exact, and a rule that isn't certain MUST add one.

### 4.2 Panel editor: the Fields section

After Style (T27 §4.4), same density, radii and tokens in both themes. **Defaults**: Decimals, Min, Max,
Colour (token swatches; **By value**, the ramp with its name, ahead of them on a bar gauge, #422), No value, Mappings, Links. **Overrides**: a list of compact
cards, each "Series with [matcher ▾] [value]" with a live chip "matches N", then its properties, added from
an "Add property" menu grouped Standard, Style, Axis, Thresholds, Mappings, Links, Hide. Mappings are
rows (When, Show, Colour) with inline editing. Keyboard: every control in tab order;
`Alt+↑/↓` moves the focused override or mapping; `Delete` on a focused card asks once; `Enter` in the menu
adds. Invalid values show the field message and are not applied; the preview redraws in the next frame.

**First part (F-1c, #565)**, named **Overrides**, on `line` (after Style) and `stat` (after Thresholds): the
defaults card (All series, All tiles) and the override cards with F-1's matchers and properties, in one
ungrouped menu. A property added stores nothing until it has a value. A card without a valid matcher or
without a value is a **draft**: marked, never stored, never dropped in silence; closing the editor with one
asks once. A matcher made invalid keeps the last valid one in force, and the card says so. A card's menu
moves, duplicates and removes it; Remove leaves an Undo in its place and asks nothing. Focus goes to the
next step after each action. The card shows its matched fields' series colours beside the count, which is
always in text. A refused value is kept and applied with the edit that makes it valid. Keys and matchers
of a newer version survive every edit. The labels say series on a line and tiles on a stat. The limit of 32 is said when it is reached. In a narrow column the count goes under the
matcher and the properties take one column.

**Value mappings (#423)**, on every kind with fields: a section **Mappings** after Thresholds for the defaults, the property **Mappings** on a
card, and **Values…** in a table column's menu, all one component. One row for each: **When**, one field that takes a number, a range (`1 to 5`, `1 to <5`,
`>= 80`) and, where values can be texts, a text, a `/pattern/` or `""`; no menu of kinds, and what may have been meant as a number or a range and is neither MUST be refused, not
taken for a text; where all values are texts a range takes nothing and MUST be refused, and `007` is a text. **Show**, the text. Then the colours in one tab stop: none, the states by their glyphs, the worst first, and the five series colours, with the choice's name. One empty row always
waits, but at 32. What is typed and not stored is a draft: closing the window with one asks once; folding keeps it, and so does another visualisation. It MUST NOT become a mapping by a change from outside. "0 is DOWN in red" takes under ten keys. Enter goes on, `Alt+↑/↓` moves, Remove leaves an Undo. The preview's values of now make rows, **as the full
numbers** where their text is rounded. The section says which row is never reached, where a row calls healthy what a threshold calls bad and no row before takes, which numbers a mean can have between two
mapped ones, a hole between two ranges, that a line shows no colour and a gauge no series colour, and on a table which mappings go for which columns.

**Thresholds (#422)**: beside Worse when, **Steps in** Values or Percent on a kind with limits; switching converts the numbers where the limits are known. In percent it says what 0 and 100 % are, or which limit is
missing, and a step without a label shows the value it stands for. The property **Thresholds** of a card is the same field and starts with a copy of the panel's. A card MUST say where the panel's percents have no limits for its fields.

**A style per series (#565 part B)**, on `line`: the property **Style** holds T27 §4.4's groups Graph to
Missing data behind one strip of names, one group open at a time, a dot on each that sets something. Each
field shows what the matched series have without the card, outlined or as the placeholder ("Mixed" where
they differ); choosing that very value stores it. Each group has its own Reset. Changing the panel's kind
holds back what the new kind refuses, in the editor's state and never in the board, says so, and puts it
back when the kind returns; saving drops it.

### 4.3 Import mapping (field level)

| Standard field config | Target | Note |
|---|---|---|
| unit | `PanelUnit` (table below); unknown → `custom` with the source symbol (≤ 16 code points) or `none` | "unit X shown as Y" |
| decimals, min, max, noValue, displayName | same keys (displayName's field variables → `{{label}}`) | unsupported variables |
| colour fixed / named / hex | the series token nearest in hue (OKLab, either theme), for one that is surely healthy in the source among those that don't read as trouble; the names of one token in one anchored pattern; white, grey and black: none. Several colours of a panel's file that are one of ours: the first keeps it, or of a token that reads as trouble the worst in the source, and each other takes the nearest one free, while there is one. One that means trouble in the source takes only one that reads as at least as bad and at most one step worse (a yellow: olive or ochre, never coral), any other none that reads as trouble; else, and where more overrides than fit would come of it, they share. A colour for a name that surely no series of the panel can have (every shown query's legend text is plain or has fixed parts, and nothing can rename a series) takes no token and is neither written nor said; where that isn't sure, it counts as any other | how many colours of the source share one of ours; one without a hue; on tiles under thresholds; red, orange and yellow on a stat; an override back on thresholds, or mappings with a colour: no colour for their fields, the states lost (approximated); colours cut over 32 (approximated) |
| colour palette-classic, thresholds | no colour of its own; the thresholds judge | — |
| colour by value, every `continuous-*` scheme (#422) | a bar gauge's: `value`, the panel's in the defaults, a series' in its override; under states, and on another kind, none | a look: "drawn with one colour scale", with the scheme; else not kept |
| thresholds absolute / percentage | `vis.thresholds`, by the rules below; percentage → `mode: 'percent'` on a stat, gauge or bar gauge when min and max are known or the unit is a percent, else values; an override's and a column's → `set.thresholds` | a colour without a state; an edge of 0; steps left out |
| mappings value / range / regex / special | T28-005 kinds, by the rules below; null the no-value text; `empty`, `true` and `false` as texts of a label column | icons; groups of a pattern; NaN alone; a colour without a hue; labels that read like a number |
| links | `links` (unsafe scheme dropped) | "link removed: scheme" |
| custom.* (time series style) | T27 keys (T27 §4.5) | — |
| custom.* of one series (line) | the override's `style` (v34) by the same mapping, a default written out; a group of its own where the source stacks apart: another draw style or shape, or below zero in percent | what v34 has no key for; into or out of a percent stack; a threshold below zero beside a mirrored series |
| overrides byName, byRegexp, byType, byFrameRefID, byValue | `name`, `regex`, `type`, `query`, `value` | other matchers dropped |

**Thresholds (#888).** The source has the state of a step from `v ≥ step` on; ours are crossed at `v ≥ value` (above) or `v ≤ value`
(below). **No value that the source shows as healthy may get a state.**
- Colours by their hue, in every shade: green ok, yellow watch, orange degraded, red failing. Blue, purple, grey and the rest count as ok, noted.
- **One step only** (#423): on a stat such a colour is the panel's own, `defaults.colour` by its hue, or `colourMode: 'none'` without one, and nothing is noted. Not where an override or a
  mapping can give a value a state. A single green step says nothing; a red one is a state without an edge, noted.
- Percent to a value: `min + (p × (max − min)) / 100`, rounded to 15 digits of the larger limit, so that it is the value a person would write (99.9 % of 0 to 1 is 0.999).
- Percents stay percents (#422) where the state is from a step on and every step is 0 to 100. A state below an edge ends at the largest double under it, which a percent can't be sure to be: those become values, each field's of its own limits.
- **An override's thresholds** (#422) are its own only where all its fields are surely coloured by thresholds in the source, and no later override gives one of them a colour; one that brings a field back to thresholds has the panel's. Else, and
  where ours can't say its steps, they are lost, noted (approximated), and what they call bad MUST be Unknown wherever thresholds in force would call it healthy. A table's column has its own, as values, also where the table's are percents and the column's own Min, Max or unit makes them others; those of labels are noted.
  Of steps that ours say in part (they rise and fall again) the rest counts as lost.
- **What a percent is of** goes by the unit and the limits that a field has by all overrides together. In the source the panel's limits are of a field in any unit; here they aren't about a dial or a bar in another one (T28-003): it MUST have the thresholds as values of its own, or, where its fields may have different limits, count them as lost.
- Which thresholds are in force beside a lost one is looked at for every combination of the overrides that may be of one field, up to five others. Past that every value that a lost one may call bad MUST be Unknown.
- States that only get worse with the value: `above`, the same steps. States that only get better: `below`, each at the largest
  double under its upper edge, labelled `< edge`; for an edge of 0, −1e-9, noted.
- Neither: the steps of one direction if they give no healthy value a state, noted; else none.
- **On a stat, what these can't say becomes ranges** (#423): a hue that is no state among the steps, an edge at 0, or neither rising nor falling. One mapping `[step, next step)` for each step with a hue, after the file's own
  mappings in every list, and no `vis.thresholds`. A mapping of the file without a colour gets that of its step. Where one spans two steps, a list would be over 32, or an override has a colour or steps of its own, the rules above hold.
- Of steps with one value the last wins, and one that it covers is not noted. The strict `gt` and `lt` of old graphs are the next double up and down.

**Value mappings (#423).** In both the first one that takes a value counts. **No mapping of a file may make a value look healthier than in the source**, nor a harmless one like trouble.
- A mapping without a place here MUST NOT leave its values to a later one: ranges are cut round it, and a pattern after it goes too. Each is noted (approximated), and with a colour its fields get none of their own. Where thresholds would call such values healthy, they MUST be Unknown. A list that is left out whole counts as lost, mapping by mapping.
- An open end of a range is surely open from schema 42 on. An older schema says who saved the file, not who shows it: there, and wherever releases read a file differently, each value takes the reading that looks worse, noted (approximated).
- The text for no data of a mapping is of its own list, and goes before `noValue`: a list in its place without one is noted, unless `noValue` is in force again.
- On a state timeline a range holds its upper end, and equal ends are a value.
- Colours: green ok, yellow watch, orange degraded, red failing, in every shade. Another hue takes the nearest of the series colours that nobody reads as trouble or as healthy (0, 3, 4, 6), told apart as ADR-0095 says. White, grey and black: none.
- A state by thresholds that the source's colour hides and ours doesn't (T28-005) is noted, approximated.
- An override whose list can't be placed takes away the lists that it may replace.
- In a table the defaults' mappings of numbers leave labels alone (T28-005): noted once, approximated, unless no label column can show them. So is a pattern that takes an empty label.
- Where the source draws no colour (a figure in the text's colour, a cell of type Auto), the mapping has none.

Units: `none` → `none`; `short` → `count` (both abbreviate); `bytes` → `bytes`; `decbytes` → `bytesSI`; `bits` → `bitsIEC`; `decbits` →
`bits`; `s`, `ms`, `µs`, `ns` → the time ids; `percent`, `percentunit`; `reqps` → `reqPerSecond`; `ops`,
`rps` → `perSecond`; `Bps` → `bytesSIPerSecond`, `binBps` → `bytesPerSecond`, `bps` → `bitsPerSecond`,
`binbps` → `bitsIECPerSecond`.

**A table's columns (#888, v36)**: the section, after the table's options, speaks of columns (All columns,
Columns with). A column's own name, unit, decimals and no-value text are set where the column is, without a word
about overrides: its header's menu, in the preview and on a board in Edit mode, has **Rename…**, **Unit…** and
**Decimals…**, which open one small form at the header, live; and each row of the Columns list has **Name and
format…**, which goes to the column's card or to a new one. All of them store one override by the column's id.
A value set on a column MUST be what shows: one that a later override would replace goes after that override.

**Colour (#888, v42)**: one row of the kind's swatches, 24 px each, one tab stop, the arrows choose; each has a name true in both themes, and the chosen one
a ring and a tick (VIZ-067). In Edit mode and in the preview the legend swatches of a time chart and a pie are buttons that open the same row at the series or slice, with Automatic and Undo.
The button is a sibling of the row's own, at least 24 px, moves nothing, and is reached from the row with the left arrow, so a series stays one tab stop. The choice is
one override by the shown name, or by the label text where two series share the name; where neither names the series alone, fits a matcher or has room, it says which
and stores nothing.

**Tiles, bars and slices (#565 part C, v39)**: the section speaks of tiles, bars or slices, after Thresholds. A card whose
unit takes its tiles from the panel's thresholds, target or limits MUST say which of them do not apply, and in what
unit they are. Its Min and Max show the range of its one tile.

## 5. Interfaces

The types grow per part (§11): F-1 (#421) has the matchers `name`, `regex`, `type` and `query`,
`FieldDefaults` `{ decimals, min, max, noValue }`, `FieldProps` `{ unit, decimals, min, max,
noValue, displayName, axisPlacement }` (on a line also `style`, `LineStyleOptions`, from v34) and `ResolvedField` `{ key, unit, decimals, min, max,
noValue, displayName, axisPlacement, placementSet, matchedBy }`, resolved from `FieldInfo` `{ key,
shownName, labelText, labels, type, source: { ref, rateApplied } }`; the rate is the field's
source's, not an argument. The members below are the full design; a later part's key is
`board.json.unknownKey` until its version. Formats reach the renderers as ADR-0071's `fieldFormat`.

```ts
// client/src/api/types.ts (from OpenAPI `FieldConfig`)
export type FieldMatcher =
  | { by: 'name'; name: string } | { by: 'regex'; pattern: string }
  | { by: 'type'; type: 'number' | 'string' | 'time' | 'boolean' } | { by: 'query'; ref: 'A' | 'B' | 'C' | 'D' }
  | { by: 'value'; reducer: 'last' | 'mean' | 'min' | 'max' | 'sum' | 'count'; op: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'ne'; value: number };
export type FieldColour = { mode: 'fixed'; token: ColourToken } | { mode: 'value' };   // value: a bar gauge's (v45)
export interface FieldMatch { kind: 'value' | 'range' | 'text' | 'regex'; value?: number;   // T28-005: the members of its kind
  gt?: number; gte?: number; lt?: number; lte?: number; text?: string; pattern?: string }
export interface FieldMapping { match: FieldMatch; text?: string; colour?: MappedColour }   // text or colour, or both
export interface DataLink { title: string; url: string; newTab?: boolean }
export interface FieldDefaults { decimals?: number; min?: number; max?: number; colour?: FieldColour;
  noValue?: string; mappings?: FieldMapping[]; links?: DataLink[]; hideFrom?: HideFrom }
export interface FieldProps extends FieldDefaults { unit?: PanelUnit; displayName?: string;
  thresholds?: Thresholds; style?: Partial<StyleOptions> /* T27 §6 keys */; axisPlacement?: 'left' | 'right' | 'hidden' }
export interface FieldOverride { match: FieldMatcher; set: FieldProps }
export interface FieldConfig { defaults?: FieldDefaults; overrides?: FieldOverride[] }
export interface HideFrom { legend?: boolean; tooltip?: boolean; chart?: boolean }
// Thresholds has mode?: 'percent' (absent: values; percent steps are 0..100).
```

```ts
// client/src/vis/fields.ts (main thread); Rust mirror dash-fieldcfg
export interface FieldInfo { key: string; shownName: string; labels: Readonly<Record<string, string>>;
  type: 'number' | 'string' | 'time' | 'boolean'; ref: string | null; reduced: Readonly<Record<Reducer, number>> }
export interface ResolvedField { unit: Unit; decimals: number | null; min: number | null; max: number | null;
  colour?: number /* 0..7 */; byValue?: true; noValue: string; mappings: readonly FieldMapping[]; links: readonly DataLink[];
  thresholds?: Thresholds /* its own, as stored */; displayName: string; hideFrom: Required<HideFrom>;
  style: Partial<StyleOptions>; axisPlacement: 'left' | 'right' | 'hidden'; matchedBy: readonly number[] }
export function stepsInForce(vis: PanelVis, field?: ResolvedField, rate?: boolean): Thresholds | null;       // vis/thresholds.ts: values
export function resolveFields(vis: PanelVis, kind: DataVisKind, fields: readonly FieldInfo[], rateApplied: boolean): readonly ResolvedField[];
export function mappingOf(v: number | null, m: readonly FieldMapping[] | undefined): FieldMapping | null;   // vis/mappings.ts
export function lookOf(m: FieldMapping | null, byThresholds: State | null): Look | null;                     // vis/mappedLooks.ts
export function textLooks(texts: readonly string[], m: readonly FieldMapping[]): readonly (FieldMapping | null)[];   // vis/table/textMappings.ts
export function formatField(v: number | null, f: FieldFormat, missing?: string): string;                     // vis/fieldFormat.ts
// client/src/import/fieldConfig.ts
export function importFieldConfig(source: unknown, kind: DataVisKind): { vis: Partial<PanelVis>; notes: readonly ImportNote[] };
```

The seam gains per series `unit`, `decimals` and the resolved `LineStyle` (T27 §5). A mark by value has `byValue`, never a colour: the renderer reads the ramp at its value.

## 6. Data & storage

Board spec, the **field-config versions**, one per part ([T24](T24-geo-schematic-and-widget-panels.md)
§5.0): **v31** (F-1, #421) gives `line` and `stat` `vis.fields` with F-1's members (§5); **v34** (#565 part B)
gives a line's overrides `style`, `LineStyleOptions`: T27 §6's keys without `tooltip`, `colourBy` and the
axes. **v36** (#888) gives a table's
`vis.fields`, with `defaults` `{ decimals, noValue }` and `set` `{ unit, decimals, noValue, displayName }`, and its
columns the date units (T28-003). **v39** (#565 part C) gives
`gauge`, `bullet` and `bargauge` a stat's properties, and `barchart` and `pie` `defaults` `{ decimals, noValue }` and `set`
`{ decimals, noValue, displayName }`. Which kind takes which property is one table on each side, `FIELD_KIND_PROPS`
and Go `fieldKindProps`. **v42** (#888 part D4) gives the `set` of a `line`, `stat`, `bargauge`, `barchart` and `pie`, and a stat's `defaults`, `colour` `{ mode: 'fixed', token }`
(T28-004; rule `board.fields.colour.invalid`). **v43** (#423) gives `defaults` and `set` of every kind that takes fields
`mappings` (T28-005). **v44** (#422) gives the `set` of a `stat`, `gauge`, `bullet`, `bargauge` and `table` `thresholds`, and the thresholds of the first four `mode` (T28-003). **v45** (#422) gives a `bargauge`'s `defaults` `colour` too, and its colours the mode `value` (T28-004). Later parts add their keys, each a version.

**Kinds without fields.** The other data kinds take no `vis.fields`. They MUST refuse it, as the widgets do
(`board.json.unknownKey`), and MUST NOT ignore it: the editor offers no Overrides section there, and a change of kind to one
holds the settings back and says so (§4.2). What applies to all of such a panel is the panel's own (`vis.unit`, `legendFormat`, the options).

| Kind | Why |
|---|---|
| `stateTimeline` | a category is a raw value, over all rows, with one colour and one legend text. A unit per row would give one category two texts, and decimals would give two categories the same text. A state's text is its mapping's (T21-011) |
| `histogram` | the series share one axis of bins, and what is counted is whole numbers: there is no value of one series to format |
| `auto` | the kind that is drawn follows the answer. A line's settings would be ignored without a word where a stat or a heatmap is drawn. Choosing the kind gives them |
| `bars` | the bars are stacked on one axis, so they have one unit. A `line` with `drawStyle: bars` takes every property of a line |
| `heatmap` | a cell is a count of all series: it is of no one field |
| `geomap` | the marks have one unit and are named by `legendFormat`; nothing has asked for more |
| `logs` | lines have no fields |

A kind gets fields when there is a use for them, as a version of its own.

`additionalProperties: false` at every level. Identity upcast
([T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); an older server refuses
`vis.fields` with `board.json.unknownKey`, shown as "This server does not support field overrides yet" (`style`: "… a style per series yet").
Rules, after `vis.options`:

| Condition | Pointer | Key |
|---|---|---|
| `fields` on a widget kind (v31: any kind but `line` and `stat`; v36: and `table`; v39: and `gauge`, `bullet`, `bargauge`, `barchart`, `pie`) | `…/vis/fields` | `board.json.unknownKey` |
| a matcher's `by` outside name, regex, type, query; its member absent; a member other than its by's | `…/match/by`; `…/match`; `…/match/<m>` | `board.fields.match.invalid`; the same; `board.json.unknownKey` |
| `name` 0 or > 256 code points; `type` or `ref` unlisted | `…/match/<m>` | `board.fields.match.invalid` |
| `axisPlacement` not left, right, hidden; on a stat | the member | `board.fields.axisPlacement.invalid`; `board.json.unknownKey` |
| `defaults.min`/`max` on a stat (home `options.min`/`max`) | the member | `board.json.unknownKey` |
| `noValue` > 64; `displayName` 0 or > 256 code points | the member | `board.fields.noValue.invalid`, `board.fields.displayName.invalid` |
| a property that the kind does not take (`FIELD_KIND_PROPS`) | the member | `board.json.unknownKey` |
| `set.unit` | `…/set/unit…` | `vis.unit`'s rules and keys; a date unit is `board.unit.id.invalid` on any kind but `table` |
| `style` on a stat or in `defaults`; a key in it that is not of `LineStyleOptions` | the member | `board.json.unknownKey` |
| `style` without a key | `…/set/style` | `board.fields.style.invalid` |
| a `style` key its T27 §6 rule refuses; a key that needs another needs it in the same `style` | `…/set/style/<key>` | `board.options.<key>.invalid` |
| > 32 overrides; an override with 0 or > 24 properties | `…/fields/overrides`, `…/overrides/<i>/set` | `board.fields.overrides.count`, `board.fields.set.count` |
| a regex that fails either engine, or > 200 chars | `…/match/pattern` | `board.fields.regex.invalid` |
| decimals not an integer 0–10; min ≥ max; \|v\| > 1e15 | the member | `board.fields.<key>.invalid` |
| a mode or token that the kind doesn't take | `…/colour/mode`, `…/colour/token` | `board.fields.colour.invalid` |
| `fixed` without a token; `value` with one | `…/colour/token` | `board.json.required`; `board.json.unknownKey` |
| > 32 mappings | `…/mappings` | `board.fields.mappings.count` |
| a match whose `kind` is unlisted, its member absent or another kind's there; a range with no bound, two for one side or low ≥ high; \|v\| > 1e15; a pattern outside the subset; a match text > 256 | `…/mappings/<i>/match` | `board.fields.mappings.invalid` |
| a text that is empty, blank or > 64 | `…/mappings/<i>/text` | the same |
| a colour's role, state or index unlisted, or a member of the other role; neither text nor colour | `…/mappings/<i>/colour` | the same |
| > 8 links; a url > 2 048 or with a refused scheme after removing templates | `…/links/<i>` | `board.fields.links.invalid` |
| percent thresholds with a step outside 0–100 | `…/thresholds/steps/<i>/value` | `board.thresholds.value.invalid` |
| a `mode` other than `percent`; one on a kind without limits | `…/thresholds/mode` | `board.thresholds.mode.invalid`; `board.json.unknownKey` |
| the rest of a field's `thresholds` | under `…/set/thresholds` | `vis.thresholds`' rules and keys |

## 7. Performance budget

| Scenario | Budget | Gate |
|---|---|---|
| Resolve 1 000 fields × 32 overrides (4 regex, 2 value) | ≤ 2 ms main thread, regex compiled once per spec | `bench:field-resolve` |
| Mappings on a 10⁵-cell table page | ≤ 4 ms in the table worker | `bench:field-resolve` |
| Colouring of 1 000 series × 100k by value or thresholds (T30) | no extra upload; ≤ +5 % frame on T1 and T2 | `bench:frame-line-1e8` |

## 8. Security, tenancy & RBAC

Mapping text and link titles are plain canvas or DOM text (T02-019, T18-013). Link URLs pass T18-011 at
validation and again after substitution; substituted values are encoded, never parsed as a scheme. Links
open with `noopener`. Field config carries no tenant data.

## 9. Failure modes & degradation

A regex that compiles in one engine only is refused at validation. A value matcher whose reduction is
not finite matches nothing. An import note never blocks the import. A resolved style the engine cannot
draw is a defect (T27-010).

## 10. Testing

| Id | File (gate) | Assertion |
|---|---|---|
| F1 | `vis/fields.test.ts` (`unit:field-config`) | Precedence: `vis.unit` bytes, override name `rx` unit bits → `rx` bits, others bytes; two overrides on one field: the later wins per property, `style` merges per key; regex `^p9[59]$` matches `p95`, `p99`, not `p950`; query `B`; type `string`; value `last gt 90` flips when the last value drops to 80 in the next run |
| F2 | same | Decimals 2: 1 234 → `1.23k`, 0.5 → `0.50`, a zero time `0.00 s`; noValue "n/a" on an all-NaN stat; min/max of two fields on one axis → least and greatest (a hidden field's included) |
| F3 | `vis/mappings.test.ts` (`unit:value-mappings`) | First match wins, whole; `gte 0, lt 10` excludes 10, `lte` includes it; open ranges; null, NaN and ±∞ match nothing; 0.5 is neither 0 nor 1; every state and a series colour over every state by thresholds; texts by value, text, pattern and empty, once each (`vis/table/textMappings.test.ts`); on panels one text on every surface, states that count, the verdict (`boards/mappedPanels.test.tsx`) |
| F4 | `golden:field-mappings`, `golden:greyscale` | A stat grid, a gauge, a bar gauge and a table with mappings in both themes; a mapped state keeps its glyph; `e2e:field-mappings` |
| F4b | `vis/thresholds.test.ts` (`unit:steps-in-force`), `boards/fieldThresholds.test.tsx` (`unit:field-thresholds`), `boards/fieldJudges.test.ts` (`unit:field-judges`) | Every whole percent of 0..1, 0..100, 0..200, 0..500 and −50..50 at its own value, above and below; own limits, the unit's, none known, min over max; a field's own over the panel's on every kind, the same length as without; a panel in percent equals the one with values |
| F5 | `fields.parity` (`unit:field-format-parity`) | `api/fixtures/field-config/*.json`: TS `formatField`, `resolveFields` and `textLooks` (`mappings.json`) = Rust `dash-fieldcfg` byte for byte |
| F6 | `boards/spec.test.ts` + Go (`unit:board-spec-fields`) | `vN-fields.json` round-trips with one hash; every §6 row; the previous version upcasts unchanged |
| F7 | `import/fieldConfig.test.ts` (`unit:import-fields`) | The import corpus fixture: every §4.3 row converts and its note is listed in order; `#73BF69` → `ok` with a note; a `javascript:` link removed with a note; T21's `import-null-mapping.json` keeps its text and Unknown |
| F8 | `vis/links.test.ts` (`unit:data-links`); `e2e:panel-data-links` | `${__field.labels.pod}` with `a b/c` encodes to `a%20b%2Fc`; a template producing `data:` is not offered; the pinned tooltip shows the link |
| F9 | `e2e:panel-fields-editor`, `golden:panel-fields-editor` | Keyboard only: add an override by regex, set unit and colour, see "matches 2"; reorder with `Alt+↑`; the preview and saved spec match; both themes |
| F10 | `bench:field-resolve` | §7 rows |

## 11. Rollout

Filed with this design, in build order:

| # | Issue | Depends | IDs | Tests |
|---|---|---|---|---|
| F-1 (#421) | Field config model, board spec v31 on `line` and `stat`: defaults, overrides by name, regex, type and query; per-field unit, decimals, min/max, no-value text, display name and axis placement (ADR-0071) | #405 | VIZ-140, VIZ-057 | F1, F2, F5, F6 |
| F-1c (#565) | Panel editor Overrides section for F-1's properties on `line` and `stat`; Canvas 2D stacks per axis | F-1 | VIZ-140, VIZ-144 (first part) | F9 |
| F-1b (#565) | Part B: a line's override `style` drawn per series by every renderer, board spec v34 (ADR-0090). Part C: gauge, bullet, bar gauge, bar chart and pie, v39. Part D was the table's columns, F-1d; the remaining kinds take no fields (§6) | F-1 | VIZ-140, VIZ-057 | F1, F6 |
| F-1d (#888) | A table's columns: name, unit, dates, decimals, no-value text, board spec v36; set from the column's header, the Columns list and the Overrides section (it was part D of F-1b) | F-1c | VIZ-140, VIZ-144, VIZ-057, VIZ-060 | F1, F6, F7, `e2e:table-columns` |
| F-2 (#422) | Thresholds per field and in percent, board spec v44; a bar gauge coloured by value, v45 | F-1 | VIZ-057, VIZ-067 | F1, F4 |
| F-3 (#423) | Value, range, text and regex mappings with text and colour, board spec v43 (ADR-0096); then their editor, then the import | F-1 | VIZ-141 | F3, F4, F5, F6 |
| F-4 (#425) | Value matcher and hide-from | F-1 | VIZ-140 | F1 |
| F-5 (#426) | Data links | F-1 | VIZ-143 | F8 |
| F-6 (#427) | Panel editor Fields section, complete (colour, mappings, links, `Alt+↑/↓`) | F-1c (grows with each) | VIZ-144 | F9 |
| F-7 (#428) | Field-level import conversion with disclosed notes | F-1 to F-5, #411 | VIZ-142, VIZ-060 | F7 |

## 12. Alternatives considered

Rejected: per-kind mapping lists (one list for every kind keeps T02-018's single implementation); hex
colours in the spec (tokens only, T02-004); overrides that replace `vis.unit` storage (T22-015 stays the
panel default); matching on override-set names (cycles).

## 13. Open questions

None. Conventional choices taken: Table 5-10 overrides and value mappings move to M-UI1 (owner direction
2026-11-29: metrics charts first); data links stay M-UI5; imported colours snap to the nearest token.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-29 | #158: first version |
| 1.1-rc | 2026-12-02 | #421 (F-1): T28-002 normalised names, label text, the portable regex subset R1 to R7 and linear matching; T28-003 rating per producing ref, `1.20k`, the zero time `0.00 s`; §5 types per part; §6 field-config versions (v31) and the F-1 rows; §11 F-1b; ADR-0071 |
| 1.3-rc | 2026-12-27 | #888: T28-009 the ranks of the notes; §4.3 thresholds (colours to states, the edge of a falling state), `short` → `count`, `bits` → `bitsIEC` |
| 1.2-rc | 2026-12-26 | #565: §4.2 the first part of the editor (Overrides: drafts, undo, focus, narrow column); §11 F-1c, and F-6 completes it |
| 1.4-rc | 2026-12-26 | #565 part B: §4.2 the Style property and parts held over a change of kind; T28-001 `nulls` brings its span; §5, §6 `style` (v34) and its rules; §11 F-1b by part; ADR-0090 |
| 1.5-rc | 2026-12-27 | #888: a table's columns are fields (v36): T28-002 the names a column has, T28-003 date units, T28-006 the header alone; §4.2 names and formats set at the column; §6 `FIELD_KIND_PROPS`; §11 F-1d, from #565's part D |
| 1.6-rc | 2026-12-28 | #565 part C: gauge, bullet, bar gauge, bar chart and pie (v39): T28-001 an override sets what its kind takes; T28-003 one unit per shared axis, a tile's own scale, where the panel's thresholds, target and limits apply; T28-006 a renamed mark keeps key, place and colour; §4.2 and §6 |
| 1.7-rc | 2026-12-28 | #565: §6 the kinds without fields, and why; §11 F-1b ends with part C, as F-1d has the table |
| 1.8-rc | 2026-12-28 | #888 part D1: §4.3 the style of single series |
| 1.9-rc | 2026-12-28 | #888 part D4: T28-004 `fixed` with the series tokens alone, a state wins; §4.2 the swatches, in the editor and in the legend; §4.3 colours by hue; §6 v42, the field-colour version; #422 keeps schemes, thresholds and percent |
| 1.10-rc | 2026-12-28 | #423 part A: §4.3 a stat with one step, and percent steps as a person writes them |
| 1.11-rc | 2026-12-29 | #888: T28-004 the others settle round a chosen colour; §4.3 colours of a file that are one of ours are told apart (ADR-0095) |
| 1.12-rc | 2026-12-29 | #888: T28-009, §4.3 a colour for a name that no series of the panel can have takes none of ours |
| 1.13-rc | 2026-12-29 | #423 part B1: T28-005 rewritten: kinds of match, what is never matched, what wins over what, the panel's verdict, the exception to "refuse, never ignore"; no icon, pattern groups, true or false; the conflict row goes; §6 v43 and its rules; §10 F3, F4; ADR-0096; no pattern takes an empty text, and the defaults' mappings about numbers leave text columns alone |
| 1.14-rc | 2026-12-29 | #423 part B2: §4.3 value mappings of a file, what is lost never leaves its values to a later one; a stat's steps that thresholds can't say as ranges |
| 1.15-rc | 2026-12-29 | #423 part C: §4.2 the editor of value mappings: one field for what matches, the states worst first, the values of now, what it warns about |
| 1.16-rc | 2026-12-29 | #422 part D: T28-003 thresholds of a field's own and in percent, what a percent is of, nothing in force without limits; §4.2 Steps in, the property Thresholds; §4.3 percents stay, an override's and a column's thresholds, what is lost of them, units and limits by all overrides together; §6 v44 and its rules; §10 F4b |
| 1.17-rc | 2026-12-29 | #422 part E: T28-004 the mode `value` of a bar gauge, a bar gauge's default colour, one ramp and no schemes, and what isn't a mode; §4.2 By value; §4.3 the schemes of a file; §5; §6 v45 and its rules |
| 1.18-rc | 2026-12-29 | #883: §4.2 a pie's legend sets its slices' colours too |
