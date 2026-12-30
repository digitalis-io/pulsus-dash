# The PromQL page: reader and edits

What the lists beside a PromQL text are made of ([SRF-029](../../designs/product/04-surfaces.md#srf-029--building-a-query-without-its-language),
[T09 §4.9](../../designs/technical/T09-query-editors.md#49-promql-without-its-language-the-text-is-the-only-query)). It is plain TypeScript in
`client/src/editor/lang/promql/`, without React, the editor or any request. No page uses it yet.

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

## Reading

`readProm(text).root` is a tree of selectors, functions with a window, aggregations, calls, signs with two sides, numbers, and pieces written by hand. Each piece has
`from` and `to`, and `outer` with the brackets round it. `steps` lists them from the inside out; of two sides first the left, then the right, then the sign. A shift
(`offset`) and a moment (`@`) of a selector are steps too.

- **`byHand`**: a variable of a board stands in the step itself (`[$w]`, `by ($l)`), or the reader has no name for it (`rate(x)` without a window). It is kept, and what is inside is
  read.
- **`error`** is the first place that doesn't parse; `closing` the brackets that would close the text, if that is all that is missing.
- **Shifts** belong to what stands directly before them, as in the database: `a / b offset 1d` shifts `b`. The grammar of the editor says otherwise.

## Edits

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
| `noLabel`, `noCommonValue`, `manyToMany` | A metric hasn't the label, or a step takes it from the lines before that point; two sides have no value of it in common; pairs wouldn't be unique |
| `wouldEmpty` | No line would be left, or none with the value that was chosen, also because another side is asked for other values |
| `sameSides` | Both sides would be the same, so what they compare would be gone: `x / x` |
| `unpaired` | A label that pairs two sides would be on one only, so no line would find its partner |
| `labelsUnknown` | The facts aren't read. Nothing is written on a guess when a query has several selectors |
| `wouldChange` | Something else would change too, or a value isn't one that a query can hold |

`said` lists what else happened, such as `filterWent`, `unitWent`, `bothSides` or `onlyIn` with its label and metric. A number beside the series (`1 - x`, `topk(5, x)`,
`x or vector(0)`) is no side, so nothing is said of it.

## Things to know

- **An edit works on the whole query or on the piece it names.** A function goes round the whole; a filter goes to every side that has the value, or to the side chosen with `at`.
  `scalar(x)` is a side too. After every edit `checkSense` compares the query with the one before; a new kind of edit needs no check of its own for that.
- **A side that a value isn't written on keeps its filters, and they count.** `a * on (p) group_left (n) b_info{p="1"}` with `p="2"` is refused. The same when a value is taken off, and
  for the values that a group by the label would share. A pattern or a variable on such a side is refused (`hand`) where it may stand for something else.
- **A pattern on the pressed side itself stays**: a value stands beside it in the text. One that it doesn't let through is refused (`wouldEmpty`).
- **The unit belongs to the rate.** `* 60` and `* 3600`, before or behind it, go with the rate when it becomes an `increase`, a percentile or another type of metric, or is taken out:
  `unitWent`. It is found through steps that keep a unit, such as `sum(rate(x[5m])) * 60`, but not round one rate by another. If it belongs to other rates too, the press is refused
  (`hand`). A second counter beside a rate for each minute is written for each minute.
- **`oneValue` may be `null` for now**: the server doesn't say yet whether a label to be brought over has one value for each line. Such edits are refused with `labelsUnknown`.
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
| `unit:prom-reader-chunk` | `readerChunk.test.ts`: the grammar and nothing of the editor |
| `bench:prom-edit` | `reader.perf.test.ts`: 2 kB read and changed in 4 ms |
