# ADR-0096: Mapped texts travel in the field's format, looks on the marks; amends 0071

| | |
|---|---|
| **Status** | Accepted (on merge of #423 part B1) |
| **Amends** | [ADR-0071](0071-field-formats-on-the-chart-seam.md) decision 1: a `FieldFormat` has the field's value mappings too |
| **Source** | #423: value mappings on every kind that takes fields |
| **See** | [T28](../technical/T28-field-configuration-and-import.md) T28-005; [T22](../technical/T22-value-categorical-and-table-panels.md) T22-013, T22-023, T22-025; [T21](../technical/T21-time-and-distribution-panels.md) T21-011; [ADR-0094](0094-a-series-own-colour-is-on-the-seam.md), [ADR-0095](0095-the-series-of-one-chart-are-told-apart.md) |

## Context

A value mapping gives a value a text, a state or a colour. The text shows wherever the value does: in about twenty places, on canvas and in
the DOM, some of them for values that the plan has never seen (the hovered sample of a line). A state is read by more than the drawing: the
panel's chip, the order by the worst, the cap, the issue counts. Two rules for one value would show "DOWN" in one place and call it healthy in another.

## Decision

1. **Texts are in the format.** `FieldFormat` gains `mappings`, absent when there are none, and `formatField` returns the mapped text. Every
   surface that prints a field's value goes through it already, so there is no second list of places. What is no value of the field (a target, a total,
   a scale) is written by `plainFormat`, without them.
2. **States and colours are on the marks.** One function, `mappedMarks`, puts them there, once for each plan: after the colours are settled
   (ADR-0095), before the order by the worst and the cap. A mark says that its look is a mapping's (`mapped`), so that a renderer asks no
   threshold about it. A table has them by cell (`TableModel.looks`), its texts matched once each.
3. **A stat's mapped colour is a member of its own** (`StatTile.mappedColour`). A stat's colours are settled after its plan, from
   `colourIndex`; a mapped one there would move the colours of the tiles beside it.
4. **A line has the texts alone.** Its colour is its identity. Its engine in WebAssembly gets no texts and doesn't change.
5. **The matching is in one place** for numbers (`vis/mappings.ts`, in Rust `dash-fieldcfg`, equal on `format.json`) and in one for texts, where the patterns are (`vis/table/textMappings.ts`, equal to `dash-fieldcfg` on `mappings.json`).
   The server checks a list when it is stored and matches nothing.
   Neither says what a state timeline does with its own list (T21-011).

## Consequences

- A new surface shows mapped texts by using `formatField`; one that writes a number by itself is wrong for units and decimals too.
- Whether a panel has states is no longer whether it has thresholds: `hasStates` says it of a configuration, and what is drawn says it of its marks.
- The seam carries at most 32 mappings for each field that differs, as shared objects. Nothing per sample crosses it.

## Alternatives considered

- **Texts and states resolved per value in the plan, as strings on the marks.** A line's samples and a tooltip's hovered values aren't marks.
- **States by `formatField` as well.** The order, the cap and the chip need them before anything is printed.
