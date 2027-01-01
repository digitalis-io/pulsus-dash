# The query pages

**Query** has three pages: metrics (PromQL), logs (LogQL) and traces (TraceQL). This page says what is the same on all three. What is particular to each is in
[Query: PromQL](explore-metrics.md), [Query: LogQL](explore-logs.md) and [Traces](query-traces.md). How they are built: [the frame of the query pages](../client/query-frame.md).

## From one page to another

**Metrics | Logs | Traces** stand at the top of each page, in place of its title. Press one to go there. The time range and the refresh go along; the query that ran stays behind with its board's filters, and the browser's Back brings both back; text that you typed and didn't run is not kept. Pressing the page that you are on changes nothing. In a narrow window only the
signs of the three are there. The menu at the left has the same three.

## What you can do

The buttons stand in the same order on each page:

| Button | What it does |
|---|---|
| **↶ Undo** | Takes back the last change of the query, pressed or typed. `Ctrl+Z` does too, and `Ctrl+Shift+Z` does it again |
| **⌃ Fold** | Metrics: leaves only the heads of the columns. In a narrow window logs have **Fields** in this place |
| **Clear** | Begins anew. Undo brings the query back |
| **Saved** | Your saved queries and the shared ones. Metrics and logs |
| **Save** | Keeps the query under a name. On metrics a menu: also an alert, a board, the link |

A pale button has nothing to do at the moment.

## The columns

So far on metrics. **Metrics**, **Labels**, **Values** and **Functions** stand beside each other. Press in any order: what you press goes into the query, a second press takes it out.

- **Make room for the chart.** Press **⌃** or the key `\`. Each head stays, with what is chosen in it: *Labels by route*, *Values service is checkout*. Press a head to open the columns and go there, or `\` again. Point at a head to read all of
  it. When you type into the search, the columns open, so that you see what is found.
- **Other widths.** Drag the edge between two columns, or the one below them; a double click gives the usual size.
- This browser remembers the sizes, and whether the columns are folded. A link doesn't carry them.
- **Filters that came from a board** stand between the search and the columns, also when these are folded. × takes one out.
- **On a phone** the four heads are tabs, and one column shows at a time.

## Keys

| Key | What it does |
|---|---|
| `/` | Goes to the search |
| `\` | Folds the columns, and opens them again. The focus stays with the column it was in |
| Arrows | Through a column, and on to the next one |
| `Esc` | Empties the search |
| `Ctrl+Z`, `Ctrl+Shift+Z` | Undo, and again |

In a text field these are what you type. More keys are in the guide of each page.

Requirements: [SRF-093](../../designs/product/04-surfaces.md#srf-093--the-query-pages-work-alike).
