# Query: PromQL

**Query › PromQL** draws metrics as charts. You choose what you want to see from lists, and the page writes the query for you; you can also type it. The tenant
in the address chooses the data source, and the time range, the auto-refresh interval and **Refresh now** in the header apply here as on boards. How the page is
built is in [The PromQL page](../client/prom-page.md).

## The lists

**Metrics**, **Labels** and **Values** stand at the left, one below the other; **+ Function** over the page opens the list of functions. Each list folds by its arrow, and `\` folds all of them; that, the switch to logs and traces and the buttons are the same [on all query pages](query-pages.md). Use them in any order: each narrows the others, and what is chosen stands on
top of its list. A click on a row is all it takes; the query under the lists shows what it means, and runs at once.

| To | Do |
|---|---|
| Find a metric | Press the glass in the head of **Metrics** and type its name or plain words (`memory free`, `latency`). With one chosen already it looks in all the others too; those that your filters leave out stand below, dim. Those that shared boards use most come first |
| See what kind a metric is | Point at its icon: the type and what it is good for show at once. The chosen metric has its type, unit, series and description under it. **Same family and other metrics** brings the list back |
| See only one service, host, … | Click a label, then a value. A second value adds to the first |
| Leave something out | **Not** beside the value |
| Take a filter off | Click it on top of **Values**, or × beside its label |
| See the values of all labels again | × in the head of **Values**, beside the label's name |
| Only what has a label, or lacks it | Click the label, then **Is there** or **Is missing** above its values |
| One line for each … | **Group by** beside the label |
| A rate, a sum, the highest, a percentile | **+ Function**, then the function. × on it over the page takes it out |
| Only values that begin, end or are like this | Click the label, then **Pattern** above its values. Or search in **Values** and choose **All with “…”** |
| Find any of these | The search over the page looks in metrics, labels, values and functions at once (`/` goes there) |
| Take something back | **Undo**, or the browser's Back. **Clear** begins anew |

**Begin where you like.** Choose a value first, and **Metrics** has only those that have it. Choose `rate` first, and only what can have a rate is left. Until there is
a metric the page shows the first ones that fit as small charts to press, and more as you scroll. **Run on … metrics** draws them all, if you want that.

**The type** is what the source says. Many sources call everything a gauge that they know nothing about, so a metric without a description or a unit goes by its name:
`_total` is a counter, `_bucket` a histogram.

**Set for you.** A counter only goes up, so its rate is shown. A histogram is shown as the time that 95 % stay under. These steps
say *set for you* over the page, and × takes each out. Nothing is added up by itself: of many series you see [the highest](#more-series-than-are-shown).

**What a click says.** When a click changes more than it was for, the page says so under the query, with **Undo**: a metric without the label you grouped by, for
example, is no longer grouped by it. Clicks in quick succession are all made, in their order; one that still looks something up ends when you type, press *Clear* or go
back. When a click can't be done, it says why and changes nothing. A function that doesn't fit the metric's type is dim and says what
it needs.

**Queries with two sides**, such as `a / b`, have a choice on top of **Labels**: both sides, left or right. A value that only one side has is marked before you click.

**How many.** The head of a list says how many it has, and of how many when your choices have narrowed it: *17 of 556*. **Values** says what they are of: *of service*, *in kube_pod_info*.

**Long names** are cut in the middle, so that two of them don’t look the same. Point at one to read all of it; the metric you chose shows whole.

**Small charts.** Beside each metric, and on the charts to start from, a line in the colour of its type shows how it went over the time range, at most the last 24 hours of it, with the filters you chose. A
counter is drawn as its rate and a histogram as how many were measured each second, both added up over all series; anything else as the average. The line goes from the lowest value to the highest: it
shows the shape, not the size. A value that never changes is a flat line in the middle, and one that is always zero a line at the bottom. Point at it to read how many series the metric has and what is drawn. An empty place means that there is no chart, and says why: a metric with over 3,000 series has none, for
example. The charts are read for what you see, a moment after you stop scrolling, and again after five minutes; a refresh leaves them as they are.

**Numbers.** Beside a label stands its number of values; beside a value its series on the metric, or before there is a metric the
metrics that have it. Numbers of the time range shown, at most its last 24 hours.

### The functions of the query

What the query does stands over the page, in the order in which it works. Each function has its values beside it: click one to change it, or type over a number and press Enter.

| Function | What can be changed |
|---|---|
| `rate`, `irate` | The time it looks at (**auto** suits the chart), and whether it is per second, minute or hour |
| `increase`, `max_over_time`, … | The time. Of something already worked out also how often it looks |
| `sum`, `avg`, … | **By** some labels, or by **All but** some. `le`, the limit of a histogram's buckets, is one of them, but under a percentile, which always needs it |
| `topk`, `bottomk` | How many, and whether of all or of each value of a label. The highest of each are chosen anew at each moment |
| `>`, `<`, … | The number, and whether to show **only these** or 1 and 0 |
| `offset`, `@` | How far back; the moment: the start, the end, or one that you type |
| `label_replace`, `label_join` | From which label, which part of it, and the new name. The form shows what a value of yours gives. A pattern that only the database can read has no example |

- The arrows move a function earlier or later (`Alt+↑`, `Alt+↓`). A dim arrow says why it can't: a rate, for one, comes before anything else.
- **After** beside *sum*, *max* and the like puts one more round what is added up already: the highest of the sums.
- × takes a function out.

**Of a histogram** you can have the percentile, the average (`_sum / _count`), the share that stays under one of its own limits (`_bucket / _count`) or how many there are (`_count`).

**The change since a day ago** (`/ offset`) compares each line with itself, in %. Click `1d` for another time.

### Two metrics

Choose what you want under **Two metrics**, such as *in % of another metric*, then the other metric. If there is nothing to decide, the query is there at once. Otherwise the page shows first:

- **Its filters.** Those of the first metric go along where the other one has the label; untick what doesn't belong there. To see what share of all something is, choose the same metric *without* that filter.
- **How many series have a partner**, and by which labels they are paired: *612 of 683 series have a partner. The other 71 don’t show.* The same stands in its row afterwards.
- **When the query already has several metrics**, or makes one of the labels itself, the page can't know how many lines have a partner, and says so.
- **Several on both sides** can't be compared one by one. The page offers to add up both sides by the labels that they share.

Where nothing fits it says so, and **Add** can't be pressed.

### A label of another metric

A metric often lacks a label that another one has, such as the version that runs or the machine a pod is on. **Labels** offers these under **By joining another metric**, with the metric they come from.
Click one to bring it over, or **Group by** to have a line for each of its values. Where some series have no partner, the row says how many have: point at it for the rest.

Only metrics whose name ends in `_info` are offered. For any other, choose `group_left` under **Two metrics** and type its name. A label with several values for one series can't be brought; if your filters
make it one, the other metric is filtered too, and the page says so before.

The values stay as they are: only the label comes over, whatever the other metric measures.

### Several queries in one chart

Press **+ Add query** at the end of the query. Under the first query, **A**, comes an empty one, **B**: choose a metric for it, or type. Any query may be about anything.

- **You work on one query at a time**, the one whose letter is filled. The lists, the functions and the text field are about that one, and its letter stands beside its metric. **Click another query** to work on that; what you typed in the one before runs.
- **The copy sign** makes the same query once more, to change one thing in it.
- **The eye** hides a query and shows it again. A hidden one isn't read, and the others keep their colours.
- **×** takes a query out. The others keep their letters. **Undo** brings it back; *Clear* takes out all of them. Undo beside the search goes through what was done to all queries; `Ctrl+Z` in the text field only through the changes of the query in it.
- **The box beside a metric** is the short way: tick it, and the query you work on is there once more with that metric in place of its own, with the filters, groups and functions that it can have. Untick it to take that query out. On a computer the box shows when you point at the row.
- A query that can't be drawn says why beside its text. The others stay.
- The lines are named by their letter: `A · checkout`. **All labels** has the letter in a column of its own.
- Numbers in another unit stand on an axis on the right. Of more than two units the axis on the right has plain numbers; the table and the tooltip show each in its own. **Stat** has a tile for each line, in its own unit; with over 400 lines a note under them says how many are shown.

Up to six queries fit. A heatmap shows one query only, so it isn't offered here. Alerts on the query you work on show as a badge, not on the chart.

### Beside yesterday, or a limit

Both are under **+ Function**, and change nothing in the text of the query.

- **earlier** (under *Time*) draws the same lines of a day ago, dashed and in the same colours. Click `1d` for another time, such as `7d`. The tooltip has the value of both times. If the lines of then take longer than three seconds, the page says so and has a **Stop** for them alone. Under the query it says when some lines had no data then, or are gone now; those aren't drawn. It works on a line chart, and with every query. For the change in % choose `/ offset`.
- **limit** (under *With a number*) draws a line at a number. It begins at the highest last value on the axis on the left (bars have one axis for all); type over it. The number is as the source has it, so 130000000 for 124 MiB; the line says it in the unit of the axis on the left. It works on lines and bars.

### In a narrow window, and on a phone

**Lists** opens the three lists from the bottom, and so does `Enter` or `↓` in the search. The functions and the search stay over the page.

### Keys

| Key | Does |
|---|---|
| `/` | To the search over all lists |
| `\` | Folds all lists, or opens them again |
| `↓` in a search | Into the list |
| `↑` `↓` `Home` `End` | Through the rows |
| `←` `→` | To the list beside |
| `Enter` | Chooses the metric, takes the label in hand, ticks the value, puts the function on or off |
| `Space` | Groups by a label; adds a metric as another query, or takes that out; the same as Enter elsewhere |
| `G`, `X`, `P`, `Delete` | Group by; Not; a pattern; take it out |
| `Alt+↑`, `Alt+↓` on a function of the query | Earlier, later |
| `Alt+Shift+↑`, `Alt+Shift+↓` | To the query before or after, from anywhere on the page |
| `Alt+Shift+N`, `Alt+Shift+D` | Add a query; the same query once more. In a text field they do nothing where your keyboard writes a sign with them, as on macOS |
| `Tab` in a row | To its buttons, then to the next list |
| `Ctrl+Z`, `Ctrl+Shift+Z` (`⌘` on macOS) | Undo, redo |

### Limits

- **A list begins with its first hundred**; scroll for more, or type: the source is searched, not only what is listed. When a list isn't all there is, it says so and why, such as *The source didn't answer in time*.
- The first time in a while, labels take a few seconds to read. The other lists don't wait for them.
- Of a metric up to 200 values are listed. Before there is one, a label with over 1,000 shows some examples. Type to find any other, three letters or more where there are very many; without a label in hand the search goes through all labels, those that boards use first and those with very many values last. It shows what it finds as it comes, and goes on by itself until the card is full or for about ten seconds; then **Look further** goes on. Before you press a label its values are examples without numbers.
- Filters that only leave something out can't always be looked up before there is a metric. The page says so and shows all metrics; add a filter that says what you want.
- The change since a day ago can't be asked of a query with `or` in it, nor of one that works on lines after choosing some of them, such as `abs(topk(3, x))` or `(x > 3) * 2`. `sum(topk(3, x))` works. Write the others in the text.
- How many series pair is told of the last 24 hours at most.

## Writing a query

The query under the lists is an editor, coloured like them. The lists follow as you type.

- **Completion.** Typing offers metric names (with their type, such as `counter`), label names inside `{…}` and label values after `=`. The suggestions come from the
  data source, over the time range shown. Completion pauses while you compose text with an input method.
- **Running it.** Typed text runs with **Enter**, **Ctrl+Enter** (**⌘+Enter** on macOS) or **Run**, which is blue while the text differs from what
  is drawn and pale otherwise. The same keys run the query again. **Shift+Enter** starts a new line. **Esc** goes to **Run**, or to the button before it.
- **What the lists can't show** stays as you wrote it and runs. It stands among the functions as *Written by hand*, and what is inside it can still be filtered.
- **A bracket missing at the end** is closed with **Close the bracket**.
- **If the editor cannot load**, the query box is plain text with a message to reload; the lists still work. Without query support, queries are drawn over time: a
  single value shows as a flat line, and a text value (a string) cannot be shown and reports the server's error.
- **Create alert** and **Share** (for a link) are beside **Save**, and **Add to a board** is in the head of the chart. One that can’t be pressed says why when you point at it.

The server builds the query it sends: it applies the rate of a bare counter, fills in `$__interval`, `$__rate_interval` and `$__range` (with `$__range_s` and
`$__range_ms`, from the time range), and checks the size.

## Errors

A failed query shows its message under the text, and the previous result stays drawn under it.

- A **syntax error** from PulsusDB underlines the place it reports in the editor. When PulsusDB
  gives no position, the whole query is underlined and the message ends "(position unknown)".
  Editing the query removes the underline.
- **Too broad** (too many series) and **timed out** errors offer **Narrow the time range**, which
  halves the time range around its centre.
- **Busy** ("Too many queries are running for this tenant") is shown only after the query was sent
  again up to three times. That usually takes a few seconds, and longer when the server asks for
  longer waits.
- **Unavailable** ("PulsusDB is unavailable: …"), a network error ("The server could not be
  reached.") and an unknown tenant are shown as such. Try again later, or check the data source.
- A query with a variable (`$name` or `${name}`), such as a board panel's query pasted
  here, fails with "The query failed: no value for variable $name": this page has no variables.
  Replace the variable with a value and run it again.

After you choose another metric, the labels and values of the last one stand there until its own are read. If you press one and they can't be read, the page says so and leaves the query as it is.

## How the result is drawn

With **Auto** selected, the page picks the chart from the query and its result:

| Query or result | Chart |
|---|---|
| Histogram buckets (series with an `le` label of a histogram metric) | Heatmap |
| A bare counter (`http_requests_total`), with the rate applied | Line of its per-second rate |
| A scalar, or an instant query with one series and one value | Stat |
| Anything else | Line |

The menu over the chart reads `Auto (Line)`, `Auto (Heatmap)` and so on, to say what Auto chose.
**Line**, **Bars**, **Heatmap** and **Stat** override it; the choice is kept in the
address. A heatmap needs histogram buckets; bars need few enough distinct timestamps; when they
cannot be drawn the chart area says why. A string result (for example `"hello"`) is shown as text
under every option.

**Bars** of a query with `$__interval` or `$__rate_interval` have longer time steps than its line, so a switch to them runs the query again; what a bar shows is in
[Boards](boards.md#bars-over-time).

### The rate of a bare counter

A counter or histogram bucket that stands alone in the text is drawn as its rate:
`http_requests_total` is sent as `rate(http_requests_total[1m])`, and
`http_request_duration_seconds_bucket` as `sum by (le) (rate(…[1m]))`. **Functions** says so on
top, *set by the server*; × draws the counter as it is. What was sent shows on pointing at the
number of series over the chart.

The rate window is one 15 s scrape longer than the step and holds at least four scrapes: it is
`1m` up to a 45 s step and `step + 15s` above (`75s` at a 1 min step). The step gives about one
point per pixel of the chart's width and is never below 15 s: a 6 h range on a 560 px chart is
30 s. Targets scraped less often than every 15 s may show gaps. Whether a name is a counter or a
histogram comes from the data source's metric types; when they cannot be read, only names ending
in `_total` are rated and a warning says so under **Warnings**.

### Top-k over the range

`topk(k, …)` and `bottomk(k, …)` pick one set of series over the whole time range, as on boards
([Top-k over the range](boards.md#top-k-over-the-range)), when the chart is Auto, a line, bars, a
heatmap or a state timeline. The button over the chart says which are kept, such as **Top 5 by average**; its menu has [how many show](#how-many-series-show) too. Choose **by highest value**, **by 95th percentile** or
**by latest value** to keep others, or **chosen anew at each moment** for what the language itself does: many more lines then come and go. The address keeps the choice (`&rank=max`).
**Top at each moment** without a menu means that they can't be kept for this query; point at it for the reason. Pointing at the number of series shows what was sent to the data source. A stat, bar chart or pie runs the
query as written.

### How many series show

Of a query with more than 50 series the chart and the table show the 50 highest. The button over the chart says so, **Top 50 of 412 by average**, and is where you choose:

| Choice | What shows |
|---|---|
| **Top 10**, **20**, **50**, **100** | the highest over the whole time range |
| **All** | every series, 500 of each query at most; the button then says *500 of 1,200* |
| **Range** | on a line chart: a band from the highest to the lowest value of all series, and their average as the strong line in it. The card beside the pointer, and the table, have the three values |

A series keeps its colour whatever you choose. In **Bars** and **Pie** what is left out is one last part, *Other (402)*, so that the total stays right. With several queries each has a top, or a band, of its own. The address, a saved query and the browser's Back keep the choice, as they keep the kind of chart. A stat, a heatmap and a state timeline have none.

- **Highest** is over the whole time range, so a line doesn't come and go: by average, as the words over the chart say. A stat, bar chart or pie shows the latest value, and goes by that. A query that chooses a top itself is ranked by what its menu says.
- **Add them all up** beside the number puts all series together, not only those that show. It is **Average of all** where a sum would mean nothing, such as for a gauge, a percentile or the highest of some rates, and **Add them up by le** for the buckets of a histogram. It is a function like any other: **Undo** and × take it back.
- **At least 5,000 series**: the data source doesn't give all of them, so it chooses the highest itself. They stay the same until the time range has moved on by a quarter. *Top at each moment* says that it can't even do that: lines may come and go then, and there are more than were asked for in all. A **Range** is of all series even then: the data source works it out itself. **Run**, or another time range, asks the data source anew.
- When the data source refuses the query as too broad, the button stands at the error. Of a query with fewer than 1,000 series the page tries shorter pieces of the time range first, and says so. That can take a minute or more: **Stop** ends it, and nothing more is read until you press **Read again** or **Run**, refresh, or ask for something else. Lines from before stay meanwhile, dimmed, and the page says that they are old.
- A **heatmap**, also one that *Auto* chose, needs all buckets, so nothing is left out. What limits it is what limits one on a board: the data source, and 5 million points.
- **Create alert** takes the query as it is, with all its series, and says so. A panel that you **Add to a board** shows as many series as the page does, as its [setting](boards.md#how-many-series-show). A kind without that setting gets `topk(…)` in its query; of a query that chooses a top itself it shows all lines, and the page says so before. If the data source doesn't give all series, a board can't choose the same lines: a panel then has the highest at each moment.

### What a line is

Point at a line, a bar or a cell of a heatmap: the card beside the pointer is about that one alone. It has

- the **value**, with the line's colour, and the time;
- the **labels**, one in a row: first those that tell this line from the others on the chart, `pod`, `container`, `namespace` and `instance` before the rest, then, paler, those that all lines share. A long `id`, `image`, `name` or `uid` comes last, without its middle. Up to 14 are listed, fewer where the window has no room for them; under them it says how many more there are. **All labels** over the table has them all;
- the query's letter and its metric, when there are several;
- its value at the earlier time, when [the same lines of then](#beside-yesterday-or-a-limit) are drawn;
- **+2 more with this value**, when other lines lie on this one just there. The table, or **↑** and **↓** on the chart, take you to each of them.

The line in hand stands out, has a dot on the crosshair, and its row in the table is lit; a row under the pointer lights its line the same way. Away from every line, by more than about 40 pixels, there is no card, only the crosshair and its time. With the keyboard, Tab to the chart: **←** and **→** go through the times, **↑** and **↓** through the lines. **C** opens the value as text to copy.

## The series table

Beside the chart, one row per series shows what tells it from the others, its value now, its average
and its highest. **All labels**, over the table, opens every series with all its labels in columns, whole and as text that you can
select. What is the same for all stands once above. **Copy series** takes each series on a line, as a query names it, and **Copy as CSV** each label
in a column of its own, with the values.

- The highest value now is on top. **Now**, **Average**, **Highest** and the number of series sort the table;
  the same header again reverses the order.
- Numbers have the unit that the source gives for the metric, or the one its name ends in: `_bytes`, `_seconds` or
  `_ratio`. A moment, such as `process_start_time_seconds`, is a plain number; `time() -` shows how long ago
  it was. After a rate they are for each second (`MiB/s`; `s/s` is seconds of work in each second, so 2 s/s keep two
  processors busy). The chart and its tooltip show the same.
- Choosing a series shows it alone in the chart; the others are dimmed in the table. Choosing it
  again shows all. The choice stays across time changes and refreshes while the result still has
  that series.
- It lists the series that the chart shows. The head says [of how many](#more-series-than-are-shown).

## Alerts on the query

When alert rules cover the query you ran (one of their queries is exactly this one, on this
tenant), the Result toolbar shows their badge, for example **● Firing**, and a
line chart draws them as a board panel does: the firing tint, the alert line and its chip, the lanes
under the plot with ⚠ at each onset, and ⚠ before each problem series in the table. Press the
badge for the list of rules. Nothing is read while you type, and everything is hidden while another
query's run is pending or after it failed. See [alerts in Query](alerting.md#alerts-in-query).

## Add to a board

**Save › Add to a board** puts what you see on a board as a panel. It is there if your role may change boards, and can be chosen once the query runs.

1. Type a part of the board's name, or of the folder it is in, and press **Enter**: the first match is chosen. **↑** and **↓** choose another. Shared and Personal boards are listed.
   For a board that isn't there yet, choose **New board**, give it a name and say which folder it goes into.
2. Change the **Panel title** if you like.
3. Press **Enter**, or **Add**.

A panel holds up to four queries. The dashed lines of an earlier time stay on the page; a limit becomes a threshold of the panel. Hidden queries aren't taken along. The panel's queries keep their letters; E and F become free ones, since a panel has A to D. In several units each query has its own on lines and numbers; bars show plain numbers then. While a query is still being read, *Add to a board* waits. One that has no answer must be hidden or taken out first. **Alert me** is about the query you work on, and begins with the limit as its threshold. The limit is a number of the axis on the left: a query on the other axis, or without an answer, doesn't get it, and *Save* says so.

The page then says where the panel went. **Open** and the board's name takes you there, with the time range you had.

The panel draws the same lines. It keeps the kind of chart, the unit, how a top chooses its lines, and the table as its legend. The label filters over the query become part of the panel's query, so the panel keeps them whatever the board is
filtered by. It goes into the first free place, and nothing else on the board changes, also when somebody else is changing it.

| Message | What to do |
|---|---|
| Board is full | It has 200 panels, or no room. Choose another board |
| Others are changing this board just now | Try again in a moment |
| This board was saved by a newer version | Reload the page, then add the panel |
| This board was deleted | Choose another one |
| The board couldn't be saved | The page has looked, and the panel isn't there. Try again |
| No answer came, so it may be there or not | Press **Add** again, also after closing the window. The page looks for the panel first, and doesn't add it twice |
| No answer came, so the board may still be made | Look at the list of boards before you press **Add** again. The page looks too, but a board that the server is slow to make can come later, and then there are two |
| A board was made after all | It is there under the name you gave first, with the panel. Press **Add** again only if you want another one |
| This query is too long to write the label filters into it | Take the label filters away, or write them into the query |

The page looks only for the panel it sent itself, never for one of somebody else that looks the same. If you gave the panel another title on the board meanwhile, it keeps that. The page forgets what it has sent when you reload it, or when something is
added to that board: the same query once more is then another panel.

## Saved queries

**Save › Save query…** keeps what the page asks for under a name.

| | |
|---|---|
| Name | One is offered; type over it, or press **Enter** |
| Who sees it | **Only you**, or **Everybody**. Everybody needs the role Editor or Administrator. What you save for yourself only you can open, but the [audit log](audit-log.md) has it, with its name and text, for administrators |

What stands in the query is saved, run or not. So are all the queries with their letters, hidden ones too, the label filters, the kind of chart, how a top chooses its lines, the earlier time and the limit. **Not saved** are the time range and the refresh: a saved query opens with those you have.

**Until people sign in**, *Only you* reads *Personal*, and everybody who can open the site sees what is in it. The dialog says so. On the day sign-in is turned on, those queries become shared.

**Find one.** **Saved** lists yours and the shared ones, the last changed first. Type a few words of the name or of how the query begins, in any order. A press opens one, or **↓** and **Enter**. **Back** and **Undo** go
to what was there before.

**⋯** beside a query has:

- **Rename…**: type the name and press **Enter**; **Escape** leaves it as it was.
- **Delete…**: asks first. A deleted query can't be brought back, and a shared one is gone for everybody.

**Which one is open** stands in a line over the query, with *changed since* once the page shows something else:

- **Save changes** writes what the page shows over it. For another name, or to change who sees it, use **Save query…**.
- **Save as a new one…** stands there if your role can't change shared queries.
- **×** goes on without the name. The query stays.
- **Try again** stands there if the name couldn't be read. The query itself runs all the same.

If you go **Back** while *Save query* is open, what you save is still the query that you opened it on. The page stays where Back has led; find the new one in **Saved**.

The link of the page has the saved query in it. Whoever may not see it gets the query, without the name.

| Message | What to do |
|---|---|
| Somebody changed it. Save yours as a new one, or open it again | Nothing was written. This also comes after an old link, since it has the query as it was then |
| It was deleted | Save yours as a new one |
| No answer came, so it may be done or not | Press again. Nothing is done twice, and nobody's change is written over |
| There are as many as can be kept there | 500 are shared, and 500 are yours. Delete one that nobody needs |

Programs can use them too: [Saved queries](../api/saved-queries.md) in the API guide.

## Inspect and select

Click a point, a bar segment or a heatmap cell in the chart (or, on a stat, **Inspect Query
result**) to open the **Inspector** over the right of the page: the value, its raw details and
labels, pivots and the query, as on [boards](boards.md#inspect-and-select). By keyboard: focus the
chart's crosshair, move with the arrow keys and press **Enter**. **Only** and **Not** beside a label of the series put it into the query as a filter. **Edit query** (✎) moves the focus to the query editor. This page has no **Query** chip; the
**Logs ±1 min** chip opens Query › LogQL around the point for the series' service. **Escape**
clears the selection, then closes the Inspector. The Inspector closes when you run another query.

## Label filters

A link from a board (its **Query** or **Label filter** pivot, or a panel's **Open in Query**)
brings the board's filters along as `f=<label>=<value>` in the address. The page applies each to
every selector of the query as an equality matcher, on the server: `sum(rate(x[5m]))` with
`f=env=prod` runs as `sum(rate(x{env="prod"}[5m]))`. A filter never replaces a matcher the query
already has: `x{env="dev"}` with `f=env=prod` matches nothing. The filters show above the
lists as **Filters** chips; **Remove filter `label=value`** drops one and reruns (Back brings it
back). Filters you choose in the lists go into the text instead. The Inspector's **Label filter** chips add one
from a clicked series. With filters, a query the server cannot parse is refused with "label
filters need a query the planner can parse" rather than run without them.

## Partial data and notes

When PulsusDB returns only part of the result, the **Partial data** badge shows with its message
and **Narrow the time range**. Warnings on a complete result show under a **Warnings** badge; other
notes show under **Notes**. At most five of each are listed.

## Waiting, refresh and the address

- A thin bar moving along the top of the chart shows when a request has been running for more than
  300 ms. The previous chart stays meanwhile.
- **Refresh now** and the auto-refresh interval rerun the query, cancelling one still in flight.
- Changing the time range (the picker, a brush on the chart, or the `[` `]` `-` `=` keys outside the
  editor) reruns the query; a request for the old range still running is cancelled.
- The address keeps the queries (`q`, one after the other), an earlier time (`cmp=1d`), a limit (`line=90`), the visualisation (`vis`, when not Auto), `rate=off` when
  the first query is drawn without the server's rate (`rateOff=B` for others), the letters (`letters=AC`, when one between them went), what is hidden (`hide=B`) and the label filters (`f`), with the time range. Reloading or sharing it shows the same view. The sorted
  column and the isolated series are not kept.

## Limits

| Limit | What happens |
|---|---|
| 128 KB of query text (UTF-8) | Completion pauses and a note says so; Run sends nothing and shows the message |
| 64 KiB of query **sent** (with any rate applied) | The server refuses it with the same message: "The query to send, with any rate applied, is over 64 KiB, the most the server accepts. Shorten it." |
| The [most series](#more-series-than-are-shown) of a query | The chart and the table show the highest |
| 10 000 metric names | Completion and the picker use the first 10 000 names the data source returns |
| 100 picker options | Keep typing to narrow the list |
| 6 queries | No other can be added |
| 20 label filters, values up to 200 characters | The server refuses more, or a longer value |

Requirements: [SRF-027](../../designs/product/04-surfaces.md#srf-027--promql-editor),
[SRF-030](../../designs/product/04-surfaces.md#srf-030--metrics-auto-vis-and-multiple-queries),
[SRF-031](../../designs/product/04-surfaces.md#srf-031--metric-browser-and-series-table),
[VIZ-065](../../designs/product/05-visualisation-catalogue.md#viz-065--auto-vis-rules),
[IA-020](../../designs/product/02-information-architecture.md#ia-020--time-range-in-the-page-header),
[IA-022](../../designs/product/02-information-architecture.md#ia-022--deep-links-reproduce-the-view);
design rules [T09](../../designs/technical/T09-query-editors.md) (query editors) and
[ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md) (the server plans the query).
