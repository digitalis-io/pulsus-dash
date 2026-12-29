# The dashboard importer

`client/src/import/` turns a dashboard of the common open format into a board spec and a report (#888). It is pure
TypeScript without any request of its own: the command line runs it in Node, and the browser can load it as a lazy
chunk. It isn't part of the initial load. The server never reads a source file
([ADR-0091](../../designs/adr/0091-one-dashboard-converter-in-the-client.md)). For its user there is
[Importing dashboards](../user/import.md).

**The leading rule: a number, a state's colour or a selection that may differ from the source is never reported as
exact.** When a rule isn't certain, it adds a note that makes the panel approximated.

## From a file to a board

```
text ─ readSource ─▶ SourceBoard ─ variableQuestions ⇄ the server ─▶ answers
                          └──────────── convertBoard(board, answers) ─▶ [{ spec, report }, …]
```

| Module | What it does |
|---|---|
| `read.ts` | limits, then `JSON.parse`; every form of the format as one `SourceBoard`; the key and the hash |
| `json.ts` | typed reads of own members; a member of another type is its default |
| `variables.ts`, `texts.ts` | variables, and the questions about their values; what a text box is |
| `refs.ts`, `queries.ts` | where a query text refers to variables; texts, macros, packing |
| `promShape.ts` | the labels a PromQL result keeps, whether it is a scalar or one bare selector, by the editor's parser |
| `legacy.ts` | the oldest panel kinds rewritten as the current ones, with their own defaults |
| `panels.ts` | one source panel as one or more of ours |
| `settings.ts` | which settings each kind of panel reads; every other one that is in the file gets a note |
| `links.ts` | links without users, passwords and tokens |
| `lineStyle.ts` | the style of a time chart, of the panel and of one series, by one mapping |
| `options.ts`, `fieldConfig.ts`, `thresholds.ts`, `units.ts`, `tables.ts` | the parts of a panel |
| `ownSteps.ts` | thresholds of single series: which are ours, and what of them is lost |
| `mappings.ts` | value mappings, and the steps of thresholds as ranges of them |
| `names.ts` | the names that a panel's queries can give to its series |
| `layout.ts` | 24 columns and rows of 38 px as 12 columns and rows of 52 px |
| `convert.ts` | the board; its check and repair |
| `report.ts` | `CONVERTER`; the notes and their ranks, verdicts, the report's limit. The texts are in `i18n/messages.import.ts` |
| `jobs.ts` | from a file to the boards of a run, with the questions about variables |
| `importer.worker.ts`, `importerClient.ts` | the converter in a worker, and the page's side of it |
| `run.ts` | import, replace and undo against the boards API, for the command line and the screen |
| `command.ts`, `scripts/import-boards.ts` | the command line; the script has its files and terminal |

`convertBoard` never throws. What it makes passes `checkBoardSpec`: a panel that is refused becomes a text with its queries, a
variable that is refused is given up, another member goes, each with a note. A file with more than 200 panels or 50 sections gives
several boards, "Title (1)", "Title (2)", …; the key of the second is `<key>#2`.

## The screen

`pages/import/` (#888 part B) is loaded on demand by `BoardDialogs`, so every place that can open New board can open it: the dialog
`{ kind: 'import', folder, files? }`.

| Module | What it does |
|---|---|
| `importRun.ts` | `ImportRun`: the files, what became of each, the runs and Undo, without React |
| `ImportDialog.tsx`, `ImportList.tsx`, `ImportDetail.tsx` | the dialog, the list, one dashboard |
| `ImportReport.tsx`, `BoardMap.tsx` | the report and the small board, also for `BoardReportDialog.tsx` (a board's menu, `GET /boards/{uid}/import`) |
| `text.ts`, `i18n/messages.importScreen.ts` | its words, and failures in words |

**The rules are `run.ts`'s, for both.** It gives a reason as a `code` for the screen and as a text for the command line. The screen's requests go
through `Api.raw`, so the session's gate holds them as any other call; the stub answers them in `api/stub/imports.ts`.

**A run and its record.** `RunRecord` holds what a run made. `pending` is the request that is out; if it never gets an answer and the run goes on, it
moves to `lost`. When the run is tried again, `importAll` first looks for what these made: it isn't made twice, and goes into the record as `unsure`, so
that Undo names it. The record has the folder and version of each board: Undo keeps one where either is another now. The screen keeps the record in memory while the dialog is open; the command writes it to the run file.

**The worker.** It converts one file at a time and asks the page for variables' values, so it sends no request. A file that takes it more than
`CONVERT_MS` (30 s, without the server's time) costs that file: the worker is ended and the next file gets a new one. Its questions may take
`ASK_ALL_MS` in all; the rest counts as not answered. A question
that had no answer is asked once more when the board is imported.

## An untrusted file

- At most 8 MiB, brackets at most 64 deep (counted before the text is parsed), 1,000 panels.
- Members are read with `Object.hasOwn`, and no object is built with keys of the file but by `JSON.parse`.
- **No regular expression of a file is compiled with `RegExp`.** The portable subset of [fields](fields.md) decides, and
  `vis/regexVm.ts` runs it in linear time; `capture` gives the first group.
- A query over 16 KiB, or a panel with more than 100 queries, isn't converted: it is a text. Each pattern is compiled once, and
  what looks around an offset does so in one pass.
- **Credentials.** Links in the report and in all members of a panel lose their user, their password and the values of query members with
  the name of a credential (`linkCredentials`); where a setting chooses by such a text, the panel is approximated (`settingCredentials`). A
  link in the report has no values of its query at all. In a query of metrics or logs the same goes for its strings and comments, up to the
  end of the string or line (`queryCredentials`, approximated); a matcher such as `token="b"` stays.
- **A text in a language that doesn't run here is never cut**, since nobody can parse it. With any sign of a credential (`mayHoldSecret`: a
  word such as password or bearer in any spelling or escaping, any name of `CREDENTIAL_NAMES` before a value, a link with a user, a long
  random-looking string) the whole text is left out,
  and only the type of its source is named (`textLeftOut`). That goes for panels and annotations; the query of a variable of such a source
  isn't in the board or the report at all. False alarms are meant to happen. A secret in a link's path, or a short one without any sign,
  isn't recognised.
- At most 500 variables are read (`variablesCut`).
- Arguments of notes, and what the command prints, have no control characters. The command takes the cookie and whatever looks like an access token out of every message, and
  refuses one that no header can hold before it sends anything.
- Text goes through `convertImportedText`, and is drawn by the sanitising renderer like any text panel.
- `convert.fuzz.test.ts` changes the fixtures at random 5,000 times: each gives a valid board with every panel.

## Notes

`NOTES` in `report.ts` gives each code its rank, the worst first:

| Rank | When |
|---|---|
| `missing` | the panel couldn't be converted |
| `approximated` | a number, a state's colour or a selection may differ |
| `look` | something isn't drawn, or drawn otherwise; the numbers are the source's |
| `info` | nothing differs, or only the step, which follows the width of the chart in both. Also `exemplars`: the source's editor writes that switch by itself, and only a store with exemplars would show any |

A panel is exact without a note of the first two ranks. The report counts those with a `look` note apart. A variable's note stands
once, at the variable, with the number of panels that use it; each of those panels has the note `variable`. Original
texts of queries that were changed or dropped are in `queries`. Over 480 KiB the longest of them go first, then lesser notes, and `cut` says how many.

Reports are stored for good. So a code keeps its meaning and its rank; for another output raise `CONVERTER`. A `--replace` that gives the
same board writes nothing: that board keeps its old report and converter number, also when only the notes would differ.

## No setting without a word

`settings.ts` has a catalogue for each kind of panel here: the settings that are **read** for that kind, those that only change the
**look**, and those without any effect in the source. Whatever else a file sets makes the note `settingValues`, which is
approximated: nobody knows what it does to a number. A value that is the source's default says nothing. The oldest kinds, with their
settings beside `type`, have catalogues of their own (`OLD`).

`settings.test.ts` holds this up: it changes every listed setting of every kind, and every member of each panel of the fixtures, and the
board or the report must be another one. So to read a setting in one kind more, add it to the `read` of that kind only.

## Mapping

### Panels

| Source | Here |
|---|---|
| time series, old graph | `line`; an old graph by series → `barchart`, as a histogram → `histogram` |
| stat, single stat | `stat`; with a gauge → `gauge` |
| gauge, bar gauge, bar chart, histogram, pie and its plugin, logs, heatmap, state timeline | the same kind; a pie has no `pieStyle`, so it is a dial |
| status history | `stateTimeline`, approximated |
| table, old table | `table` |
| text, dashboard list | `text`, `boardList` |
| any other kind with a metric or log query | `table`, approximated (VIZ-062) |
| only SQL, traces or profiles; a kind we lack without a query; a query of a reserved name such as `ALERTS` | `text` with the queries, missing |

**Descriptions** (`describe`, on the first panel that comes of one). Line feeds alone, other controls out, variables as in a title, then
`convertImportedText` and `scrub`, as the content of a text panel. Its notes: `descriptionHtml`, `textFrames` (an embedded page became a
link), `linkCredentials`, and `descriptionCut` over 2,000 characters. Without one of these nothing is said. Reports of converters before 8 have
`panelDescription`: boards had no descriptions then.

**Settings of single series.** Decimals, no-value text, names, units and limits of a series become overrides of `vis.fields` on every kind that
takes them (`FIELD_KIND_PROPS`); a bar chart and a pie have one unit and one scale, so a unit of a series is said there (`overrideValues`) and its
limits too (`overrideDropped`). In the source the thresholds judge a value in any unit; here they do not reach a gauge's tile of another unit
than the panel's, which `overrideValues` says ("thresholds of another unit"). Percents stay such a tile's where it has both limits of its own; else it has them as values of the source's limits, the panel's (`sameLimits`). Thresholds in percent are a share of each series' own limits
in both ([below](#thresholds)); on a line they are values of the panel's, so a series with a `min` or `max` of its own has them said ("thresholds in percent of its own limits"), and so has one on a stat whose unit takes the limits away. The fields of a bar chart over a table's rows are its columns, not
its bars: only the decimals and the no-value text of all of them are carried. A heatmap, a histogram and a state timeline take no
settings of fields ([why](fields.md#what-each-kind-takes)): their decimals, no-value text and overrides are each said (`decimals`,
`noValue`, `overrideDropped`, `overrideValues`).

**Colours** (`colours.ts`, converter 10). A name, a hex or an `rgb()` text becomes the series colour that is nearest **in hue** (OKLab), in either theme;
one that the source surely shows as healthy (`colourState`, such as a yellow-green) only one that doesn't read as trouble, so green and not olive;
white, grey and black are none. A series' colour is an override; neighbours that only colour a name are joined (`joinColours`) into one anchored,
escaped pattern for each of our colours, or several where 200 characters don't hold them. An old graph's colours by series name go before its overrides,
which win in the source too. One colour for a whole panel is a stat's and a bar gauge's `defaults.colour`, and on a line, bar chart and pie an override of all numbers; a stat whose
figures are in the text's colour has `colourMode: 'none'`. **One step** (converter 11): a stat coloured by thresholds of one step, in a colour that is no
state, has that colour as a fixed one (`oneColour`), under all the rules here; one without a hue only where no override or mapping brings a colour or steps (`coloursSome`). An
override with steps of its own takes the panel's one away. Where it isn't kept, `fixedColour` says so. Said and not written: a colour without a hue, a scheme on any kind but a bar gauge, a red, orange or yellow on a stat, and
every colour where thresholds are in force on tiles, bars or slices, since a state wins here. **What the source can paint in a state's colour never gets a
colour here:** a field that an override puts back on thresholds or, but on a bar gauge, on a scale by value, one of whose value mappings a coloured one is lost, in any order, and a red, orange or yellow
that has no place here. Whatever may be such a field counts (`mayMeet`), the panel's one colour included, since no override here can take it back. Lost states are
`overrideValues` (`color thresholds`, `color` for a matcher by value) or `mappings`, so the panel isn't exact. Another colour without a place here, or a scheme, takes away only what it surely covers
(`surelyCovers`). Names are joined only where ours are the source's: on a line, or with a legend name, and never a
name in label form. Over 32 overrides the colours go first, the earliest of them first, with any earlier colour that would come out in their place
(`cutOverrides`), so a series has its colour or none; that is `overridesCut` too. **By value** (converter 16): every `continuous-*` scheme of a bar gauge, the panel's or an override's, is `{ mode: 'value' }`, our one ramp (`isScheme`), with the note `colourScale`, a look. By a matcher that nobody can place it takes every colour away, since the scheme may have a red.
Several colours of the source that are
one of ours are told apart (`apartColours`, converter 12): the first keeps it, but of ochre, coral and olive the one that is worst in the source, so a yellow gives ochre up to an orange in any order. Each other
takes the nearest one that no colour of the panel has. A red, orange or yellow takes only one that reads as at least as bad and at most one step worse, so a yellow never becomes coral;
any other colour takes none of those. How bad a colour is, its state in the source says; our colour only where that has none. Where none is left, or more overrides than 32 would come of it, they share one, said once for each panel (`coloursShared`).
**A name that no series has** (`names.ts`, converter 13). Files keep colours of queries that are long gone. Before anything reads the overrides, `withoutAbsent` takes the colour out of a `byName` override
(an old graph's `aliasColors` and `seriesOverrides` too) whose name none of the panel's series can have: it takes none of ours, is not written and not said; what else the override sets stays. Only where all names are sure:
every query that is shown is PromQL or LogQL that gives values, in the format `time_series` or none, and its legend text is plain, or has fixed text before or after its labels, which a name must then start and end with. Everything stays as it is with
an automatic name, a legend of labels alone, a variable or an escape in a legend, a query of another language or an expression, a table or buckets, a transformation that isn't switched off, a `displayName` anywhere, rows or chosen fields as values, or a comparison in time.
And a colour stays whose name has a variable, an escape or braces, is a field's own (`Value`, `Time`), is a given name with a number or a word in brackets after it, or can be a metric of a query; so do those by pattern, type or query.

**The legend** (`options.ts`). A time chart's (`chartLegendOf`): the place, the values as `columns`, and `sort`; what a board has by default isn't
written. A table without any of our four values is a list of names at the same place. The source sorts only its table, by a column that the table
shows: any other sort is said, as is a value we lack, such as a total (`legendValues`). An old graph's sort goes through the current form (`graphSort`);
one of a hidden legend, or a direction without a column, says nothing. Bars and a histogram have legends of their own below the chart
(`legendOf`; `legendPlace` where the source's is at the right); a pie's stands beside it. Before converter 9 a time chart had `legendPlace` and
`legendValues` too.

**The style of single series.** On a line, each `custom` setting that the board can hold becomes `set.style` of its override (v34): the
transform, stacking and its group, draw style, line width, dash, fill, gradient, interpolation, points, bars and nulls. `styleOf` maps a
panel's settings and those of a series alike; `ownStyle` keeps what the override sets, with a default written out, since the panel says
something else perhaps; `settle` then works out what follows from several overrides together. The series overrides of an old graph are rewritten first as the source itself rewrites them (`legacy.ts`).

- **A mirrored series** (`negative-Y`) is drawn below zero in both. Tooltip, legend, table and alerts have its own value, in both. A threshold
  below zero in such a panel is about the drawn value there and judges the value itself here: `overrideValues` says so.
- **Stacks.** The source stacks bars, points and each shape of line apart, and takes the shares of what is below zero of their own sum. Here one
  group is one stack, so such a series gets a group of its own ("A bars", "A mirrored"). A series can have its stack, its mirror and its shape
  from different overrides: `settle` works the group out for each set of overrides that can meet, where the matchers can be judged (`within`:
  a name against a pattern, one text inside another). If a later override would undo it, one more follows them all. Two that nobody can judge,
  and whose meeting would be drawn otherwise than in the source, are said: `stackUnsure`, and `gradientUnsure` for the fill that a gradient is of.
- **The right axis.** A series there beside left ones is a plain line here (T27-010), so the look of the panel is lost on it: `rightPlain`.
- **Still said:** a series that leaves a stack in percent or enters one (one axis there, two here), `constant` as the transform, a band between two
  series, colours without one like it here, a series hidden from the chart, legend or tooltip. A style of series that can't be found is a lost look, unless it moves them.
- **An old graph's axis decimals** are `axes.left.decimals` and `axes.right.decimals`, and those of the values of each side when the panel has none.

**A kind that draws the answer.** The board decides by the language and the answer what a kind can draw, and shows a message for the rest. The
converter asks the same rule (`logPanelPath` in `boards/logPath.ts`): a query that answers with log lines becomes a logs panel, whatever the
kind was (`kindChanged`), and a logs panel over a metric a line. A heatmap whose queries have no buckets is a line, and a number under a
histogram gets `vector(…)`. Lines and metrics of one panel become panels of their own. `drawn.test.ts` gives every panel of the fixtures, and every
kind with every kind of answer, to `panelView`: a message instead of data is a fault.

A log query whose matchers all take the empty text is refused by the store. When only an All of `.*` makes it so, that All becomes `.+`
(`varAllWide`); when a variable lists nothing, or can't, the panel is a text (`logSelector`, missing).

**Places.** The source closes gaps when it opens a board: from the top down each panel moves up until it touches one above it. `layout.ts` does the same in
each section before it scales the grid.

**Names.** A variable in a series' name has its value of now. In the title of a panel or section (`titleText`) a variable that the board has stays one,
by its name here, without a note: the board shows what is picked. Written in instead is
- a value that the panel's own queries have for good, since the panel doesn't follow the variable;
- what a variable has picked that the board doesn't have, because no query uses it or because it is a data source: a value, `a, b, c +4` or "All", never
  the pattern that the queries have (`VarPlan.said`). In a section's title the note `sectionTitle` says so.

The note `titleVariable` is left for a name that nobody knows a value of. Titles are written last (`titledPanel`), when it is known which variables a
board, or each part of a split one, has.

A member that the file leaves out has **the source's** default: `fillOpacity: 0` and `lineWidth: 1` are written, since ours differ.
Old kinds have their own: a single stat shows the average.

### Value mappings

`mappings.ts` (converter 14). In the source as here the first mapping that takes a value counts, whole.

| Source | Here |
|---|---|
| value, a number | `value`; only one written as the source writes numbers (`007` takes none there) |
| value, a text; pattern; `empty`; `true`, `false` | in a table's label column `text`, `regex`, `text: ''`, `text`. On numbers nothing: they take none there either |
| range, ends included | `gte`, `lte`; equal ends a `value`; the wrong way round nothing. An end without a number: below |
| `null`, `null+nan` | the no-value text, before `noValue`. A series with a list of its own that has none gets the panel's `noValue`, and a series' own `noValue` under the panel's mapping goes. Where another override may meet it, or there is no text, `mappedNull` (approximated) says so |
| `nan`; what lies beyond ±1e15; the 33rd; one that nobody can read | lost. A trouble's range that ends beyond 1e15 is open |
| green, yellow, orange, red in any shade | the state |
| another hue | one of blue, magenta, teal and violet (`mappedTokens`), told apart from each other and from the panel's own colours. Never our green, which reads as healthy |
| white, grey, black | no colour; without a text lost |
| a text | one line of 64 characters |

- **Lost** is `mappings`, approximated, with what it took and showed. If it had a colour, its fields get no colour of their own (above). If all coloured ones have a place, the panel's colour stays.
- **A lost mapping never gives its values to a later one**, which could be green where the source is red. For numbers the later ranges are cut round it; after one that nobody can read none counts. Of texts a later pattern goes too, unless
  the lost ones are texts that can stand for themselves (`"0"` as "0"). A label that is empty is of the first pattern that takes it, so no later mapping of the empty text has it.
- **Nor to thresholds that call them healthy.** For the values of a lost mapping that had another colour than green a list ends in a mapping to Unknown, only where the thresholds are fine (`gap` in an entry). The
  same goes for lists that are left out as a whole; and their fields lose their own colour.
- **A list is read up to 2,000 mappings, and until ours is full.** The rest is lost as it is, so a hostile file takes no time.
- **Releases of the source differ.** An open end is open from release 12 on and was 0 before. A schema tells which release saved the file last, not which one shows it, and a new one reads an old file as open. So only schema 42 and later,
  and the nested form, are surely open. For every other file, and for old lists (their order, an empty end, `1.0` as a number), both readings are made, and each value has the one that looks worse, else the newest (`worstOf`);
  `mappedReleases`, approximated, says where they differ. A warning of one reading gives way to a worse step by thresholds, so it is split at the steps; its neighbours of one look are one again, and the list is cut to 32 once more.
- **A table over 32 columns' settings**: where a column loses its list, the table's own mappings of that kind (numbers, texts) go too, the thresholds stay, and the values that lost a colour are Unknown (`withoutLists`).
- **An infinite value** takes no mapping here. Where a range without an end gives it a colour in the source, `mappedInfinite` (info) says so, or `mappedState` if the thresholds call it something else.
- **`mappedState`**, approximated: the source hides a state by a colour, and here it shows. White or grey where the thresholds give any state; another hue where they give one that isn't OK, or on a gauge; a state's colour on
  a line, which has the texts alone. **`mappedLook`**: icons, cut texts, white and grey.
- **An override's list** is in place of the panel's, an empty one too. Where an override with mappings can't be placed, or more than 32 are cut, the lists it may replace go as well: "1 is Healthy" of
  the panel would be wrong for its series. In a table, one that matches no known name takes the texts for labels; one by type or by an unsupported pattern takes all.
- **A pattern** writes over the part of a text that it finds. So one that doesn't take the whole text, or a text with `$1`, keeps its colour alone.
- **Old texts** (`value`, `from`, `to`) have no colour. Where one begins with a number whose step has another state than the value, releases of the source differ: the worse of the two, and `mappedState`.
- **A figure in the text's colour** (`colorMode: none`) and a table's cell without a coloured type show the text alone in the source, so the mapping has no colour here.

**Not told:** steps that aren't in order in a file. The source stops at the first one above the value, here they are sorted, for thresholds as well. Its editor sorts them, so only a file that was written by hand has it.

**In a table** the mappings of all columns are read twice, for numbers and for labels. The source reads a label such as `shard="0"` as a number, ours never does (T28-005): `mappedLabels`, once, at `mappings`,
unless surely no label column shows them. It also says a pattern that takes an empty label (`.*`). A column whose cells have a colour where the others have none, or the other way round, gets a list of its own.

**Steps that thresholds can't say** (`needsRanges`), on a stat only, become ranges after each list of the panel: a hue that is no state, an edge at 0, or neither rising nor falling. There are no `vis.thresholds` then, and the note is
`thresholdsMapped` (info). A mapping without a colour gets that of its step. Thresholds stay, with their notes, if a mapping without a colour spans two steps, over 32 would come of it, or an override has a colour or steps of
its own. An infinite value takes no mapping, so it has no state there.

**A state timeline** has mappings of its own (`options.ts`), with the same colours: a hue that is no state is never one that reads as trouble. One without a colour takes one that is free; when none is, `coloursShared` says it. Its ranges end below their upper edge, so an end that is included is the next double above it (`stateMatches`); up to 0, whose next one is 1e-9 here, 0 has a mapping of its own.

`mappings.test.ts` compares 10,000 random panels, 4,000 with overrides and 5,000 lists of labels with the source's rules, written down apart (`test/randomInts.ts`; a test says how many differ).

### Thresholds

Green is ok, yellow watch, orange degraded, red failing, in every shade, by the colour's hue. Any other colour counts as ok,
approximated when it stands beside a state.

The source has a state from `v ≥ step` on. States that get worse with the value become `above` with the same steps. States that
get better become `below`, which here fires at `v ≤ value`. So each gets the largest double under its edge, and the label `< edge`: with "red,
green from 1" the value 1 is healthy. An edge of 0 becomes −1e-9, approximated. If they do neither, they are kept only
where no healthy value would get a state. A stat has ranges in these cases (above). A step at the same value as the next one is nowhere, so its colour isn't said. An old graph's `gt` and `lt` are both strict.

**Steps in percent** (converter 15) stay percents on a stat, a gauge and a bar gauge when the limits or a unit in percent give a span (`thresholdsAssumed` where it is the unit's), so each series is judged by its own. They become values
(`thresholdsPercent`) on another kind, outside 0 to 100, and where the state is below an edge: such a step is the largest double under it, which a percent can't be sure to be. The value is
`min + (p × (max − min)) / 100`, rounded to 15 digits of the larger limit (`percentAt`), so that 55 % of 0 to 100 is 55, and 99.9 % of 0 to 1 is 0.999 and not a little over it. A series with limits of its own then
has its own values.

**Thresholds of a series' own** (`overrideSteps`, converter 15) become `set.thresholds` on the same kinds. In the source a series is coloured by thresholds only where the last override that says something of its colour says so, or the
panel, and its steps are the last override's that has some. So an override that puts a series back on thresholds has the panel's as its own. They are ours only when that is sure for every field of the
override, and no later one may give one of them a colour, since a state goes before a colour here. Else they are lost (`overrideValues`), and so are steps that ours can't say, such as red whatever the value.
**No value may look healthier for it:** what lost steps call bad is Unknown in that override's list of mappings, wherever a set of thresholds that may be in force would call it healthy (`troubleIn`, `judgesOfLists`), under a mapping without a colour too.
The part of steps that ours leave out (`thresholdsMixed`) is lost in this sense (`leftOut`), a column's of a table too. What a percent is of goes by the unit, min and max of all overrides together (`limitsOf`), whichever of them sets the steps. `together` looks at every combination
of up to five other overrides that say what judges a field; past that there may be thresholds that nobody looked at (`Judges.others`), and everything that is lost is Unknown, whatever the known ones say.
`fieldThresholds.test.ts` compares 6,000 random panels with the source's rules, series by series and value by value.

### Queries

| Source | Here |
|---|---|
| `[[v]]`, `${v}`, `${v:regex}`, `:pipe`, `:raw` | `$v` |
| `l="$v"`, where `v` can have several values or All | `l=~"$v"`; fixed text beside it is quoted |
| a reference where the server takes no picked value: a metric's name, a grouping, a function's argument, a pipeline stage, a class of a regular expression | its value now, approximated |
| a name that the board doesn't have | plain text, as in the source: `\x24name` |
| one bare selector | in parentheses, so that a counter isn't shown as a rate. The line break before the last one ends a comment |
| `topk`, `bottomk` | `rankBy: "step"` |
| a pattern of a filter or an override | without slashes it is of the whole name, `^…$` as the source has it; with slashes it is found anywhere |
| what a data source speaks | `sourceLang` in `sources.ts` decides it alone, for panels, queries, annotations and variables: by the exact name of a type, stated by the query, the panel or the variable that chooses the source. A type that nobody knows never runs as metrics or logs, whatever its name or text looks like |
| a query of no stated language | logs if it has a pipeline or compares a selector with a string. A selector without a metric's name can be either: approximated |
| a query without a text, such as one with members | the type of its source and the names of its members, never a value: `queryDropped` or `sqlOnly` |
| more than four queries | on a line whose PromQL queries all have legends: packed into four, as `label_replace((q), "import_name", …) or …`; else split over panels. Parts of a stack aren't stacked |
| math over refs | an expression, approximated |

**Minimum steps** ([ADR-0092](../../designs/adr/0092-a-minimum-step-and-a-data-interval.md)). The source's `$__rate_interval` is `max(step + scrape, 4 × scrape)`,
where `scrape` is the query's own minimum step, or 15 s. The panel's only raises the step, and only for queries without their own. So a query's own
minimum becomes its `dataInterval`, the panel's becomes `minStep` (left out when every query has its own), and the macros stay as they are. A
minimum that is one variable of the board stays that variable, if its value now is a duration that the setting takes.

A panel is exact when the minimum that counts for each query is the same step of the ladder. Otherwise, said only of queries whose text uses the
step:

| | Note |
|---|---|
| 45 s, which gives 60 s here; or another query of the panel, or of the same packed one, has a longer minimum | `minStepUsed`, with the step |
| under 15 s or over a day | left out, `minStepRange`. A panel's under 15 s changes no rate window |
| a variable that the board doesn't have, or whose value now is no such duration | its value now is written in, or nothing; `minStepUnsure` |

Log lines have no step and get no setting. A macro of the step in a panel with its own number of points (`maxDataPoints`), with a step factor, or in
a log query with a step or a resolution is approximated. In a log query `$__rate_interval` always is approximated:
the source's window there isn't certain. Reports of converters before 4 have `minStepInterval`, `minStepRate`, `minStepRateLeft` and `minStepWindow`: those
wrote the minimum into the text.

### Tables

A join by a field becomes `joinBy` with the field and every other label that all queries keep by their outer `by`; those that the source
hides are hidden. Merge becomes `joinBy` when all queries have the same labels. Hidden columns, their order, sorting, widths,
alignment and cells are carried. A column's name, unit, decimals and no-value text become an override of `vis.fields` by its id
here (`Value #A`, `Last #A`, a label); a name set on the column goes before one of a transformation. A unit that all value columns
share is the panel's. A date is one of `dateTime`, since the source counts milliseconds; one written in another form there is
named, and an age ("3 hours ago") stays a number, approximated. Rows of several queries one after another share one column: names
and differing units are named and not carried there, and only what all queries say of a column is kept. An old style's date is a
date here too; a name made of its pattern's groups (`$1`) is named and left out. The table's thresholds are kept when every value
column is coloured by them; else, and where the table's are percents that a column's own Min, Max or unit makes other values, each coloured column has its own, or the table's as its own (converter 15), as values. Those of a label, of an old style, and of queries that share one column and differ are said (`columnThresholds`). A column is found by the name that the source shows: that of
its calculation in an old table ("Current"). Of old styles the first that matches counts, of overrides each. One that matches no column is
named. A range query without a calculation is a table with a row for each moment and a column for each series; hidden columns and joins
are approximated there, order, widths, footers, sorting and the names of values named; the units and decimals go to the columns of each
query.

### Variables

What a variable becomes depends on what it lists now. `variableQuestions` gives the next questions, `label_values(…)` with the values of the
variables before it, until there are none.

| Answer | Then |
|---|---|
| values | the variable with its saved selection, if that is still listed |
| `[]` | the source has an empty text there and finds the series without the label. Here: All as `.*`; negative matchers compare with `""`. One more question, `label_values(label)` over everything, tells whether any series has the label: if none has, both find the same now (`varNoLabel`, info), else approximated |
| `null`: not asked, or the question failed | the variable as it is, approximated: a panel stays empty if it lists nothing |

The selection is the saved one while it is listed. Else it is All if the variable has it, as in the source, or the first value.
A variable that the source never refreshes keeps its saved list.

Saved ad hoc filters aren't applied, so every panel that reads their source is approximated. So is a panel that reads another source of
metrics or logs than most of the file's.

A filter of the values becomes a matcher in the variable's query. One that keeps a part of each value gives a fixed list. All is
the custom value or the filter; else the values that the variable lists, as in the source (`allMode: "listed"`,
[boards](boards.md#all-as-the-listed-values-888)). The note `varAllWide` is left for a custom value that is too long to carry, for a list that is
known to be too long to send, and for an All of `.*` in a log query (above, "A kind that draws the answer").
Constants stay. More than 32 variables are written into the queries.

**Text boxes** (`texts.ts`, converter 17). The source writes the text into a query as it is, so in a pattern it is a pattern and elsewhere itself. A box is a
[text variable](boards.md#text-variables-888) by its uses in all queries of the board, those of other variables too (`TextUse`, gathered as the texts are converted;
`textKind` decides, and the board is converted again when it isn't what was assumed):

| Every use | Then |
|---|---|
| in a pattern (`=~`, `!~`, `\|~`) | `text` with `pattern`, if the saved text is an expression of its own |
| in a pattern with the format `regex`, which escapes the text; other uses may be bare comparisons | `text`, which is sent escaped in a pattern |
| in a comparison (`=`, `!=`, `\|=`), or outside strings in PromQL and as a minimum step while the saved text is a number or a duration | `text` |
| both, or a place that takes no value (a function's argument, a stage, a class, a range of a log query), or a saved text over 200 characters or with a control | the saved text is written in, `varText`, approximated |
| one where the text wouldn't mean the same here (`textPlace`, below) | the same |

The saved text is the default. The formats `pipe`, `glob` and `raw` write one text as it is, so they change nothing; any other is said (`format`).

The source puts the text into the query before anything is read. Ours is one unit of the pattern, `(?:text)`, whatever is around it. The two differ, and the text is written in, when

- a quantifier follows, also behind flags: `$q+` with `ab` repeats the `b` there and `ab` here;
- the text stands in something that isn't at its end: a class, a count (`x{$q}`), an escape (`\\$q`, `\x$q`, `\p$q`, `\0$q`), `\Q…\E`, the head of a group (`(?$q:a)`), or beside a brace, where the server takes no value;
- in a longer pattern, the saved text has alternatives or flags in no group (`x$q` with `a|b` is `xa|b` there), starts with a count, or ends in an open escape, count or brace;
- it is escaped (`regex`) after a flag `i`, which a plain text doesn't follow, or in a comparison;
- the saved text has the string's own quote, or in double quotes an escape that the string would read (`\\d`), or the string has a backslash of its own before it.

What a variable written in beside it brings counts too. Whether a text box can stay is decided with the saved text: alternatives or flags that somebody types later into `x$q` are one unit, as in
every text variable. `npm run text-import-fixtures -- --write` writes random patterns and texts that stayed variables to `wire/fixtures/plan/text-import.json`, and `TestImportTextPlaces` checks on
lines of both expressions that the planned query finds what the source's does.

## Adding a rule

1. Add it to a source in `api/fixtures/dashboard-import/`, or write a new one by hand. **Never copy a real dashboard.**
2. If something may differ, add a code to `NOTES` and its text, and a row to "never exact when unsure" in `panels.test.ts`.
3. Write the boards anew with `UPDATE_IMPORT_FIXTURES=1 npx vitest run src/import/convert.test.ts`, and read the diff.
4. Raise `CONVERTER` when boards that were imported before would come out otherwise.

The server's validator checks the same fixtures (`go test ./internal/spec -run ImportFixtures`), and with `PULSUS_BOARD_DIR` every
`*.board.json` that `--out` has written.

Design: [T28](../../designs/technical/T28-field-configuration-and-import.md) T28-009 and §4.3,
[04](../../designs/product/04-surfaces.md) SRF-025, [05](../../designs/product/05-visualisation-catalogue.md) VIZ-060, VIZ-062, VIZ-142.
