# ADR-0097: A stat grid steps down to a wall of cells; amends 0051

| | |
|---|---|
| **Status** | Accepted (on merge of the stat wall, part of #423) |
| **Amends** | [ADR-0051](0051-chart-seam-stat-tiles.md) decision 1 (a stat's `stats` frame has up to 400 tiles, not 64) and decision 3 (the grid's columns) |
| **Source** | #423: imported boards have stats of a hundred series in panels of 200 × 90 px, which drew nothing |
| **See** | [T22](../technical/T22-value-categorical-and-table-panels.md) T22-004, T22-006, T22-023; VIZ-067, VIZ-102 |

## Context

A stat of several series laid its tiles out in ⌈√n⌉ columns, whatever the panel's shape. Eight series in a panel 500 px wide and
57 px high had three rows of 16 px, and a hundred had tiles of 10 × 1 px: too small to draw, so the panel was blank. Under the tiles,
notices took what height there was. The cap of 64 left out series that a cell a few pixels wide would show.

## Decision

1. **Three steps.** `statLayout(spec, tiles, w, h)` takes the first that has room: name over value, the value alone, a **wall** of
   cells, one for each series. For a step it keeps the panel's orientation or ⌈√n⌉ columns if they have room, else takes the columns
   with the largest values; a frame under 90 px high is one row where the values and a problem's glyph have room. The wall fits any frame, so a stat with an answer always draws.
2. **The size and the configuration decide.** The layout is a pure function of the frame, the number of tiles and what is configured: the units and
   decimals, which reserve a value's width; the longest mapped text; whether there can be states, which reserves a glyph's (`StatSpec.states`); in name mode, the names. It reads no value and no
   state, so no refresh moves a tile, and nothing before it, so nothing flips. A value longer than its unit's usual is written shorter instead, never as another number or as zero.
   The canvas and the buttons over it call the same function.
3. **A cell is a tile.** Its button, readout, keys, selection and Inspector target are the tile's. A problem has its glyph, in a cell under
   11 px a mark after the glyph's form, under 6 px a dot. There, which problem it is, is an exception to VIZ-067 on the canvas: a form of 2 px can't be told; the header's tag and counts, the buttons' names and the table say the states in words.
   A cell with a value but no colour of its own (`none`) is a neutral of 3:1, one without a value hollow.
4. **Up to 400 tiles**, for a stat only. Over that, the smallest and largest value and then every problem, the worst first, go before the rest.
5. **Notes make way.** That several series are a grid isn't said: it is seen. Coverage and a failed comparison are one line under the tiles; in a
   body under 120 px high or 240 px wide they are a sign in the header, with the warnings in full. The body's size decides, which the line doesn't change.

## Consequences

- A stat of 65 to 400 series draws each of them, in a large panel too, with the text that has room.
- The width of a text is estimated by its characters: the DOM layer has no canvas. A wrong estimate shortens a value, or makes its tile a cell.
- Room is reserved that the values of the moment may not need: "5" stands in a tile wide enough for "88.8k".
- The GPU engine (#69) needs no mark for the wall beyond the tile's fill and glyph.

## Alternatives considered

- **Scrolling tiles.** A problem below the fold isn't seen, and a wall screen has nobody to scroll.
- **Keeping 64 and saying how many are missing.** In the small panels there was no room for the sentence either.
- **Hysteresis against flipping.** The same board at the same size would look different on two screens.
