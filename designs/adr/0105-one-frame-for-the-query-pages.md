# ADR-0105: One frame for the query pages, with the text as the only model

| | |
|---|---|
| **Status** | Proposed (2027-01-01); metrics are in the frame, logs and traces follow. All three have the switch and the order of actions |
| **Applies** | [ADR-0018](0018-query-language-modules.md), [ADR-0021](0021-query-planning-is-server-side.md), [ADR-0103](0103-lists-of-any-size-stay-on-the-server.md) |
| **See** | [04](../product/04-surfaces.md) SRF-093; [T09](../technical/T09-query-editors.md) §4.12 |

## Context

Metrics, logs and traces were built one after the other, and each found a way of its own to begin, to filter, to say "not", to search and to group. Who knew one page had to learn the next one, and logs could be counted only by
writing their language. People liked the page of metrics best: four lists beside each other, in any order, over the text that they write.

## Decision

1. **One frame for all three:** the search with the actions, four columns (what it is about, labels, values, functions), the text, the result. It knows no language. A page gives it what stands in each part.
2. **The text stays the only model** (T09-018, T09-020, T09-024). A column is a reading of it, a press an edit of it. What a column can't show stays in the text as it is written.
3. **No common query** lies between the three languages. What is alike is what a person sees and does; reading and changing stay with each language's module.
4. **What is alike is one piece of code:** the switch, the actions, the columns with their widths, height, folding, keys and tabs. A page can't put them in another order.

## Consequences

- A change of the frame is a change of three pages, and runs the tests of all three.
- Each page is a chunk of its own; what they share is loaded once.
- The columns take height from the result, so they can be folded to their heads.
- The columns may be drawn by another part of the page than the one that holds the text and the result: they find the frame through a context.

## Alternatives considered

| Option | Rejected because |
|---|---|
| One model for three languages that prints the text | It loses what is typed by hand, comments and order; T09-020 withdrew that once |
| The same look, built three times | It drifts apart again with the first change |
| A list at the left for logs and traces | No room for functions, and the order label, then value, is hidden in a tree |
