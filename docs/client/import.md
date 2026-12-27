# The dashboard importer

`client/src/import/` turns a dashboard of the common open format into a board spec and a report (#888). It is pure
TypeScript without any request of its own: the command line runs it in Node, and the browser can load it as a lazy
chunk. It isn't part of the initial load. The server never reads a source file
([ADR-0090](../../designs/adr/0090-one-dashboard-converter-in-the-client.md)). For its user there is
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
| `variables.ts` | variables, and the questions about their values |
| `refs.ts`, `queries.ts` | where a query text refers to variables; texts, macros, minimum steps, packing |
| `promShape.ts` | the labels a PromQL result keeps, whether it is a scalar or one bare selector, by the editor's parser |
| `legacy.ts` | the oldest panel kinds rewritten as the current ones, with their own defaults |
| `panels.ts` | one source panel as one or more of ours |
| `options.ts`, `fieldConfig.ts`, `thresholds.ts`, `units.ts`, `tables.ts` | the parts of a panel |
| `layout.ts` | 24 columns and rows of 38 px as 12 columns and rows of 52 px |
| `convert.ts` | the board; its check and repair; `CONVERTER` |
| `report.ts` | the notes and their ranks, verdicts, the report's limit. The texts are in `i18n/messages.import.ts` |
| `run.ts` | import, replace and undo against the boards API, for the command line and the screen |
| `command.ts`, `scripts/import-boards.ts` | the command line; the script has its files and terminal |

`convertBoard` never throws. What it makes passes `checkBoardSpec`: a panel that is refused becomes a text with its queries, a
variable that is refused is given up, another member goes, each with a note. A file with more than 200 panels or 50 sections gives
several boards, "Title (1)", "Title (2)", …; the key of the second is `<key>#2`.

## An untrusted file

- At most 8 MiB, brackets at most 64 deep (counted before the text is parsed), 1,000 panels.
- Members are read with `Object.hasOwn`, and no object is built with keys of the file but by `JSON.parse`.
- **No regular expression of a file is compiled with `RegExp`.** The portable subset of [fields](fields.md) decides, and
  `vis/regexVm.ts` runs it in linear time; `capture` gives the first group.
- Text goes through `convertImportedText`, and is drawn by the sanitising renderer like any text panel.
- `convert.fuzz.test.ts` changes the fixtures at random 5,000 times: each gives a valid board with every panel.

## Notes

`NOTES` in `report.ts` gives each code its rank, the worst first:

| Rank | When |
|---|---|
| `missing` | the panel couldn't be converted |
| `approximated` | a number, a state's colour or a selection may differ |
| `look` | something isn't drawn, or drawn otherwise; the numbers are the source's |
| `info` | nothing differs, or only the step, which follows the width of the chart in both |

A panel is exact without a note of the first two ranks. The report counts those with a `look` note apart. A variable's note stands
once, at the variable, with the number of panels that use it; each of those panels has the note `variable`. Original
texts of queries that were changed or dropped are in `queries`. Over 480 KiB the longest of them go first, then lesser notes, and `cut` says how many.

Reports are stored for good. So a code keeps its meaning and its rank; for another output raise `CONVERTER`.

## Mapping

### Panels

| Source | Here |
|---|---|
| time series, old graph | `line`; an old graph by series → `barchart`, as a histogram → `histogram` |
| stat, single stat | `stat`; with a gauge → `gauge` |
| gauge, bar gauge, bar chart, histogram, pie and its plugin, logs, heatmap, state timeline | the same kind |
| status history | `stateTimeline`, approximated |
| table, old table | `table` |
| text, dashboard list | `text`, `boardList` |
| any other kind with a metric or log query | `table`, approximated (VIZ-062) |
| only SQL, traces or profiles; a kind we lack without a query; a query of a reserved name such as `ALERTS` | `text` with the queries, missing |

A member that the file leaves out has **the source's** default: `fillOpacity: 0` and `lineWidth: 1` are written, since ours differ.
Old kinds have their own: a single stat shows the average.

### Thresholds

Green is ok, yellow watch, orange degraded, red failing, in every shade, by the colour's hue. Any other colour counts as ok,
approximated when it stands beside a state.

The source has a state from `v ≥ step` on. States that get worse with the value become `above` with the same steps. States that
get better become `below`, which here fires at `v ≤ value`. So each gets the largest double under its edge, and the label `< edge`: with "red,
green from 1" the value 1 is healthy. An edge of 0 becomes −1e-9, approximated. If they do neither, they are kept only
where no healthy value would get a state. An old graph's `gt` and `lt` are both strict.

### Queries

| Source | Here |
|---|---|
| `[[v]]`, `${v}`, `${v:regex}`, `:pipe`, `:raw` | `$v` |
| `l="$v"`, where `v` can have several values or All | `l=~"$v"`; fixed text beside it is quoted |
| a reference where the server takes no picked value: a metric's name, a grouping, a function's argument, a pipeline stage, a class of a regular expression | its value now, approximated |
| a name that the board doesn't have | plain text, as in the source: `\x24name` |
| one bare selector | in parentheses, so that a counter isn't shown as a rate. The line break before the last one ends a comment |
| `topk`, `bottomk` | `rankBy: "step"` |
| more than four queries | on a line whose PromQL queries all have legends: packed into four, as `label_replace((q), "import_name", …) or …`; else split over panels. Parts of a stack aren't stacked |
| math over refs | an expression, approximated |

**Minimum steps.** The source's `$__rate_interval` is `max(step + scrape, 4 × scrape)`, where `scrape` is the query's own minimum step, or 15 s. The
panel's only raises the step.

| | `$__interval` | `$__rate_interval` |
|---|---|---|
| Query's minimum `m` over 15 s | `m` written in | `4m` written in |
| Query's minimum under 15 s | `m` written in | stays; the source's window is shorter |
| Panel's minimum `m` over 15 s | `m` written in | stays; while the step here is under `m`, the source's window is longer |

All of them are approximated. A minimum step without a macro is only noted. In a log query `$__rate_interval` always is approximated:
the source's window there isn't certain.

### Tables

A join by a field becomes `joinBy` with the field and every other label that all queries keep by their outer `by`; those that the source
hides are hidden. Merge becomes `joinBy` when all queries have the same labels. Hidden columns, their order, sorting, widths,
alignment and cells are carried. Two things a table has only once: its unit (columns that differ are shown without one)
and its thresholds (kept only when every value column is coloured by them).

### Variables

What a variable becomes depends on what it lists now. `variableQuestions` gives the next questions, `label_values(…)` with the values of the
variables before it, until there are none.

| Answer | Then |
|---|---|
| values | the variable with its saved selection, if that is still listed |
| `[]` | the source has an empty text there and finds the series without the label. Here: All as `.*`, approximated; negative matchers compare with `""` |
| `null`: not asked, or the question failed | the variable as it is, approximated: a panel stays empty if it lists nothing |

A filter of the values becomes a matcher in the variable's query. One that keeps a part of each value gives a fixed list. All is
the custom value, the listed values or the filter; else `.+`, approximated unless the variable lists every value of its label.
Constants stay. Text boxes, and more than 32 variables, are written into the queries.

## Adding a rule

1. Add it to a source in `api/fixtures/dashboard-import/`, or write a new one by hand. **Never copy a real dashboard.**
2. If something may differ, add a code to `NOTES` and its text, and a row to "never exact when unsure" in `panels.test.ts`.
3. Write the boards anew with `UPDATE_IMPORT_FIXTURES=1 npx vitest run src/import/convert.test.ts`, and read the diff.
4. Raise `CONVERTER` when boards that were imported before would come out otherwise.

The server's validator checks the same fixtures (`go test ./internal/spec -run ImportFixtures`), and with `PULSUS_BOARD_DIR` every
`*.board.json` that `--out` has written.

Design: [T28](../../designs/technical/T28-field-configuration-and-import.md) T28-009 and §4.3,
[04](../../designs/product/04-surfaces.md) SRF-025, [05](../../designs/product/05-visualisation-catalogue.md) VIZ-060, VIZ-062, VIZ-142.
