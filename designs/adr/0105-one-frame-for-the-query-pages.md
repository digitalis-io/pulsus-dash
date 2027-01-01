# ADR-0105: One frame for the query pages, with the text as the only model

| | |
|---|---|
| **Status** | Proposed (2027-01-01), amended the same day: boards are the standard, so the frame is built of their parts, with the lists at the left. All three pages are in it |
| **Applies** | [ADR-0018](0018-query-language-modules.md), [ADR-0021](0021-query-planning-is-server-side.md), [ADR-0103](0103-lists-of-any-size-stay-on-the-server.md) |
| **See** | [04](../product/04-surfaces.md) SRF-093; [T09](../technical/T09-query-editors.md) §4.12 |

## Context

Metrics, logs and traces were built one after the other, and each found a way of its own to begin, to filter, to say "not", to search and to group. Who knew one page had to learn the next one, and logs could be counted only by
writing their language. People liked the page of metrics best: four lists beside each other, in any order, over the text that they write.

## Decision

1. **One frame for all three,** built as a board is: what is asked with the actions, the text, lists at the left, the chart over the results at the right. It knows no language. A page gives it what stands in each part.
2. **The text stays the only model** (T09-018, T09-020, T09-024). A column is a reading of it, a press an edit of it. What a column can't show stays in the text as it is written.
3. **No common query** lies between the three languages. What is alike is what a person sees and does; reading and changing stay with each language's module.
4. **What is alike is one piece of code:** the switch, the actions, the lists with their heads, search, folding and keys, the sheet of a narrow window. A page can't put them in another order.
5. **Nothing is drawn twice.** Sections, panels, chips, the row of actions and the field of the query are parts of the kit, which boards use too. A page has no style of its own for them, and a check in the build says so.

## Consequences

- A change of the frame is a change of three pages, and runs the tests of all three.
- Each page is a chunk of its own; what they share is loaded once.
- A change of a part of the kit changes boards and query pages together, and runs the goldens of both.
- Lists at the left leave the chart its height. They have less width than columns had, so long names give way in their middle.
- Lists at the left had been refused once: a tree hides that a label comes before its value, and functions had no room there. Neither counts any more: metrics have labels and values as lists of their own, with the functions a press away, and on logs the fields are such a tree on purpose.

## Alternatives considered

| Option | Rejected because |
|---|---|
| One model for three languages that prints the text | It loses what is typed by hand, comments and order; T09-020 withdrew that once |
| The same look, built three times | It drifts apart again with the first change |
| Four columns over the text, as it was at first | They took the height from the chart, and looked like nothing else in the product |
