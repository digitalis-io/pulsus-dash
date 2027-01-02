# The PromQL page

Metrics, labels and values at the left, the functions over the page, and the PromQL text that they write ([SRF-029](../../designs/product/04-surfaces.md#srf-029--building-a-query-without-its-language),
[T09 §4.9](../../designs/technical/T09-query-editors.md#49-promql-without-its-language-the-text-is-the-only-query)). The first part of this page is about the
page itself, the second about the reader and the edits, plain TypeScript in `client/src/editor/lang/promql/` without React, the editor or any request.

## Lists of any size

`explore/lists/` reads the lists of [T07-041](../../designs/technical/T07-scene-query-planner.md) for any query page (SRF-091). The server says what a list is; the page never makes one look whole that isn't.

- **`useList(scope, ask, { find, enabled })`** gives the rows so far, `more()` for the next hundred, and `state`: `all`, `none`, `some`, `many` (over 1,000 values, these are examples), `reading`, `slow`, `refused`, `busy`, `failed`. At most 1,000 rows; then `some`. `isHere`: everything there is stands in `rows`. With `enabled: false`, as for a folded list, it reads nothing.
- Each question has a key of its own, so an old answer never shows on a new one. A further page is asked for with the times of the first.
- **A further page that fails is asked for by a person alone** (`retry`). One that says `changed` is of another list than the page before, so the list no longer counts as whole, and a name that isn't in it is asked for at the source. `isListed` says whether the source has all of it at hand, however far it was scrolled.
- An entry that was looked up takes the place of the same one that wasn't (`checked`), in a list and in a search.
- **Of a long text** the source takes 256 bytes; the rows are tried by all of it.
- A list that is late, or still being read, is asked for again at its `retry_at`, as long as nobody has scrolled on; then *Try again* does it.
- A list that takes over 300 ms is asked for once more with `wait: false`: what is known shows meanwhile. One that was late is asked for again at `retry_at`, a busy one after 3 s, a search only by hand.
- **`useLooked`** adds the search. At each key the rows in hand are narrowed; the source is asked after 300 ms of rest, and not at all when the list is whole here or the text is too short (`minFind`). Further pages only add rows at the end. *Enter* waits for the answer (`useEnter`).
- **`useNumbers`** has the numbers of the rows in sight. One that the source is too slow for stays away.
- `pages/explore/browse/listWords.ts` has the words for each state. Rows with `checked: false` stand under *Not looked up in this time range*.
- **`useEnter`:** an *Enter* that waits for the answer is dropped by any press, or a key elsewhere. **`useSteps`** goes on with a search through all labels: until 20 hits, five steps or 10 s, and as far again on *Look further*. **`useFilled`** reads on for a picker without a scroll of its own, until enough rows have the words.
- **Metrics:** the source looks for the longest word, and for other words with the same meaning, 200 rows each, where its list is whole. That all words are there is seen to in the browser. Those that don't fit a filter are all metrics without those that do; where these are more than 1,000 the page asks for each that it shows (`only`).
- **An edit** that meets a metric that no list has shown asks for it by name first (`FactNeed` `metric`).

## The page

| Module | What it does |
|---|---|
| `pages/explore/prom/PromPage.tsx` | The state owner: the address, the run (`useExploreRun`), the words of the search over all lists, what is said. It stands in [the frame of the query pages](query-frame.md), which has the keys and the actions |
| `pages/explore/prom/useSave.tsx` | *Create alert* and *Add to a board*: whether they can be pressed, what their hints say, what is said after |
| `pages/explore/prom/PromLists.tsx` | What the lists know: the text as it reads now, the label in hand, the reads. It draws into two places of the page: the lists at the left (or in the sheet), the functions in the top row |
| `MetricsTray`, `LabelsTray`, `ValuesTray`, `FunctionsTray`, `AppliedSteps`, `MetricTiles`, `QueryLine` | The parts, beside it |
| `pages/explore/prom/fields/` | What stands in the chip of a function and what it opens: a value to type over, a choice, labels to tick, the other metric (`SecondMetric`), labels of another metric (`LentLabels`), the limits of a histogram, the forms for `label_replace`, `label_join` and patterns. `Ask` opens them at the row of a function that must be told something first |
| `pages/explore/prom/PageLines.tsx` | *earlier* and *limit* among the functions |
| `state/promParams.ts`, `usePromAsks.ts` | What the page asks for in the address: the queries, an earlier time, a limit. Read with the page, not with the shell |
| `explore/prom/asks.ts` | Pure: that as one text for Undo, and which query is in hand (`Hand`) |
| `explore/prom/useLines.ts` | Work on another query, add, copy, hide, take out; their keys |
| `explore/prom/several.ts`, `useSeveral.ts`, `useDrawing.ts`, `notes.ts` | The lines of several queries as one result, their runs, what is drawn of it all, what is said beside it |
| `explore/prom/nowDrawn.ts` | Pure: what is drawn of each query now, and on which axis. The chart, the limit, *Create alert* and *Add to a board* go by this alone |
| `explore/prom/view.ts` | Pure: the functions of a query as rows (below) |
| `explore/prom/second.ts`, `lent.ts`, `parts.ts` | Pure: what is asked about a second metric, which labels can be brought over, parts of a value |
| `pages/explore/browse/` | The lists themselves: sections that fold, rows of which only those in sight are drawn, keys, hints, long names (`CutName`, `WholeName`). **They know no language**: [the frame](query-frame.md) |
| `explore/prom/chosenWords.ts` | Pure: what is chosen in each list in a few words, for who doesn't see it |
| `explore/prom/asked.ts`, `lists.ts`, `metrics.ts`, `names.ts`, `words.ts` | Pure: what a text asks for, what stands in which list and in which order, histograms as one row, finding names by words |
| `explore/prom/reads.ts` | The other reads and their keys, the gate's order, metrics looked up by name (`useNamed`), those with names like one (`useFamily`) |
| `explore/prom/metrics.ts` `MetricBook` | The metrics that the page has seen. Each answer adds its own; nobody holds all of them |
| `explore/lists/` | Lists of any size, which know no language: `useList`, its search `useLooked`, `useNumbers`. [Below](#lists-of-any-size) |
| `explore/prom/facts.ts`, `usePress.ts` | What has been read, for the edits; a press |
| `explore/query/` | Shared with the log page: draft, steps of Undo, the gate of four reads, `useTextQuery` |
| `explore/prom/usePreviews.ts`, `pages/explore/browse/MiniLine.tsx`, `miniPath.ts`, `prom/smallChart.ts` | The small charts: which are read and when, the line, its words |
| `api/promBrowse.ts`, `api/lists.ts` | The client of the routes (`docs/api/queries.md`). `api/stub/promSets.ts` has two made-up sources without a label in common: tenant `demo` a shop, any other a factory |

**What a head says.** *Metrics* and *Labels*: how many, and of how many where the query narrows them and the total is known (`without(ofAll)`; of a metric's labels too). *Values*: what they are of (`Within`): the label in hand, with an × back to all (`undo` of `Section`); else the metric, or how many metrics; else *of any label*.
The titles never change, so that a list isn't taken for a filter. **A label is in hand** only when it was pressed or the query filters by it, not when it is grouped by.

**Long names** (`cutsOf` in `names.ts`). Where a name has no room it gives way in its middle, and the part that stays begins at a word, early enough that no two names of the list read the same (`…receive_bytes_total`, `…transmit_bytes_total`).
The cut goes by about so many letters as a row has room for; CSS does the rest, so a name with room is whole. The hint has the whole name.

**Where what was pressed goes** (`afterGone` in `browse/traysContext.ts`) the focus goes on into the list, or to the search over everything.

**With a metric chosen** its list is that metric alone, and *Same family and other metrics* brings the others back. The list that stands aside isn't read on: its first hundred is all that the page has of it. A search in the head, or over all lists, looks in all metrics: those that don't fit the filters stand below the others, dim.

**The functions** open with *+ Function*. The list opens with its search ready to type in, and closes after a press, and after the form of a function that must be told something first; its search is empty the next time.

**A press** (`usePress`) is an edit of the text as it stands, typed or run. The lists have usually read what the edit must know. What it misses, `factsFor` writes down;
the page reads that and tries again. A metric chosen first waits for nothing, since nothing depends on its labels yet; a press that depends on a type waits for the types.

**Presses that wait are one `Line`**, with the text and the scope that they are about, what they have to say, and the number of steps that Undo takes back.

- They are made in their order, each on the text that the one before left. Only another metric takes the place of a metric that waits last.
- **A press means what was pressed**, whatever the presses before it do. A step and a side are found again in the text by then, by where they stand (`explore/prom/carry.ts`), and a press on or off
  (`toggle`) knows which it was: a second one takes back the first, and what went meanwhile isn't put on. When the thing is gone, the page says so. A new button must not work out later what it was
  about: give `press` the edits of the text that is seen, or `pressMade` a function that looks.
- An error that nobody expected ends that press alone. It is said, and is on the console.
- **The line ends whole** when anything else changes the text (typing, *Clear*, Undo, Redo, *Run*, the browser's Back) or the scope (tenant, range, label filters): nothing of
  it is written, and what was said goes. `usePress` listens to the draft for that, so a new way to change the text needs no call of its own.
- Undo while a press waits takes back that press alone. Undo beside what was said takes back all that is said.

- **Of things that take each other's place** (`Toggle.instead`: `max` and `min`, a value and its Not) the last press wins, also while others wait: `max`, `min`, `max` ends with `max`.

**The rows of the functions** (`viewOf`). A row is a step of the text, but several steps that are one thing to a person are one row, and its × takes out all of them (`takenOut`):

| Row | Steps |
|---|---|
| `rate … per minute` | the rate and its `* 60`, wherever that stands, if it belongs to this rate alone |
| `group_left` | `* on (…) group_left (n)` and the `group by (…)` round the metric that lends, which makes it 1. For a metric whose name ends in `_info`, also `max by (…)` or nothing round it, as people write it. With any other metric that is a multiplication, and shows as one |
| `/ … * 100` | the sign and its factor |
| `/ offset` | `(A / A offset 1d - 1) * 100`. The steps of `A` show once; what is done to one is done to its copy (`twins`), in one press |
| `_sum / _count`, `_bucket / _count` | the ratio of two parts of a histogram, with the same filters, window and labels. The two sides show once too, also when the whole is compared with before: each copy is in `twins` once |

If the two sides differ in anything else, each step stands for itself, under *Left* and *Right*. A press on a row gives edits of the numbers of its steps, the last first, so that the others keep theirs.
A row that stands for several steps isn't moved, and nothing is moved into it.

**Before two metrics are put together** `SecondMetric` asks for the labels of the second one and for `prom/joins` with both; the filters shown are part of the question. The answer goes into the edit (`join`), so that what is
written is what was said. When the first one is added up by labels, `on` is those that the other has. The number in a row afterwards is asked with the `on` of the text (`onOf`), or without one with all labels of both, as the language pairs them. It isn't shown for sides that are
added up: their lines are no series. Nor where the query has several metrics, or writes a label they are paired by (`uncounted`): the form then says that the number isn't known, and nothing is written before *Add*.

**Labels of another metric** (`prom/joins` without `with`) are read last of all, for a query with one metric; each label once, from the metric that pairs most. A label in `clash` is offered only when the filters on labels of `on`, given to the lender too, take the clash away. They are written into
its selector then, and the form says so.

**What a step of Undo keeps:** all that the page asks for: every query, each with whether it is drawn without its rate, the earlier time and the limit (`Whole` in `explore/query/useTextQuery.ts`; the log page has its text alone). `act` changes it as a step, `amend` without one, `turn` puts another query in the field. What was typed and not run is a step of its own before each of them, and before a press on a list (`settle`).

**And which saved query it is of** (T09-022): see [Saved queries](#saved-queries).

**The field** follows `TextQuery.value`, the query that runs or is about to, not the address, which comes a moment later: it could still have another query's text. When another query comes in hand (`Whole.fieldOf`), `turnDocument` changes the text and the undo history of the editor together: each letter has its own, so Ctrl+Z in the field never leads into the text of another query.

### Several queries

- **One is in hand** (`Hand`). The lists, `usePress`, the field and *Create alert* are about that one alone. Which it is isn't in the address: a link begins with the first. After Undo, Back or a removal it is the query that changed (`handAfter`). The address follows a press a moment later, so `Hand.at` remembers the one of each text that was asked for lately: what is drawn never shows one query under the letter of another. Another tenant begins with the first (`Whole.begin`), also when the browser's history leads there.
- **A letter is the query's own** and stays when another goes; `letters=` is in the address only when they aren't the first ones. A new one gets the next letter, then the first that is free. Only `A` alone shows none (`isAlone`).
- **What can be done with them** is in `useLines`: work on another, add, make once more, hide, take out, each with its key.
- **A tick** (`Press.add`) is a press like any other and waits in the same line. It makes the edit *another metric* on the text in hand and puts the result beside it.
- **What is kept of a query is kept by its letter**, never by its place among the others: a place gets another query when one goes. So its last answer, which stays until the next, its last lines of an earlier time, the history of the field, and the label and side in hand. A letter that is taken out or blank forgets its answer (`RunInput.forget`), so a later query with that letter begins with nothing.
- **Each letter has its own `useExploreRun`**, six in all, of which those that are blank or hidden ask for nothing. `mergeAnswers` makes one result of their answers; `useWhole` one run, so `ResultCard` draws it as it draws any other. While only one has a text (`isOfSeveral`) nothing of this is used, and it is drawn as before: an empty B changes nothing on the chart.
- **Hidden ones count**: the lines keep their letters, and `useMerged` remembers what a hidden query showed, so that the others keep their colours.
- **Keys** of the queries from B on are XORed with a constant of their letter (`keyOf`), twice gives them back. The name of a line begins with its letter (`A · {…}`); the tooltip reads names of that form apart, so it says the labels once (`rowLabels`), unless one query has several metrics.
- **Units:** `scalesOf` says which queries stand on the axis on the right. Only lines have a second axis; bars have one for all. A stat of several lines is a tile for each, by the plan of a board (`tiles.ts`). There is room for 400; the line under them says how many there are (`CoverageMeter`). A line shown alone whose query was hidden since leaves them all. A number to begin with is the highest last value: of the query in hand for `>` and its like (`last`), of all that stand on the left for the limit (`highest`).
- **What is drawn now** (`drawnNow`, `Drawing.now`) is worked out once: of each query whether it is read, has failed or has answered what is asked now (text, rate, range, filters), what the chart has of it, its unit and its axis. `takesLimit` says whether a number of the axis on the left is known to be about it: the first query that is drawn decides that axis, so the others are only waited for until that one is read. Only then does an alert get the limit. From the Inspector on a tile the alert is about the tile's line, as from a point of a line. `whyNoPanel` and `panelOf` read the same.
- **Keys** (`useLines`) go by the place on the keyboard, do it once while held, and are left alone in a text field where they write a sign of their own.

### An earlier time, and a limit

- `useEarlier` asks each query's `runAt` for the window moved back, once the present has come (`run.current`). Its key has the run's `runScope`, so a refresh reads it once more and a new text or time lets go of the read before. It isn't under `['data']`, whose queries the refresh asks for itself. The last lines of the same text, rate, filters and time before stay while the next are read. A query whose present failed isn't waited for, and what is said of missing lines counts only queries whose earlier time was read (`EarlierLines.read`).
- An earlier time that takes three seconds says so in its note (`EarlierLines.out`), with **Stop**, and then **Read again**. A refresh of the lines that show says nothing.
- What the earlier time hasn't is counted among all lines that are drawn. So *There is no data of …* is said only when the earlier time of all of them was read.
- `withEarlier` puts the lines into the plan of the present; the table, *All labels* and the colours know only the lines now. The Inspector isn't opened for one of an earlier time.
- `withLimit` is a threshold line of the chart.

**Labels of an aggregation.** `le` is hidden in its field only under a percentile that needs it, and stays then. Anywhere else it is a label like any other: it shows, can be unticked, and is offered.

**Which lines a top keeps** (`RankMenu`, SRF-079). Its menu is a part of that of how many series show (`rankChoice`) where there is one. The server chooses one set over the whole range, by `rank` in the address, so the choice changes what is drawn. One menu in the header of the chart says it and changes it. Where the server ranks
at each step all the same, the choice would change nothing: there are only words, with the reason as their hint. Boards keep their note and *Rank series by*.

**More series than are shown** (T07-043). How many series of each query are asked for is chosen over the chart (`charts/ShownMenu`, `shown` in the address; `boards/shown.ts`): `USUAL_ON_PAGE`, 50, until somebody chooses, and `MAX_SERIES`, 500, for All. `shownOnPage` leaves kinds without a choice at the usual. Every word about the number takes it from the answer (`planned.top`). With `rest` (T07-044) the answer has what the others add up to, kept apart as `RunOutcome.other` (`restApart`) until a chart of parts takes it (`withOther`), or the three sides of a range in place of any series (`vis/madeUp.ts`, `withRanges`). Fewer of the same highest are cut here (`canNarrow`), and so is everything of an answer that was whole. The colours that lines have had stay with the queries (`useKeptColours`).

| Module | What it does |
|---|---|
| `explore/useExploreRun.ts`, `most` | sends `top` with each request. Absent: the answer is whole |
| `explore/useExploreRun.ts`, the run | How it is read. The highest of a range are known only with all of it, so the first request has the whole window, and the server cuts. An answer that it gave whole (no `planned.top`) goes on through the range store, in parts, as on a board: that is all that is remembered, and not how long the range was. A request that is refused as too much, or runs out of time, is read through the store at once, and the next refresh begins with the parts; after Run, or for another time, the whole is tried again |
| `explore/cut.ts` | Pure. `cutHeld` cuts what the store holds when it has grown past the number, by the same statistics as the server (`SelectTop`; `unit:cut` and `unit:top-cases` read the same 400 in `wire/fixtures/top/cases.json`, which `TOP_CASES=write` makes anew). `manyOf`, `manyInError`: what is repeated to a source that doesn't give all series |
| `RangeView.most` | No part is held with more than `MOST_HELD` (1,000) series: the server cuts it, the store lets go of the view, and one request has the whole window again. A board's panel of the same query isn't touched by that |
| `browse/ReadBars.tsx` | After three seconds without an answer to what is asked: how long it takes, that it is read in shorter pieces (`ExploreRun.inParts`), and **Stop**. The log page has the same. A refresh of what shows says nothing. After Stop the run lets go of its view too, as the range store reads on for whatever is retained; `ExploreRun.old` says whether lines of another question stand there since, which are dimmed and told of |
| `boards/rank.ts`, `topBy` | the statistic: `rank` of the address, `last` for a kind that shows one value a line |
| `explore/statusText.ts`, `seriesCount` | *50 of 412*, *50 of at least 5,000*, *50 of many* |
| `explore/prom/gather.ts` | the button: whether all of them have a sum, an average, or a sum for each `le`. The highest, lowest or average of some (`max by (…)`) has an average. It is the press of **+ Function** with `again`, so it goes round the whole |
| `pages/explore/RankMenu.tsx` | says by what it was cut; the menu is only for a top that stands in the text |

- **The choice of a source** (`asOfMs`) is asked for again until the range has moved on by a quarter (`GOOD_FOR`): until then no line comes or goes, and a refresh is one read. What was said is repeated only while the same range, as it is written, moves on or grows: after Run, or a move to another time, the source is asked anew.
- **An earlier time** asks for the series that show now by their keys (`keep`) when the answer was cut. Beside a whole one all lines of then are read, so that those that are gone now are told of. Where the source gives only a part of that time, the page says that instead of which lines had no data (`ReadAt`, `isPart`).
- **Auto** makes a heatmap of a histogram's buckets, so for it an answer of nothing else isn't cut (`top.buckets`), on the server and in `cutHeld`; drawn as lines, or among other queries, it is. It doesn't make one of an answer that was cut, and a heatmap that somebody chose is asked for without `top`, as on a board.
- **A change of the kind** doesn't ask again for an answer that is whole, though it would be ranked by something else.

**Back within one drawing.** The router draws in a transition, so a press and the browser's Back can both be over before anything is drawn. `useTextQuery` therefore follows Back and Forward by the router itself (`Steps.went`), at once: the text and Undo are where the
address is by the next press, also when the entry was a run of the page that was never drawn. What is drawn later is no news then. The log page has the same.

**Adding to a board** (a tool of the chart, only with `board.write`). A button that can't be pressed for a reason has `aria-disabled` and stays in the reach of the keys, so that its hint can say why. What the hints say stands under the query as well, at once where nothing can be pointed at, else after a press that can't do more (`data-save-notes`):

| Module | What it does |
|---|---|
| `explore/prom/toPanel.ts` | Pure: what the page shows as a panel (below) |
| `boards/addPanel.ts` | `BoardAdder`: reads the board, puts the panel in the first free place at the top level with `boardReducer`, checks and saves it, or makes a new board with it. A conflict brings the head, on which it tries once more. See *An answer that is lost* below |
| `pages/boards/AddToBoardDialog.tsx` | The dialog, a chunk of its own. It knows nothing of PromQL: any page that has a `NewPanel` can open it. It can't be closed while a save is out |
| `shell/tree/BoardPicker.tsx` | The boards in their folders with a search, which also finds the boards of a folder by its name; 100 of each area are drawn. `TreePicker` is shared with *Move to…* |

**An answer that is lost.** `BoardAdder` then looks whether the panel is there, and says *failed* only when it has looked. What it sent is kept in `SentMemory`, by the app's query client and not by the dialog, and is looked for before the same is sent again.

- **A panel is known by its id alone:** a random one (`q-…`), also on a new board, which no other panel gets. Each try of the same query, drawn the same way, has the same id. A panel of somebody else is never taken for it, however alike.

- **An existing board gets nothing twice:** a save that lands late has the older etag, or makes the next one a conflict, and is found there. A panel that had arrived gets the title asked for since, and nothing else of it changes. A title that somebody gave it on the board stays.
- **A new board can still be made twice:** nothing ties a second request to the first. The adder looks on the boards of the names it sent for one that has this panel. One that the server makes after that look is missed, and the words say so.
- **A save that succeeds ends it:** everything sent to that board before is forgotten, since its etag is old and it can't arrive any more. The same query once more is then another panel. A reload forgets it all.

The server plans a panel as it plans the page. `panelOf` writes down what differs:

| On the page | In the panel |
|---|---|
| Label filters of the address (`f=`) | conditions of every selector. A text too deep to be taken apart (`PromReading.deep`) is refused with a reason, since its filters would be lost. A `$` in a value is written `\x24`, or a board would read a variable |
| `rate=off` on a bare counter | the selector in brackets: only a bare one is rated |
| The kind that is drawn, also by Auto | `vis.kind`, the one that is drawn |
| The unit worked out from the metric | `vis.unit`. Under a rate that the server adds, a board makes the unit one for each second itself. Of several queries in several units: an override for each where the kind takes one (`FIELD_KIND_PROPS`), else plain numbers. While one is still being read the button waits; one without an answer must be hidden or taken out first, since its unit isn't known |
| Several queries | `queries`, those that are shown, with the letters of the page (`refsOf`: from A on when one of them is E or F); four at most. Those on the axis on the right by an override of their query |
| `line=` | A threshold |
| The cut to the highest series | `vis.shown`, what was chosen (`shownOnPanel`). For a kind without that, and of a source that doesn't give all series: `topk(k, …)` round the text, and by what in `rankBy`. The rate that the server adds to a bare counter is written into it, since only a bare one gets it. A text with a top of its own stays as it is: round another one it would be chosen at each moment. The hint says so. Of a source that doesn't give all series a board can't choose over the range and does it at each moment: the hint says that too |
| `rank` | `rankBy`; `step` for a kind that shows one value a line, where the page runs a top as written |
| The table and its order | a legend table on the right, below where it doesn't fit |
| Short names | `legendFormat`, only where the lines have no label but those they are grouped by |

Not kept: the lines of an earlier time (the hint says so), a line shown alone, 3D, the size of the numbers in a heatmap's cells (a board has no unit for them). The link to the board has the time of the page, so the panel shows the same span.

**When it runs.** A text whose selectors all have a metric runs by itself. One without a metric is in the text and the address, but the tiles of the metrics that fit show
instead; *Run* runs it. A selector of everything (`{}`) is never sent.

**`rate=off`** in the address is about a bare metric only: the × on *rate, set by the server*. Any other query drops it. Whether the server set one is what its answer says
(`planned.rateApplied`); before that the page expects one for a counter, a part of a histogram and any name ending in `_total`.

**The unit of the numbers** (`explore/prom/valueUnit.ts`) is that of the metric: what the source says, else the base unit that its name ends in (`_bytes`, `_seconds`, `_ratio`,
also before `_total`, `_sum` and `_bucket`). It is followed through the functions that keep it, and is for each second after a rate: `MiB/s`, and `s/s` for seconds of work, which are no length
of time. What isn't sure has no unit, such as anything multiplied by a number. A name in `_time_seconds` or `_timestamp_seconds`
is a moment, not a length of time: it has no unit, but what lies between two moments (`time() - x`) is in seconds. Chart, tooltip, table and Inspector have the same one. A board knows only the unit it stores (T22-015).

**The table** begins with the highest value now; its heads sort it.

### The tooltip

`withOneInTooltip` gives the plan's line, bars or heatmap the boards' tooltip in `single`
([charts](charts.md#tooltip-mode-and-sort-t27-016)), with each line and its own of an earlier time as `pairs`
(`earlierKey` both ways). It is the last step of `useDrawing`, and a panel made with **Add to a board** doesn't take it along.

### Reads

| Read | When | Kept |
|---|---|---|
| The queries | each that is shown one read; with an earlier time one more each, after it | as on boards |
| `lists/names`, metrics and labels | on opening the first hundred, under filters as well; further ones as the end of the list comes near; a text once it has rested | 5 min |
| `lists/names` with `only` | the number of values of the labels in sight that have rested 120 ms, twelve a read, one read after the other; a metric of the text that no list has shown | for the visit; 5 min |
| `lists/values` | the label in hand before there is a metric; a search in it, or in all labels in steps. With `only` how many metrics have each value in sight. With `wait: false` three examples of a label whose number has been read | 5 min; for the visit; 5 min |
| `prom/facets` | the metric, with the values of the label in hand; for each side of a query | 5 min |
| `prom/joins` | how the values of two sides compare, for a query with two; the labels that could be brought over, for a query with one; how a metric that is being chosen pairs | 5 min |
| `prom/previews` | small charts of the rows and tiles in sight that have rested 200 ms, twelve metrics a read, one read after the other | 5 min; the last 2,000 |

- **At most four at once** for the page (`ReadGate`): the query, then facets and pairs, then lists and values, then label names, then numbers, then labels of other metrics, then small charts.
- **A press reads at once.** Typing, in the query or a search, reads 300 ms after the last key, and only if the filters or the words are new.
- **An auto-refresh reads the queries only**: a key has the range as written, not its times. A hidden tab reads nothing.
- A read that is refused because the tenant is busy is sent again by itself, up to three times (`whenFree`), the lists too.
- **Two sides are read by two reads, which end at different times.** The stub answers about each metric at a time of its own, so that tests see it.
- A source with more than 10,000 metrics is asked by the longest word of a search, and the page looks for the others in the answer.
- **Filters that the source can't look up** (`refused`, late or failed, and not a row): all metrics show, and the page says so. All labels do as well, and are searched, where the filters are refused. Where the types are missing (`missing: types`), that is what it says. It then claims no number of those that fit.

### Small charts

`Previews` holds them outside of React's state: a chart that comes draws its own row and tile anew, not the lists. The metrics list and the tiles each say what they show
(`want`), and `useLookAt` what it is about: the range as written and the filters of the first selector. It stands in `PromLists`, since with little room the lists are in a sheet and the tiles go on.

- **The tiles** are the first 24 metrics that fit, each as high as a small panel (`--size-chart-compact`), as many in a line as have room. They scroll in themselves, and say only those in sight (`MetricTiles`).
- **On opening** two reads at the most: the tiles are the first rows, so they hardly need any of their own. As many where a list comes to rest, none on the way. A read ends when none of its
  metrics is in sight any more.
- **No flicker.** With other filters or another range the lines in sight stay until their own come. After five minutes in sight they are read again, and one that then fails leaves the old line. A refresh
  reads none. What couldn't be read is tried again after a minute.
- **While somebody types** nothing is read for the names and lists on the way: 300 ms after the last key, and the list's rows once it has rested.
- **The chosen metric has none:** it has the large chart, and its row has the whole name instead.
- **A histogram is asked for by its `_bucket` name** (`chartName`). A source may say nothing of the base name, and the server would then take it for a gauge without data.
- **No number of series in the row.** It is in the hint at the chart with what is drawn, and in the row's description for a screen reader. It is that of the whole metric, also under filters, and the words say so.
- **Without a chart** the place is empty and the hint says why: over 3,000 series, no data, not read. A tile then shows the description of the metric. Metrics that don't fit have no chart, and none is read.
- **The line** goes from its lowest value to its highest, so it says how a metric went and not how much it was. One that moves by less than a thousandth is flat, in the middle; nothing but zero is at the bottom. A gap stays a gap. The points that the
  server gives for times to come are cut off, so that all lines end at the edge.

### Saved queries

Every query page has them (SRF-083), by the same parts. What is stored, and the rules of the server: [Saved queries](../server/saved-queries.md).

| File | |
|---|---|
| `pages/explore/saved/useSavedQueries.tsx` | The buttons' actions, the line, when the dialogs load, *Save changes*. `useMaySave` is the one place that says who may save |
| `SavedLine.tsx`, `SaveQueryDialog.tsx`, `SavedQueriesDialog.tsx` | The line over the query; the two dialogs, each a chunk of its own, asked for when the pointer or the focus is on its button |
| `explore/saved/spec.ts`, `name.ts`, `promName.ts`, `traceName.ts` | The address as a spec and back, whether the page still shows it, the name that is offered |
| `explore/saved/saving.ts`, `newQuery.ts` | Changing one, and saving a new one once |
| `state/savedParam.ts` | `saved=<uid>.<etag>` in the address |

`specOf` has a reader of the address for each language, that of traces too (`traceSpecOf`): the text and `by`. An address without a text is all requests, and is saved as that text. `sel` is no change, and goes when another query is opened. Traces read their keys in
`spec.ts` itself, so that the other two pages don't load the reader of TraceQL's conditions. `useFindParams` gives `saved`, and its `set` writes it. What a page shows and doesn't save it can say in the dialog (`leftOut`): that of traces does while something is selected.

**A step of Undo has a name**: which saved query it is of, and the ETag of the state that its text came from (`Steps`). `set` writes the text and the name in one navigation, so neither is ever there without the other.

| What happens | The name |
|---|---|
| An edit, a run, `amend` | That of the step before |
| One is opened from the list (`names.open`) | A step of its own, also when its text is the same. Undo and the field have it at once, before the page is drawn |
| A link inside the app | The same, when it arrives |
| Back, Forward | The step it leads to takes that of the address |
| Undo, Redo | That of the step |
| Saved as a new one (`names.give`) | The present step gets the new one |
| *Clear* (`clear`) | A step without one |
| ×, or it was deleted (`names.forget`) | Gone from every step |

**Which ETag is sent:** `names.now()`. It is that of the step, followed through one's own changes (`States`: 5 became 6). The ETag of a later read never goes into it: neither that of the line, which reads the query to show its name, nor that of a row in the
list. So a change of somebody else always ends in a 409, also after a reload, by a link, after a rename in the list, or after opening the newer one and Undo. A `saved` without an ETag is treated like a 409, and nothing is sent.

**An answer that is lost.** The page makes the uid. If a create is refused with `uid_taken`, `NewQuery` reads what is there. It is done if that is what is asked for now. If it is something this dialog sent before, it is changed to what is asked for now. If somebody has changed it since, it stays, and
a new uid is taken. A change that is refused as `stale`, though all that it asks for is there, is done. `Changes` remembers what one has sent from
each state: if one of those is what is there, the next change goes on from it. Only what was sent, or was known of the state before, counts as one's own: a name that somebody else may have given isn't written over. After a rename that went on like this, the open query's state is only seen,
not taken over (`isSure`). A change of it is then refused with "The saved one is newer than what is here": nobody knows whether somebody else was there, so nobody is named (`isUnsure`).

**What one's own changes did is known after the page is gone.** One may leave before the answer and come back: the address still has the old ETag. `ownOf` keeps `States` and `Changes` for each tenant and person, outside the page, until a reload. It is bounded: 500 states,
50 changes that were sent, 8 tenants or persons. What is forgotten ends in a 409, never in a query that is written over.

**An answer belongs to the place that it was asked for at.** The browser's Back works behind a dialog too, and a page can be left while something is on its way. `placeNow` in `useSavedQueries` remembers the step, its name, what is asked for with what is typed, and the tenant. Whatever changes the page when an answer
comes asks it first: giving the name to what was saved, running it, opening one. If the page has gone on, the query is saved all the same and the page is left alone.

- What is known of the saved query itself holds wherever the page is: which state a change has made (`became`), and that it was deleted (`forget`). Once the page is gone, neither writes an address. It counts as gone while the code of the next page is still on its way: an address written then would cancel the press on the link.
- A refusal in the line is about one state (`Told.of`). It doesn't show on a newer one that was opened since.
- `keep` stops a read of the query that is on its way, and never puts an older state over a newer one.
- The focus goes to a button only if nothing else has taken it.
- If the open query can't be read for any reason but 404, the line says so, with *Try again*.

Undo doesn't bring back the kind of chart, `rank`, the filters, the order and view of log lines, or what the rows of traces are by. Where two saved queries differ in these, the line says *changed since* after Undo.

Nothing is read while `saved` isn't in the address and no dialog is open.

### Things to know

- **`Facts.seriesUnder`** is `matched` of a facets read *without* the label's own filters: the server counts under all filters as they are sent. A press on a value therefore
  asks for the value and leaves the label out, and one answer gives both numbers.
- **Of a part of the series** (`complete: false`) no number is a fact. Presses on one metric go on; with two sides they are refused, `labelsUnknown`.
- **Before a press on two sides** each row in sight is tried (`Browsing.dry`) with what has been read. What would be refused is dim, with the reason.
- **An empty selector shows as "…"** only where nobody writes (`blanks.ts`): the editor closes a bracket by itself, and the caret then stands in one. `e2e:prom-typing` types
  the everyday queries key by key.
- **A type** `gauge` without help and unit says nothing: sources call everything so that they know nothing about. For the lists the server then goes by the name (T07-036).
- **Rows stay while they are read anew**, labels and values alike, also for another metric (without the numbers then). A row that goes between the button's down and its up takes the press with it, and the browser says nothing. A press on such a row waits for the read. If that fails the press is refused, `labelsUnknown`; so is one on a label or value that was seen on another metric than the query has by its turn.
- **The label in hand** is the one pressed last, else the first that the text asks about.
- **A list keeps the focus on a thing** that moves to its top, and the keys work also when its row has been scrolled out of what is drawn.
- **Hints** are one element for all rows (`Tip`), by `data-tip` and `data-tip-title`. With `data-tip-cut` it shows only when the words are cut.
- **Colours** are the `query-*` tokens ([VL-030](../../designs/product/08-visual-language.md#vl-030--a-colour-for-each-kind-of-thing-in-a-query)). The page gives them to the editor on its own host only (`--syn-*`).
- **The Inspector's Only and Not** on a series come by `LineActionsContext` (`ofSeries`), as on the log page. *Only* takes away whatever else was asked of the label.
- **Not here yet:** several queries.

## Reader and edits

| Module | What it does |
|---|---|
| `read.ts` | `readProm(text)`: every piece of a query with its place, its selectors and its steps |
| `edit.ts` | `editProm(text, edits, facts, options)`: the new text, what changed, and what is to be said |
| `functions.ts` | `FUNCTIONS`: what the Functions list offers, the metrics each fits, and its first value. The words are in `i18n/messages.promFunctions.ts` |
| `facts.ts` | `Facts`: what an edit must know of the data |
| `values.ts`, `group.ts`, `metric.ts`, `steps.ts`, `arrange.ts` | what each kind of edit writes |
| `rewrite.ts` | brackets, comments, and the proof that nothing else in the text changed |
| `meet.ts` | `Lines`: whether lines with a value still come through, past the filters of every side |
| `unit.ts` | the unit of a rate, `* 60` or `* 3600`, which is changed and goes with it |
| `sense.ts` | `checkSense`: what a query must still mean after any edit |

Import `read.ts`, `edit.ts` and `functions.ts` only from a page that loads on demand. They need the grammar, but no part of the editor, so presses work when
the editor can't load.

**The text is the truth.** There is no other state: read the text again after each change.

### Reading

`readProm(text).root` is a tree of selectors, functions with a window, aggregations, calls, signs with two sides, numbers, and pieces written by hand. Each piece has
`from` and `to`, and `outer` with the brackets round it. `steps` lists them from the inside out; of two sides first the left, then the right, then the sign. A shift
(`offset`) and a moment (`@`) of a selector are steps too.

- **`byHand`**: a variable of a board stands in the step itself (`[$w]`, `by ($l)`), or the reader has no name for it (`rate(x)` without a window). It is kept, and what is inside is
  read.
- **`error`** is the first place that doesn't parse; `closing` the brackets that would close the text, if that is all that is missing.
- **Shifts** belong to what stands directly before them, as in the database: `a / b offset 1d` shifts `b`. The grammar of the editor says otherwise.

### Edits

```ts
let q = editProm('', [{ do: 'metric', name: 'a_total' }], facts);
q.text;    // rate(a_total[$__rate_interval])
q.auto;    // [{ fn: 'rate', from: 0, to: 4, why: 'kind' }]: set for the person
q = editProm(q.text, [{ do: 'group', label: 'y', on: true }], facts, { auto: q.auto });
q.text;    // sum by (y) (rate(a_total[$__rate_interval]))
q.splices; // [{ from: 0, to: 0, insert: 'sum by (y) (' }, …], for the editor
```

Give `auto` of the answer to the next edit, and leave it out once a person has typed. With `rate: false` no rate is written for a bare counter. Several edits in a list are one
press: all or none.

| Edit | What it does |
|---|---|
| `metric`, `noMetric` | Chooses a metric, with the steps that its type needs, or takes it out with them. Filters on labels that the new one hasn't go, and it is said |
| `value` | Ticks, unticks or turns round one value of a label |
| `pattern`, `clearLabel` | Contains, starts, ends, matches, is there, is missing; or all filters of a label go |
| `condition` | Takes off one condition as it stands, also one with a variable, or a value beside "missing" |
| `group` | By a label, or not. `oneForAll` splits one side of two and adds the other up to one |
| `add`, `drop`, `move`, `set` | A function on, off, earlier or later, or with other values |

`at` is a selector by its index: one side of two.

**Refused** (`ok: false`), so that the page can say why before the press:

| `reason` | |
|---|---|
| `error`, `noMetric`, `same`, `tooLong` | The text doesn't parse; there is no metric; it is so already; over 64 KiB or 50 filters |
| `hand` | The piece is written by hand, has a variable or a pattern of which nobody knows here what it stands for, is one line for all (`x or vector(0)`) where a group is asked for, or says something that one press for all would take away (different shifts or windows, another ratio of a histogram's parts): change it in its step or in the text |
| `needsCounter`, `needsHistogram`, `rateFirst` | The function doesn't fit the metric, or a rate must come first |
| `oneSide` | The query has two sides or several metrics, or the sides are asked for different values of the label: choose one |
| `noLabel`, `noCommonValue`, `manyToMany` | A metric hasn't the label, or a step takes it from the lines before that point; two sides have no value of it in common; pairs wouldn't be unique, also because a side that has one line for each pair (the one side of a join, both sides of a plain `on (…)`) would get several, by its groups or because a filter for one value goes |
| `severalValues` | A label to be brought over has several values for one series |
| `compared` | The parts of a histogram are compared with before; that must be taken out first |
| `wouldEmpty` | No line would be left, or none with the value that was chosen, also because another side is asked for other values |
| `onlyLent` | Only the metric that a join lends from has the label, and whether it can be brought over couldn't be read |
| `sameSides` | Both sides would be the same, so what they compare would be gone: `x / x` |
| `unpaired` | A label that pairs two sides would be on one only, so no line would find its partner |
| `labelsUnknown` | The facts aren't read. Nothing is written on a guess when a query has several selectors, or from a row that another metric left behind |
| `wouldChange` | Something else would change too, or a value isn't one that a query can hold |

`said` lists what else happened, such as `filterWent`, `unitWent`, `bothSides` or `onlyIn` with its label and metric. A number beside the series (`1 - x`, `topk(5, x)`,
`x or vector(0)`) is no side, so nothing is said of it.

### Things to know about edits

- **An edit works on the whole query or on the piece it names.** A function goes round the whole; a filter goes to every side that has the value, or to the side chosen with `at`.
  `scalar(x)` is a side too. After every edit `checkSense` compares the query with the one before; a new kind of edit needs no check of its own for that.
- **A side that a value isn't written on keeps its filters, and they count.** `a * on (p) group_left (n) b_info{p="1"}` with `p="2"` is refused. The same when a value is taken off, and
  for the values that a group by the label would share. A pattern or a variable on such a side is refused (`hand`) where it may stand for something else.
- **A pattern on the pressed side itself stays**: a value stands beside it in the text. One that it doesn't let through is refused (`wouldEmpty`).
- **The unit belongs to the rate.** `* 60` and `* 3600`, before or behind it, go with the rate when it becomes an `increase`, a percentile or another type of metric, or is taken out:
  `unitWent`. It is found through steps that keep a unit, such as `sum(rate(x[5m])) * 60`, but not round one rate by another. If it belongs to other rates too, the press is refused
  (`hand`). A second counter beside a rate for each minute is written for each minute.
- **`oneValue`** is whether `brings` of `prom/joins` has the label, asked with the `on` of the text. `null`, of a part of the series, refuses.
- **`again`** puts an aggregation round the whole instead of changing the one that is there.
- **`unless`** with a metric in which every series has a partner is refused (`wouldEmpty`), and so is one with the same metric when it has no filter that the first lacks. Not when the first is of another time: what was there and is gone is a good question.
- **A label is lent by `group by (…)`**, never `max by (…)`: the values must stay what they are. Several series of the lender for a pair are no hindrance, if the label is in `brings`.
- **A time** has each unit once, the longest first, and isn't nothing (`args.ts`). A shift takes no macro.
- **A negative number before `^`** gets brackets: `-2 ^ x` is `-(2 ^ x)`. A number with its sign is a number, no step of its own.
- **A share under a limit** needs the limit, one of the histogram's own `le` values, unless the query reads its buckets already.
- **Change since a day ago** compares lines chosen by a top or a limit with themselves of then, whether they were chosen then or not.
- **A group goes into both sides** of `/`, `+`, `-` and comparisons, but round the whole of `*`, `%` and `^`. Pairs made by `on (p, q)` have only these labels, so
  grouping a product by another one is refused (`noLabel`): it would be one line without a name.
- **A join whose many side is added up itself** gets the label there, and no aggregation round it.
- **Taking a label out** leaves the aggregation, unless a press on *group by* had put it there (`auto`, `why: 'group'`).
- **`x_bucket`, `x_sum` and `x_count`** count as one histogram; `Facts` are asked by the name in the text.
- An edit that leaves `x="a"` of `x=~"a"` writes the simpler form. An aggregation without labels has no space before its bracket.

## Tests

| Gate | |
|---|---|
| `unit:prom-read`, `unit:prom-edit`, `unit:prom-edit-product`, `unit:prom-functions`, `unit:prom-tasks` | `read.test.ts` (with 60 query shapes of real boards, all names made up), `edit.test.ts`, `functions.test.ts`, `tasks.test.ts` |
| `prop:prom-read`, `prop:prom-edit` | `prom.property.test.ts`, over the made-up texts of `src/test/promTexts.ts`; `prom.meaning.test.ts` works out what each query gives before and after (`src/test/promMeaning.ts`), so that an edit that empties a formula, or makes it always the same, a value that doesn't come through, and a reason or a message that isn't true show |
| `unit:prom-generic` | `generic.test.ts`: no label is known by name (T09-021) |
| `unit:applied-steps`, `prop:applied-steps` | `explore/prom/view.test.ts`, `view.property.test.ts` (what is put on is taken out again, copies stay copies, what goes from one side of a comparison goes from both, a label that is lent leaves the values as they are, and two metrics give as many lines as was said), `PromPage.steps.test.tsx` |
| `unit:pattern-form`, `unit:two-metrics`, `unit:prom-page-line`, `unit:prom-page-rank` | `PromPage.steps.test.tsx` |
| `unit:prom-top`, `e2e:prom-page-top` | `PromPage.top.test.tsx`: what is asked for and said of a query with many series, and that an alert, a panel and an earlier time fit it; `e2e/prom-page.spec.ts`: by keys and on a phone |
| `unit:relabel-parts` | `explore/prom/parts.test.ts`: patterns and `$1` as the database reads them, and what can't be told here |
| `unit:prom-lists`, `unit:prom-page-sync`, `unit:prom-page-hand` | `explore/prom/*.test.ts`, `PromPage.lists.test.tsx`: the orders, all 24 orders of four presses over both sources, what is said |
| `unit:use-list`, `unit:metric-book` | `explore/lists/useList.test.tsx`: pages, states, old answers, numbers; `explore/prom/book.test.ts`: edits of metrics that no list has shown |
| `unit:prom-typing-reads`, `unit:prom-reads`, `unit:prom-states` | `PromPage.reads.test.tsx`: the pause, four at once, a refresh, a hidden tab, what shows when a read fails, the keys |
| `unit:prom-page-press` | `PromPage.press.test.tsx`: what ends a press that waits, several of them, what they say and take back |
| `unit:prom-value-unit`, `unit:prom-page-result` | `explore/prom/valueUnit.test.ts`, `PromPage.lists.test.tsx`: units, and the order of the table |
| `unit:prom-blanks`, `e2e:prom-typing` | `blanks.test.ts`, `e2e/prom-typing.spec.ts`: what is typed stays |
| `unit:prom-browse-api` | `api/http/promBrowse.test.ts`, `api/stub/promJoins.test.ts` |
| `unit:add-to-board`, `e2e:prom-page-add` | `PromPage.panels.test.tsx`: over some 150 combinations of queries, states, rates, units and kinds the board draws the lines of the page; `toPanel.test.ts`, `addPanel.test.ts`, `PromPage.addToBoard.test.tsx`, `e2e/prom-page-add.spec.ts`: by keys alone, the same numbers on the board, somebody else who saves at the same time |
| `unit:prom-several`, `unit:compare-run`, `e2e:prom-page-several` | `asks.test.ts`, `several.test.ts`, `PromPage.several.test.tsx`; `PromPage.letters.test.tsx`: slow and failed answers never show under another letter, numbers in two units; `PromPage.editor.test.tsx`: Ctrl+Z with the real editor; `e2e/prom-page-several.spec.ts` |
| `e2e:prom-page-steps` | `e2e/prom-page-steps.spec.ts` |
| `unit:use-previews`, `unit:mini-line`, `unit:prom-page-previews` | `usePreviews.test.ts`, `MiniLine.test.tsx`, `PromPage.previews.test.tsx`: when small charts are read and what stays meanwhile, the line, what is said |
| `e2e:prom-page-reads`, `e2e:prom-page-charts` | `e2e/prom-page-reads.spec.ts`: 500 rows scrolled past; `e2e/prom-page.spec.ts`: rows and charts keep their place |
| `bench:prom-browse` | `browse.perf.test.ts`: a key in the search over 10,000 metrics in 16 ms |
| `e2e:prom-page`, `e2e:prom-page-keyboard`, `e2e:prom-page-phone`, `golden:prom-page` | `e2e/prom-page.spec.ts`, `e2e/golden-prom-page.spec.ts` |
| `unit:query-steps`, `unit:saved-line`, `unit:saved-dialogs` | `explore/query/steps.test.ts`, `pages/explore/saved/*.test.tsx`, on every query page: whose name each step has, which state is sent, that nothing is written over another query or a newer one; saving, finding, renaming, deleting, by role |
| `unit:saved-own` | `explore/saved/own.test.ts`: what is remembered of one's own changes, for whom and how much |
| `unit:saved-traces` | `pages/explore/saved/traces.test.tsx`: what is its own on the page of traces; the rest of the tests run on all three pages |
| `unit:saved-once`, `unit:saved-query-http` | `explore/saved/saving.test.ts`: lost answers; `api/http/savedQueries.test.ts` |
| `e2e:saved-queries` | `e2e/saved-queries.spec.ts`, on the real server: every query page, a reload, by keys, on a phone, in both themes, and between people |
| `unit:query-token-contrast` | `styles/uiTokens.test.ts` |
| `unit:prom-reader-chunk` | `readerChunk.test.ts`: the grammar and nothing of the editor |
| `bench:prom-edit` | `reader.perf.test.ts`: 2 kB read and changed in 4 ms |
