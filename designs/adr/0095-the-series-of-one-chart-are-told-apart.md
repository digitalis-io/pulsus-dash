# ADR-0095: The series of one chart are told apart by colour; amends 0094

| | |
|---|---|
| **Status** | Accepted (on merge of #888, distinct colours) |
| **Amends** | [ADR-0094](0094-a-series-own-colour-is-on-the-seam.md) decision 1 and its first consequence: the colour on the seam is a chosen one or a settled one |
| **Source** | #888, owner decision 2026-12-28: no two series of one chart look alike by accident while there are at most eight |
| **See** | [T02](../technical/T02-vis-engine.md) T02-005; [T22](../technical/T22-value-categorical-and-table-panels.md) T22-004; [T28](../technical/T28-field-configuration-and-import.md) T28-004, T28-009; [08](../product/08-visual-language.md) VL-002 |

## Context

A series' colour came from its key alone, modulo eight. Of six series, two or more share a colour in about nine charts of ten. A pie told its
parts apart already (T22-004); nothing else did.

## Decision

1. **One pure function settles the colours of one chart** (`settleColours`): the chosen colours and the levels' stay, alike or not. Of the other
   series, sorted by key, the first ones that the colours left can tell apart are settled: each keeps its usual colour where that is free,
   and the rest of them take the next free one after theirs. A series past those has its usual colour.
2. **The set decides, nothing else.** Not a value, a state, a rank, the order of the answer, the panel's size, the legend or the view. A mark in its state's
   colour keeps its place among the others, so a value that crosses a threshold recolours no other mark.
3. **The client settles, the seam carries it.** A line has it in `SeriesStyle.colour`, bars over time in `colours`, the other kinds on their marks. The
   engine doesn't change. Only what differs from the usual colour is written, by key in order.
4. **The time shown decides for a store-backed line.** A series that only the span held around it has goes round the colours of those shown.
5. **A stat settles within its five calm colours,** after its plan, since the title takes part, so up to five tiles are told apart. A level has no colour of its own there.
6. **Never stored.** The picker reads the field configuration, so a settled colour is Automatic.
7. **An import does the same for the colours of a file** that are one of ours (T28-009), but never lets a trouble read as less, nor a harmless
   colour as trouble. The worst in the source keeps a colour of ours that reads as trouble, else the first in the file; so a yellow gives way to an orange, and it never becomes coral.
   Where that leaves no colour free, they share one. A colour for a name that surely no series of the panel can have, left over from an old query, doesn't take
   part and isn't carried over; one that a series might have does, since losing it is worse than sharing.
8. **Colours go with their data.** While a refresh's answer with another set of series waits for the board's others, a spec that differs only in what it says of
   single series waits with it, in the chart. With the same set it goes at once, so a colour that a person picks shows without a wait. A
   spec that only moves colours is no change of the layout, so the hover stays.

## Consequences

- A chart in which nothing clashes sends the spec it sent before, byte for byte. A refresh with the same series sends an equal spec, so nothing is uploaded
  and the chart glides.
- The same series can have another colour in another chart, where another series has its usual one. It has its usual one in most.
- A series that appears or goes, a zoom to a time that has other series among them, can move the colour of one that clashes with it.
- Past eight series colours repeat, as before.

## Alternatives considered

| Alternative | Why not |
|---|---|
| By rank or by order of the answer | A refresh would recolour the chart |
| Remember the colours of a mounted chart | Two people, or one after a reload, would see different colours for the same series |
| In the engine | A second copy of the rule, and the legend and Canvas 2D need the answer anyway |
| Settle over every series, however many | Where the colours don't last, the first of them by key would not be told apart |
| More than eight colours | They can't be told apart under colour blindness (VL-002) |
