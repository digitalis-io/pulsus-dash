# Traces in the client

How the pages of traces work inside ([T09 §4.11](../../designs/technical/T09-query-editors.md#411-trace-queries-by-controls-the-text-is-the-truth)). The pages
are built one after the other: so far there are [the page that finds traces](#the-page-that-finds-traces), [the page of one trace](#the-page-of-one-trace) and [the map of calls](#the-map-of-calls).

## A query and its conditions

Every task on the find page has a visible control
([SRF-084](../../designs/product/04-surfaces.md#srf-084--traces-without-their-language)), and the TraceQL text below it always says the same.
**The text is the only query.** There is no other state: read it, show what was read, and make each press an edit of the text.

It is plain TypeScript in `client/src/traces/query/`, without React, the editor or any request:

| Module | What it does |
|---|---|
| `read.ts` | `readQuery(text)`: the conditions, each with its place; `readValue(text)`: one value |
| `edit.ts` | `apply(reading, edit)`: the text after an edit; `whyNot(reading, edit)`: why it can't be made, for a control that is off |
| `chips.ts` | `chipsOf(reading)`: the conditions in words, whole and in pieces, and what a press may do to each; `onlyWords(as)`, `whyWords(why)` |
| `field.ts` | `fieldText`, `readField`: an attribute as TraceQL writes it, and back |
| `value.ts` | values with their types: `valueOf(type, text)` for one that was typed, `literalOf`, `durationText(ns)`, `durationNs(text)` |

The words are in `client/src/i18n/messages.tracesQuery.ts`, the tokens in `client/src/editor/lang/traceql/lexer.ts`. Import these modules only from a page that
loads on demand. No attribute has a meaning of its own here ([SRF-085](../../designs/product/04-surfaces.md#srf-085--no-name-is-built-in)).

```ts
const eu = { kind: 'is', field: { scope: 'resource', key: 'region' }, not: false, values: [{ type: 'string', value: 'eu' }] };
const slow = { kind: 'range', field: { intrinsic: 'duration' }, min: { value: { type: 'duration', value: '2s' }, closed: false } };
let text = apply(readQuery(''), { do: 'add', condition: eu });       // { resource.region = "eu" }
text = apply(readQuery(text), { do: 'add', condition: slow });       // { resource.region = "eu" && duration > 2s }
chipsOf(readQuery(text)).steps[0].map((c) => c.words);               // ['region is eu', 'duration over 2s']
text = apply(readQuery(text), { do: 'remove', at: { step: 0, item: 0 } }); // { duration > 2s }
```

### Conditions

| Condition | Written | Also read |
|---|---|---|
| `is`, one value | `f = 1` | `f =~ "text"`, if the pattern is a plain text |
| `is`, several | `(f = "a" \|\| f = 1)` | `f =~ "a\|b"` |
| `is` with `not` | `f != 1`, `(f != "a" && f != "b")` | `f !~ "a\|b"` |
| `is` with the value null: the step hasn't got it; with `not`: it has | `f = nil`, `f != nil` | |
| `contains` | `f =~ "(?s).*text.*"` (`(?s)`: the text may have several lines) | |
| `matches`, a pattern of any other kind | `f =~ "a.*"` | `f =~ ".*text.*"`, which misses texts of several lines |
| `range` | `f > 1`, `f <= 5`, `f > 1 && f <= 5` | |
| `first`, the first step of a request | `nestedSetParent < 0` | `nestedSetParent = -1` |

- **"Is not" is about steps that have the attribute.** A step without it is found by neither `is` nor `is not`.
- A range with both ends is two comparisons. One below and then one above for the same field, side by side, are read as one condition.
- **"Is not" is about values of the same type**: `f != "a"` finds no number. So "is not" of a text and a number at once finds nothing, and no control asks for it.
- A pattern meets the whole of a text, as the source has it.
- A list isn't written as a pattern, so that a number stays a number.

**A value keeps its type**, from the API's answer (`TraceValue`) into the text and back: `"1"` is not `1`, and a floating 1 is `1.0`. Whole numbers are exact to 64 bits, durations to the ns.
A key is written without quotes only if it has nothing but letters, digits, `_` and dots between them; else `span."a-b"`. The scope of the instrumentation is `scope` in the API and `instrumentation.x` in a query; `scope.x`, which the source refuses, is read as the same, and never written. A `$` before a name is written `\x24`, or the server would take it for a variable.

### Written by hand

What isn't one of these conditions stays as it was typed, and is shown as a chip "Written by hand". It is never read in part:

| What | Then |
|---|---|
| a condition of another form (`a + 1 = 2`, `!(…)`, `status = "error"`, another scope) | it is one part; the others are read |
| `\|\|` between conditions that aren't values of one field | all that is between the braces is one part. A condition that is added puts it in brackets |
| what follows the braces (`\| select(…)`), other than a measure | it is one part; conditions can be changed, numbers over time can't |
| `>>`, `{ … } \|\| { … }`, a second `{ … }` after a `\|`, a comment, a bracket or quote without its end, a character that the language hasn't got | nothing is read, and no edit is made |

A string with `$name` in it is read and marked `variable`: it can be taken out or turned round, but not rewritten.

### Edits

| `do` | What it does |
|---|---|
| `add` | One more condition, in the first `{ … }` or in `step`. One that is there already isn't added again |
| `replace`, `negate`, `remove` | The condition at `at: { step, item }`. |
| `addStep`, `removeStep` | "In the same request a step with …": another `{ … }`, joined by `&&`. One that is there already isn't added again |
| `only` | For a value of some step of the request, in one of three forms ([below](#only)) |
| `count` | Numbers over time: `measure` (`rate`, `count`, `sum`, `avg`, `min`, `max`, `histogram`, `quantile`), `by`, `keep` (the top or bottom few). Null: traces again |

#### Only

`onlyAs(reading)` says which form it takes, and `onlyWords` says it to the person:

| Form | When | What it does |
|---|---|---|
| `here` | the query is about all steps | one more condition |
| `instead` | a `{ … }` asks for the first step and at most its duration, and nothing follows the braces | takes its place, and `duration` becomes `trace:duration` |
| `beside` | the query says more about the first step, has several `{ … }`, or something follows the braces | asks it of a step of its own, `&& { … }`, or the list would hold other requests |

After "first step" is gone, `| quantile_over_time(duration, 0.95)` would be about inner steps and no longer about requests. So where something follows the braces the form is `beside`, and as that can't be counted, it
is refused: `two-steps` for a measure, `by-hand` for anything else.

An edit changes nothing beside its place, spaces included, or it is refused and `apply` gives the text back as it was:

| `whyNot` | When |
|---|---|
| `by-hand` | it would have to change what is written by hand |
| `two-steps` | numbers over time of a query with two `{ … }`: the source can't count them |
| `variable` | a variable stands in the place |
| `value` | the field can't have such a value (`name = 1`, a number that is none), or the measure isn't one of the source's |
| `nothing-there` | no such place, or nothing to turn round (a range, the first step) |

The share of failed steps isn't one measure in TraceQL: ask for the count twice, once with `status = error`.

### Chips

A name that could mean another field has its scope beside it: "name (step) is x" is `span.name`, "name is x" the name of the step. So has a key that the query asks for in two scopes. `field` is always the whole name, for a tip. A text
that could be taken for a number, a list, "nothing" or "empty" is in quotes.

## Addresses

`client/src/state/tracesParams.ts` reads and writes the keys of each page
([T09-023](../../designs/technical/T09-query-editors.md#t09-023--the-addresses-of-traces)): `readFind` and `writeFind`, `readOne`, `readTwo`, `readMap` and their pairs; `useTraceParams.ts` has them as React state. It works on the pairs that the
shared reader leaves over, keeps every key that isn't its own (`saved` too), and leaves out what is as usual. Attributes and the `focus` of the map are written as TraceQL writes them, so a box for the text `"1"`
isn't the one for the number 1. What can't be read says nothing.

## The editor's language

`LANGUAGES.traceql()` gives the `QueryLanguage` for the text field: highlighting, and where a run failed. It has no completion, since every task has a control.

## The page that finds traces

`query/traceql` ([SRF-040](../../designs/product/04-surfaces.md#srf-040--requests-by-duration-come-first), T09-025). For users: [finding traces](../user/query-traces.md#find-traces). It is `client/src/pages/traces/find/`:

| Module | What it does |
|---|---|
| `FindPage.tsx` | The query, the selection and what the list is by, from the address and back; what is said once for all parts; the keys |
| `asks.ts` | What is asked for a query: the texts of the picture, the search and the list, whether the source can count it, and what a press makes of the text |
| `useFind.ts` | The reads, behind one gate of four, each with a state of its own |
| `bucketGrid.ts`, `paintGrid.ts`, `Durations.tsx`, `GridTable.tsx` | The picture: as numbers, on a 2D canvas, with the hand and the keys, as a table |
| `needsLook.ts`, `GroupList.tsx` | Which values need a look (T23-047, by `../needs.ts`), and the list |
| `slowest.ts` | The slowest of more than a search gives: a duration above which 50 to 990 are, by up to 12 counts |
| `slot.ts` | The condition that the box is about: where it stands, and where it stood when its only value is out |
| `TraceList.tsx` | The traces, each a link with `at` |
| `QueryCard.tsx`, `ConditionBox.tsx`, `ConditionForms.tsx`, `FieldTray.tsx`, `ValueTray.tsx` | The chips and the text; the box of a condition, made of the cards of the [query pages](explore.md) |
| `typed.ts` | What the box takes: words, `field:value`, an id, a query |

**The order of the reads** (`ReadGate`): the picture and the traces; attributes, and what splits these traces if nothing is remembered; the list; the day before. The picture waits for nothing but its width.

| Read | Asked anew | Over 7 days |
|---|---|---|
| Picture, traces, list, day before, our events | with the query, the time and a refresh | the list and the day before when somebody asks |
| Attributes, values, their counts, splits | after 5 minutes, or with another range as it is written | as usual |

- The picture has whole slices of time, so it may begin and end a little beyond the range; its axis says where. The list of traces has the range, or the time of the cells that are selected. A cell is at least 10 px wide, or 5 px where there would be under 30 columns.
- A sample at `t` is about the slice that ends there. The one at the beginning is of the time before, and isn't drawn.
- What the list is by is `by` of the address, else the last choice (shared with the lanes of one trace) if it has two values here, else the first of `splits`, else the name of the step.
- **Each answer is kept with what it was asked for** (`Asked`, `useLast` in `useFind.ts`): the query, the time as it is written, a selection, and its own from and to. It stays until the next answer or failure. Is it of something else than what is asked for now, it is drawn pale (`data-old`) with its own time and rates; after a refresh it isn't. The day before is compared only with the rows that it belongs to. An error in the query itself is said under its text, not by each part. The server's reasons `traces.two_steps`, `traces.by_hand` and `traces.filters_open` have words in `said.ts`.
- What an answer says of itself (`warnings`, `infos`) stands in its own part: under the list, beside the number of the picture, above the traces, in the menu of attributes. A day before whose count stopped early (`stopped`) isn't compared with; one with values left out is, and the list says so.
- A selection that cuts a cell or has time outside of the picture isn't counted by the picture: the search is asked for 1,000 then, and its answer says how many there are.
- Nothing in the head of the picture may move it while somebody drags: where the head is narrower than 640 px the tools of a selection have a line of their own from the beginning, which the hint stands in until then.
- A press on "only" drops the selection with the same step of the address, so pressing twice adds nothing.

Not built yet: what is different about a selection, who held each trace, and the picture in 3D.

## The page of one trace

Who held one request ([SRF-042](../../designs/product/04-surfaces.md#srf-042--who-held-the-request),
[T23 §4.3](../../designs/technical/T23-graph-trace-profile-and-hierarchy-panels.md#43-traces), [ADR-0099](../../designs/adr/0099-one-trace-as-columns-in-lines.md)). For users: [reading a trace](../user/query-traces.md).

A trace is read in an application worker of its own and drawn on a 2D canvas; the engine isn't loaded. No attribute is known by name: `ci:no-built-in-names`.

| Module | What it does |
|---|---|
| `traces/read/trace.worker.ts` | The worker: takes chunks of the body, answers with columns, facts and silhouettes |
| `traces/read/protocol.ts` | What page and worker say to each other. Times are ns after the trace began; a step is a place in the columns |
| `traces/read/columns.ts` | The lines into columns; one first step for all; a step's attributes when they are asked for |
| `traces/read/cover.ts` | What steps cover together, and how much of it lies before a moment |
| `traces/read/path.ts` | Whether each step was waited for, who held, the time in which that isn't known, own time (T23-040) |
| `traces/read/values.ts` | What can split the trace, and the rule that chooses (T23-041) |
| `traces/read/tree.ts`, `lanes.ts`, `findings.ts`, `silhouette.ts` | Children by start; lanes and levels; what stands out and the sentence, as kinds and numbers; how many work at once |
| `traces/read/calls.ts` | The steps as rows in the order of the calls, runs of like ones, and the hue of each (T23-042) |
| `traces/read/store.ts` | The page's side: one store and one worker for each reading, ended when the page leaves or when a later reading has a picture |
| `traces/draw/scene.ts`, `find.ts`, `paint.ts`, `took.ts` | Where lanes and steps stand; which step is where; the drawing; times as text |
| `traces/draw/rows.ts`, `paintRows.ts` | Which rows there are with some runs open, what is under the pointer; the drawing of the rows |
| `pages/traces/one/OnePage.tsx`, `Trace.tsx` | What there is before a trace, and why there is none; what is chosen, and the moment |
| `pages/traces/one/Lanes.tsx`, `lanesView.ts` | The canvas with its buttons and bar; what the hand does with it ([canvas tools](pan-zoom.md)) |
| `pages/traces/one/Head.tsx`, `Moment.tsx`, `StepSheet.tsx`, `StepTable.tsx`, `StepTip.tsx` | The parts. `StepActions.tsx` is the row of ways on from a step |
| `pages/traces/one/useBefore.ts`, `useLogs.ts` | What is usual and what changed before; the way to the logs. Read once all steps are here |
| `state/useOneTraceParams.ts` | The keys `split`, `step`, `view`, `at` (T09-023) |

### Reading

1. The body goes to the worker chunk by chunk, handed over, not copied.
2. After the last line of the tree (with steps left out: after `path`) the worker posts `trace` and `facts`: the page draws. Attributes come later.
3. The lines of attributes are kept as bytes. Each is read once for its values, and again when one of its steps is opened.
4. After `end` the steps' own attributes can split the trace, too. If the rule then chooses another one, the lanes change once.

A body without `end`, a line that can't be read and the line `error` are said above what came before them. A line may be broken off because the server's time ran out within it: if the next one is `error`, that is what is said.

When the connection breaks or the reading is stopped, the worker is told that nothing more comes: steps that were asked for too early are asked for again, and what isn't there "wasn't read". A fault of the worker's own code is an
error of its own (`work`), not a reader that couldn't start.

An own attribute is given up as soon as it can't be on 90 % of the steps any more, and has a byte for each step only from an eighth of them on: a trace may have thousands of keys that one step each has.

**Rules where the design leaves room** (the server's half has to do the same; `wire/fixtures/trace-held` and `trace-splits`):

- A step without the attribute changes nothing at a call, whichever side it is on.
- A step whose parent wasn't received, or that was cut out of a ring, hangs under the first step and is never on the path. Any step may have called it, so it makes the time that it covers unsure for whoever held it. If no step has a caller that was received, one is the first step and of several nobody is named.
- The heading names the step in doubt only if all of the time that it tells is that step's own; else it speaks of steps.
- Clocks of two processes differ, but no step begins before the one that called it. "Went on after the answer" is said only if a step ended later even when each process on the way began as early as that allows (`earliestEnd`).
- "For 310 ms of it nothing was recorded" is said only if the one who is named held all of that time. The gap is among the findings all the same.
- A step whose caller isn't known may have been called in any gap, so its time counts as recorded for every step. Where steps were left out no gap is told, and below their parent no attempts and no row.
- "Has waited" is the time since a step began less what it held itself.
- In the lane that the rest of over 24 values share, the sentence tells only errors of the step that it names.
- "Nobody waited for it" is said of a step or a lane only if that is known; else that it held nothing, or may have held it.
- While steps are missing, "nothing was at work" is said of the steps shown only.
- Two stretches of one step in a row are one.
- Steps that waited together and are the callers of others that did aren't told: those they waited for are.
- Of findings alike in kind, name and lane the longest stands for all.

### Drawing

Per lane the steps stand by start, with the latest end of each 64: only those in sight are visited. From 150 in sight a lane is a silhouette: the worker counts 4,096 slices of what is in sight and half as much on each side; until
the closer one is there the last one stretches. On a canvas over 2,450 px less stands beside the view, and what can't get finer isn't asked for again. The path is drawn step by step, those under a pixel joined; if that is over 4,000 shapes, those under two pixels, and so on. What is joined or in a silhouette is counted in the line
under the sentence.

A lane is as high as what it held, by a square root, at least 30 px (22 from 13 lanes on). If the lanes need more than the window has, the page scrolls.

`strengthRamp` gives each lane three colours: the hue for the path, its pale end for steps that wait, a step between for those that work beside it.

### Rows

If the best split has no score above 0, or `rows` was chosen (`split=rows`), the facts have `rows` beside the lanes: the sentence, the findings and "at work" go on by the lanes' values, which then are the names.

`TraceRows` is a list of lines, depth first. A line is a step, or a run: `-1 - k` for run `k`, with its steps below it. `shownRows` passes what is below a run that isn't open, and knows the row of each line, folded or not; so the path, the chosen step and a press are found by `rowOfStep`, whether the step has a row of its own or not. Runs begin at
8 (`RUN`); past 100 rows right below a step (`CROWD`) like ones are gathered wherever they stand.

Rows scroll in a frame of the browser's, the canvas sticks to its top and draws those in sight. Over the names the wheel is kept from the canvas tools, so the browser scrolls. A row is 24 to 30 px high by the number of rows while all runs are folded, so nothing jumps as one opens. The names have 36 % of the width, 178 to 360 px. Past 38 % of that no
row is set further in: its depth stands before the name.

**Bounds.** Of the 4,000 shapes of a picture at most 1,200 are bars of runs and 800 marks of failures in them; the path has the rest. What is over that is joined by `thinned`: neighbours of a row that share 2 px, then 4, and so on, until the canvas is one cell, so it ends whatever the trace is. Failures in a run are drawn last, or a longer step would
hide them: while the run is folded those below its steps, too. The number beside the cross is of the run's own steps.

`hueOf` gives the place of a step's colour: its lane, or for rows `rows.hueOf`, by what splits the trace, by kind or by name (`tells`). Of more than eight values the seven that held longest keep a colour, the rest shares the last. `legendOf` has the words.

### Numbers

100,000 steps: `bench:trace-worker-1e5` holds reading to 1.5 s in four shapes (batches, all below one step, doubtful steps and steps of unknown callers between calls), `bench:trace-lanes-1e5` the script of a frame to 8 ms, as lanes and as rows.

## The map of calls

`pages/traces/map/`, at `query/traceql/map` ([SRF-087](../../designs/product/04-surfaces.md#srf-087--a-map-of-calls), [T23-047](../../designs/technical/T23-graph-trace-profile-and-hierarchy-panels.md#t23-047--the-map-of-calls)). For users: [the service map](../user/service-map.md).

| Module | What it does |
|---|---|
| `../needs.ts` | `needOf`: what needs a look, the one rule of the map and the page that finds traces |
| `../reads.ts` | the reads that both pages have, `splits` and `tags`, and `ask`: a place at the page's gate, and one more try while the server is busy |
| `MapPage.tsx` | what the map is told apart by, and what stands there without one. It begins with what was found in this visit, or did best the last time (`usual.ts`, `pulsus-dash.mapSplits`, by tenant), or a choice from 50 requests, and asks for the whole of `splits` when the map is there; what it began with stays while it is among those. That `splits` failed isn't the same as that nothing splits: then there is an error and no map |
| `join.ts` | what joins over 60 boxes: the attribute and its value for each box, kept while the question is the same. One read tells them for all steps; what it lacks, or all when it is refused for too many values, is asked for by name, and so is only what is new after a refresh. An answer of 500 groups was cut: what it lacks is asked for again, five times at most; one that stopped early counts as not read. What couldn't be read is joined by distance, and `failed` says so |
| `useMap.ts` | the read of `calls`, then `join.ts`. A question without a map asks for 100 traces first (`isPart`), then for 1,000; for these at once after 5 s, or if the first read fails. `next` is the whole map while the first one stays, until `Map.tsx` finds that no box would move that is pointed at or has the focus, and calls `take`; the next refresh doesn't wait for that, and the sentence is that of `next` at once. Of the first map the whole one keeps only the order within a column (`orderOf`). `onceMore` (`reads.ts`) tries the first read, of `calls` and of `splits`, a second time after 1 s when the source failed (502, 503). A refresh waits until the answer before it is there, since a map may take longer than the interval. A failed one leaves the last map |
| `boxes.ts` | `mapOf(answer)`: boxes and lines, each with a key that is the same in every answer; what needs a look (`look`), what fails often in few calls (`few`), what only its callers see fail (`seen`), what may have been to it (`untold`, never added up, since one call may stand at several); `troublesOf` has all of these in one order, by which words, colours, list and table go; `usualRate`; what is `around` a box |
| `fold.ts` | at most 60 boxes. Single, in this order: what is chosen with those beside it, what needs a look or fails, what was single before. 16 places are left for joined ones |
| `tiers.ts` | the server's `tracefacts.Tiers` for joined boxes, over the same cases, `wire/fixtures/trace-tiers` |
| `layout.ts` | `columnsOf`: six columns and one for what nobody is known to call; the order by who calls them, without regard to the order of the answer. With the `places` of the map before, what was there keeps its column and order, for three answers that say otherwise; `withGone` keeps what is gone as long. `placed`: px, for a room; a map that needs more scrolls |
| `curves.ts`, `paintLines.ts` | the lines as cubics, which is nearest to the pointer, and their picture on a Canvas 2D |
| `chips.ts` | where the share of a failing call stands: on its line, as near to the middle as there is room beside boxes, other shares and other failing lines; without room on the rest of a box, never on a name. Of 12 at most. One whose line is where it was stays (`before`), so a refresh moves none that it needn't |
| `said.ts`, `words.ts` | the sentence as kinds and boxes, and all words of it |
| `asks.ts` | the queries that a box or line leads to. The map's own conditions may be met by another step than the box's, so it gets a `{ … }` of its own (`through`); `onlyThrough` has to do with one, or says why it can't |
| `Map.tsx`, `Stage.tsx`, `Side.tsx`, `MapTable.tsx`, `Head.tsx` | the page: the boxes are buttons over the canvas of lines, with one Tab stop |

- **Standing** (`scene.ts`, by [`BoxScene`](engine-3d.md#scenes-of-boxes)): lying, each box is where the 2D picture has it, also where that is scrolled; standing, a column is a floor and its boxes stand in rows. `view=3d` or `view=2d` is in the address; `view.ts` keeps it for this screen (`pulsus-dash.mapView`), so a map without the key, as from the menu, stands if the last one did, and a link to a flat map is flat for everybody. Without an engine `T` does nothing (`onCan` of `BoxScene`). The engine is loaded by the first turn.
- **What is chosen** is in the address by its value. Two boxes may have the same value (one that records and one that doesn't), and a joined box has none: which one was pressed is kept in the page.
- **Names** stand in the boxes without what three of four of them begin with (`sharedStart`); the key below the map says what was left out, and all else has the whole name.
- **The canvas is drawn again only when something changes.** The dashes run only for what is looked at, and not under reduced motion.
- The stub's map is in `api/stub/traces/estate.ts`: the eight places of its requests and 20 more; by `k8s.pod.name` it has 264 boxes.

## Tests

| Gate | What it covers |
|---|---|
| `unit:traceql-lex` | the tokens, and what the editor marks |
| `unit:traceql-chips` | each task with its exact text; what is read and what stays by hand; refusals; words; values and fields |
| `prop:traceql-roundtrip` | thousands of made-up queries, typed and by controls: what comes back is what was asked for, and each edit does what it says, judged by the steps that are found |
| `unit:traceql-meaning` | the judge itself: `client/src/test/traceqlMeaning.ts` reads TraceQL as the [made-up source](../development/testing-pulsusdb.md) does. `wire/fixtures/traceql/meaning.json` holds about 450 texts with the steps each finds, and `TestMeaning` asks the source the same |
| `unit:traces-params` | the keys of the addresses |
| `unit:traces-find`, `unit:traces-find-page` | the page that finds traces: its numbers and texts (`pages/traces/find/find.test.ts`), and the page in words (`FindPage.test.tsx`) |
| `prop:traces-box` | the box of one condition changes that one alone, in made-up queries (`find/slot.property.test.ts`) |
| `e2e:traces-find`, `e2e:traces-find-http`, `golden:traces-find` | the same in a browser, through the server, and as pictures |
| `unit:held` | whether steps were waited for, who held, and all sentences about it, over `wire/fixtures/trace-held`: `pages/traces/one/held.test.ts` |
| `unit:trace-read`, `prop:path-covers`, `unit:findings`, `unit:splits`, `bench:trace-worker-1e5` | the page of one trace in its worker: `traces/read/*.test.ts` |
| `unit:trace-rows` | the order of the rows, runs, colours: `traces/read/calls.test.ts`; what is under the pointer and what is drawn: `traces/draw/rows.test.ts` |
| `unit:trace-lanes`, `unit:trace-took` | where things stand, what is drawn and asked for, where the keys lead: `traces/draw/draw.test.ts`, `pages/traces/one/lanesView.test.ts` |
| `unit:trace-page` | the page in words: `pages/traces/one/OnePage.test.tsx` |
| `unit:map-layout`, `unit:sentences` | what needs a look, joining, columns, places, lines and the sentence of the map: `pages/traces/map/map.test.ts` |
| `prop:map-truth` | thousands of made-up answers: all that is said of each box is true, and nothing that is wrong is left out: `pages/traces/map/map.property.test.ts`. A seed that fails goes into `KEPT` |
| `unit:map-ways` | what a box leads to, judged by the requests that are found: `pages/traces/map/asks.test.ts` |
| `unit:map-page` | the map in words, by pointer and keys: `pages/traces/map/MapPage.test.tsx` |
| `unit:map-first` | the first map and the whole one, and what it begins to be told apart by: `pages/traces/map/MapFirst.test.tsx` |
| `unit:map-chips` | the shares on the lines, over thousands of made-up maps: `pages/traces/map/chips.test.ts` |
| `unit:map-scene` | the map standing: `pages/traces/map/scene.test.ts` |
| `e2e:landscape` | the same on the engine, in its suite: `e2e/service-map-3d.spec.ts` |
| `e2e:service-map`, `e2e:service-map-http`, `golden:service-map` | the same in a browser, and through the server: `e2e/service-map.spec.ts`, `service-map-http.spec.ts`, `golden-service-map.spec.ts` |
| `e2e:trace-page-http` | the same through the server: `e2e/trace-page-http.spec.ts` |
| `e2e:trace-page`, `golden:trace-lanes`, `bench:trace-lanes-1e5` | the same in a browser: `e2e/trace-page.spec.ts`, `golden-trace-lanes.spec.ts`, `perf-trace-lanes.spec.ts` |

After a change of the language in the made-up source or in the judge: `npx vitest run src/traces/query/meaning.test.ts -u` in `client/`, then `go test ./internal/pulsusfake/tracegen -run TestMeaning` in `server/`.

The stub has a request every four seconds, each drawn after one of two fixtures, and finds, counts and groups their steps by the conditions of a query (`api/stub/traces/found.ts`); what is written by hand it takes for true.

It also has the traces of the server's `tracegen` under the same ids, `7ace` and the number in 28 digits: 1 `typical`, 2 `wide` (100,000 steps), 3 `deep`, 4 `broken`, 5 `plain`, 6 `other`, 7 `over` (cut off), 8 `quick`. Only the stub has three of one service: 9 `single` (59 steps), 10 `job` (10,513) and 11 `parallel` (six workers with 1,000 queries each). The large ones
are made in the browser when they are opened (`api/stub/traces/large.ts`), by a small writer of lines (`build.ts`) that tests use for any tree.
