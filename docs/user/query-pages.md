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
| **Clear** | Begins anew. Undo brings the query back |
| **Saved** | Your saved queries and the shared ones, each page its own |
| **Save** | Keeps the query under a name. Metrics and logs |
| **Create alert** | Opens a new alert rule with the query. Metrics and logs |
| **Share** | A link to what you see, with the time fixed if you like |
| **Run** | Runs what you typed into the text. It is blue when that is another query than the one that shows, and pale otherwise |

A pale button has nothing to do at the moment. To read the same query again press **Refresh now** in the header.

## The page

It is built as a board is:

- **On top** is what you ask, in controls, with the buttons at the right, and below it the same as text.
- **At the left** are the lists to choose from: metrics, labels and values; the fields of the log lines; the services of the traces, or the values of another attribute. What you press goes into the query, a second press takes it out.
- **At the right** is the chart, and below it the results.

**The head of a list** says how many there are. When your query has narrowed them it says of how many, such as *17 of 40*. If you came by a link the page can't know that, and says the number alone.

**Search in a list:** press the glass in its head and type. `Esc` closes the search again.

**Fold a list** on metrics with the arrow in its head, or all of them with the key `\`. This browser remembers it.

**Filters that came from a board** stand over the query. × takes one out.

**In a narrow window or on a phone** the lists come from the bottom: press the button with their name, such as **Fields**, before the others.

## Keys

| Key | What it does |
|---|---|
| `/` | Goes to the search |
| `\` | Metrics: folds the lists, and opens them again |
| Arrows | Through a list; on metrics on to the next one |
| `Esc` | In a list's search: closes it |
| `Ctrl+Z`, `Ctrl+Shift+Z` | Undo, and again |

In a text field these are what you type. More keys are in the guide of each page.

Requirements: [SRF-093](../../designs/product/04-surfaces.md#srf-093--the-query-pages-work-alike).
