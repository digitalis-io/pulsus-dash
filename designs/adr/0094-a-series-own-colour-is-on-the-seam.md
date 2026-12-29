# ADR-0094: A series' own colour is on the chart seam; amends 0090

| | |
|---|---|
| **Status** | Accepted (on merge of #888 part D4); amended by [ADR-0095](0095-the-series-of-one-chart-are-told-apart.md) |
| **Amends** | [ADR-0090](0090-a-line-style-per-series.md) decision 1: `SeriesStyle` is `{ axis?, own?, colour? }` |
| **Source** | #888 part D4 (T28-004 `fixed`) |
| **See** | [T28](../technical/T28-field-configuration-and-import.md) T28-004; [T02](../technical/T02-vis-engine.md) T02-004, T02-005; [08](../product/08-visual-language.md) VL-002, VL-003 |

## Context

A series' colour was a function of its labels and key, which every renderer, the legend, the tooltip and the Inspector worked out for
themselves. Now a person can choose one of the eight series colours for a series of one panel. All of those must agree, and changing a colour
must not cost what changing the data costs.

## Decision

1. **The colour is on `SeriesStyle`**, an index 0 to 7, beside the axis and the whole style. It isn't in the data: a new colour is a new spec, and no
   samples are uploaded.
2. **One reader on each side.** `seriesColourOf(spec, series)` in the client and `SeriesColours::of(meta)` in the engine: the given colour, else the
   level's, else the key's. The engine reads the map once as it parses the spec; the groups' specs and the pick's snapshot share it.
3. **A colour makes no style.** It is outside `own`, so a series with only a colour stays in its side's group, keeps the panel's style,
   and the draw list is the one of before but for its colour slots.
4. **Series tokens only.** An index can't name a state or a hex value. What a state colours stays the state's.
5. **Marks carry their own** (`Mark.colourIndex`), as a pie's slices already did.

## Consequences

- A panel without a chosen colour sends the spec it sent before, byte for byte.
- A colour holds in its panel. Another panel, Explore and a rule's page show the series' own.
- The renderers' caches are keyed by what they draw, the baked colours included, so none needed another key.

## Alternatives considered

| Alternative | Why not |
|---|---|
| On the series of the data | A colour would be a new data object: the samples would be uploaded again, and the hover lost |
| In `own` | Every coloured series would be a group with passes of its own, and would need a whole style |
| A map beside `seriesStyle` | Two maps by the same key, to be kept through isolation, forced colours and the merge of a panel's queries |
