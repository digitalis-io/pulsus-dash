# Log queries by click

The logic behind the search box, the chips and the filter buttons of the log page
([SRF-081](../../designs/product/04-surfaces.md#srf-081--one-box-for-words-fields-and-queries),
[T09 §4.10](../../designs/technical/T09-query-editors.md#410-log-queries-by-click-the-text-is-the-truth)). The [log page](log-page.md) uses it.
It is plain TypeScript in `client/src/editor/lang/logql/`, without React, the editor or any request:

| Module | What it does |
|---|---|
| `read.ts` | `readQuery(text)`: the parts of a query, each with its place |
| `edit.ts` | `editQuery(text, edits)`: the new text, and what changed |
| `lineTexts.ts` | `lineRows(query)`: the filters of the line as choices and texts; `writeLine`: back into LogQL |
| `faults.ts` | `faultOf(kind, text)`: what is surely wrong in a pattern or an address, before it is sent |
| `chips.ts` | `chipsOf(text)`: the parts in words, and what a click may do to each |
| `box.ts` | `readBox(text, fields)`: what the search box means, as edits; `boxNotice(item)`: what to say about a word |
| `count.ts` | `countQuery(text, { range, by })`: the query that counts these lines, for a panel or an alert; written by `editCount` |
| `counting.ts` | `readCount(text)`: a query that counts, in its parts |
| `countEdit.ts` | `editCount(text, edits, { labels, range })`: `editQuery` for queries that count as well, with functions, groups and tops |
| `countWords.ts` | what is said of lines that can't be read, and why a press on a count can't be done |

The words are in `client/src/i18n/messages.logQuery.ts`. Import these modules only from a page that loads on demand: together they
are about 14 kB compressed, and nothing of them belongs into the first load.

**The text is the truth.** There is no other state: read the text again after each change.

## Edits

```ts
let q = editQuery('{app="shop"}', { do: 'only', field, values: ['500'] });
// field: { name: 'status', source: 'line', parsers: ['json'] }, as POST /query/logql/fields answers it
q.text;      // {app="shop"} | json | status="500"
q.splices;   // [{ from: 12, to: 12, insert: ' | json | status="500"' }], for the editor
q.stretches; // [{ from: 12, to: 34 }], to light up in the new text
q = editQuery(q, { do: 'only', field, values: [] });
q.text;      // {app="shop"}
```

**Give the whole answer to the next edit**, and only the text once a person has typed in it. The answer knows which parsers clicks added
(`added`): they go when their last reader goes. One that a person wrote stays, and with only the text all stay.

**An edit gives exactly what was asked, or is refused.** It is never a query that runs and means something else. For that it needs the names that labels and metadata
have, more rather than fewer: `editQuery(q, edits, { labels })`. Without them a field of the line that a stage takes away is refused, since before that stage a label may have its name.

| Edit | What it does |
|---|---|
| `only` | The field has one of `values`, instead of all that was asked of it before. Without values nothing is asked of it |
| `not` | It has none of `values`. If they are among those asked for, they are taken off that list. If they are all that was asked for, it is from then on all but these |
| `range` | A number within all `bounds`, or one of the values `or`, instead of the range and values before |
| `text` | The line contains each of `values`, or with `not` none |
| `line` | The filter of the line at `at` asks for `ask` instead; with `at: null` a new one. Values that stay keep their quotes |
| `remove`, `negate`, `replace` | The part at `at`: the place of a chip. Only what the chip's `can` lists |

`anyCase: true` on `only` and `not` takes large and small letters as the same: `level=~"(?i)error|err"`. Several edits in a list are one change: all or
none, labels first. If the query says so already, `splices` is empty.

**Where a condition goes** depends on the field's `source`:

| `source` | Written | Example |
|---|---|---|
| `label` | into the selector | `{app="shop", pod="a"}` |
| `metadata`, `query` | as a filter at the end | `\| detected_level="error"` |
| `line` | at the end, after its parsers; one that is missing is added | `\| json \| status="500"` |

- **Before a stage that takes the field away**, not at the end: `| json | status="500" | drop status`. That is a `drop` of its name, a `keep` without it, or a
  `label_format` that renames it. The database never finds such a name again: "is 500" would give no lines, and "is not 500" all of them.
- Several values are one pattern, `status=~"500\|502"`. In the values all that means something in a pattern is escaped.
- A `$` before a name is written `\x24`: the server would take `$name` for a variable.
- A field named like a stage (`json`, `pattern`, `ip`…) goes into brackets when it comes first, `| (pattern="x")`. Without them the database refuses it.
- A range of a label is a filter after the selector, since a selector can't compare numbers.
- A text goes before the parsers, unless a stage changes the line: then after that one. `!= "x"` never stands right after `keep a` or `drop a`,
  which would read it as "keep `a` unless it is x"; such a filter moves before that stage.
- New stages start on a line of their own if the last one does. They go before a stage that isn't finished.

**What isn't a plain value is never taken for one.** A pattern or an address (`ip("10.0.0.0/8")`) can be removed or turned into its opposite. A comparison can only be
removed: lines without the field pass neither `status>=500` nor `status<500`. So can a number (`status=200` is also `200.0`), and a value with a
variable, since nobody knows here what it stands for.

When an edit can't be made, `ok` is `false`, with a `reason`:

| `reason` | |
|---|---|
| `needs-label` | The database refuses a query without a label that has a value, and the one for everything isn’t there (`everything`), or is what would be taken away |
| `taken-away` | A stage takes the field away, and a condition before it would change what later stages see, or nobody can tell what it would find |
| `metric`, `by-hand` | The query counts lines (for `countQuery` also one with `unwrap`; `editCount` changes those), or doesn't begin with a selector: change its text |
| `unfinished` | The selector isn't closed, or words that are no stage are in the way |
| `name` | No query can name the field, or it is said to be in the line without a parser |
| `number` | Not a number. The database takes no negative ones |
| `no-part` | Nothing at that place can be changed so |

## When the numbers differ

- **Lines that a parser can't read** have no `status`: "is 500" leaves them out, "is not 500" keeps them. The database also keeps lines in a range when the field's
  value is no number, so offer ranges only for fields that hold numbers.
- With both parsers added, `logfmt` also finds pairs inside the texts of a JSON line: `{"msg":"x status=200 y"}` passes `status="200"`, though the
  server doesn't count it there.
- If a label and a field of the line have the same name, and the query drops the label, the server lists the field under that name. No query can ask for it, so a click
  on it is refused (`taken-away`).

**Counting refuses what the list shows.** One line with a parser's error is enough, and the database refuses `count_over_time`. A panel or an alert made from a log query
must therefore take its text from `countQuery`:

```ts
countQuery('{app="shop"} | json | status!="500"', { range: '5m' });
// sum(count_over_time({app="shop"} | json | status!="500" | drop __error__, __error_details__ | keep pulsus_dash_field [5m]))
```

It drops the errors at the end, after the query's own stages, so it counts all lines that the list shows. `keep` makes them one series; with `by: 'status'` there is one for each value.

## Queries that count

`readCount` takes any text, and `editCount` any edit of the table above and those below. For a query for lines both do what `readQuery` and `editQuery` do. The page uses only `countQuery` so far.

```ts
let q = editCount('{app="shop"}', { do: 'group', field: pod, many: true }, { labels, range: '$__interval' });
q.text; // topk(10, sum by (pod) (rate({app="shop"} [$__interval])))
q.set;  // { rate: true, top: ['pod'] }: set for the person, and it goes with the group
q = editCount(q, { do: 'ungroup', name: 'pod' }, { labels });
q.text; // {app="shop"}
```

**What is read.** `[topk|bottomk (n,] [sum|avg|min|max|count] (function( lines [| unwrap f] [range] )) [)]`, with one `by (…)` or `without (…)`, before or after its brackets.

| `kind` | The query | What can be changed |
|---|---|---|
| `lines`, `empty` | for lines | all |
| `count` | has the form above | all |
| `around` | anything else round one list of lines, such as `sum(…) * 60`, `… offset 1d`, a sum of a sum | the lines. `measure: null` takes away what is round them |
| `several` | more lists of lines than one, such as `a / b` | nothing |
| `hand` | brackets or quotes that don't close, a comment, no lines at all; `at` is the place | nothing |

Each of `parts` has its `lines` as `readQuery` gives them, with places in the whole text, so `chipsOf(part.lines)` works. Besides: `measureOf(part, text)`, null for what no control sets: another function (`part.call.fn`), or one whose aggregation makes something else of it, such as `max(rate(…))` or a sum of averages (`part.across.fn`); `groupOf(part)`; `part.across`, the
aggregation; `top`; and `part.after`, conditions after the number, which are written by hand and can be removed by their place.

| Edit | What it does |
|---|---|
| `measure` | Counts `lines` or their `rate`, or takes `avg`, `min`, `max`, `sum` or a `quantile` of a number. With `null` the lines again. Of a number `field` says where it is, and `as` how it is written: `number`, `duration` (then in seconds) or `bytes` |
| `group`, `ungroup` | One curve for each value of a label or field. Of lines: of their rate. `many`: the ten highest, if there is no top yet. `ungroup` without a name takes out the whole grouping, also `without (…)` |
| `top` | The `n` highest or lowest curves, 1 to 1,000; `null` for all. If it was set for a label with many values, that goes too |

**Lines that can't be read** have an error, and the database refuses a count with one of them. So an edit that brings a stage that can fail (a parser, a comparison, a new line) also writes what follows. It stays until the lines are shown again. Counted lines get it with any stage at once, when they are counted: `keep` makes one series of the lines inside the `sum`:

| Counted | Written | `unreadOf(part)`, `unreadWords(part)` |
|---|---|---|
| lines | `\| drop __error__, __error_details__ \| keep <labels of the group>` | `counted`: "Lines that can't be read are counted too." |
| a number | `\| drop … \| keep <labels>, f \| unwrap f \| __error__=""` | `left-out`: "Lines without a number in f are left out." |
| typed, without these | stays as it is | `refused`: "If a single line can't be read, the source refuses this count." |

A typed count with `| unwrap f | __error__=""` and no `drop` leaves lines with any error out. It gets no `drop` from a filter, which would bring them in.

`drop` before `unwrap`: else a line that the parser can't read is left out even when the number stands beside it, as metadata. `keep`: without a group the average would have a curve for each set of labels.

Reasons of its own, with words from `whyNotCounted(reason)`:

| `reason` | |
|---|---|
| `several` | There are several lists of lines |
| `by-hand` | It would change what is written by hand |
| `no-count` | A top of lines: choose what to count first |
| `ungrouped` | A typed count with a curve for each set of labels, such as `rate({app="a"}[5m])`, would get one for nearly each line with a new parser. Group it by a label first |
| `own-number` | A sum grouped by the number that it adds up: the source forgets that label, so there would be one curve without a name |
| `top` | Not a whole number from 1 to 1,000 |

**Give the whole answer to the next edit here too.** It knows which stages are there for the count (`made`). From a text alone, after a reload, `drop` and `keep` at the end may be a person's: they serve the count and its groups, but stay when the lines are
shown again, unless the name `pulsus_dash_field` is in them.

A parser stays as long as the group or the number may read what it finds, so `remove` of it is refused with `no-part`, even if its chip offers it.

## What the box takes

| Typed | Taken as |
|---|---|
| `timeout payments` | lines with both words, large and small letters as typed |
| `"connection refused"` | the text as it stands; `\"` for a quote in it |
| `-debug`, `-"health check"` | lines without it |
| `status:500`, `-status:500` | the field has this value, or hasn't |
| `status:500,502`, `status:500 status:502` | either value. `app:"a, b"` for one with a comma or space |
| `status:404 status:>=500` | either: values and comparisons of one field are alternatives |
| `status:>=500 status:<600 -status:503` | all three: comparisons hold together, and what is left out is left out of all |
| `status:>=500`, `took:<1.5s` | a comparison, for fields with numbers, durations or sizes |
| `level:error` | the field that holds the level here, for all words that mean the same (`error`, `err`) in large or small letters, whether or not the sample has them |
| `{app="shop"} \|= "x"` | a whole query, instead of the one before |

**In doubt it searches for the text.** A search for the wrong text is seen at once; a filter on the wrong field looks like an answer.

| Typed | Taken as |
|---|---|
| `https://example.test/a` | text, and says why |
| `14:05`, `10.0.0.1:80` | text: no field begins with a digit |
| `localhost:8080`, `Error:`, `std::string` | text, unless there is such a field; `::` always |
| `C:\\temp`, `C:/temp` | text, and says why |
| `colour:red`, no such field | text, and says that there is no field `colour` |
| `statuscode:ok`, no such field but `status` | nothing yet: "There is no field statuscode. Did you mean status?" If the known fields may not be all, it says "No field … was found in the lines looked at" |
| `Status:500`, `http.route:/pay` | the field `status` or `http_route`, if only one fits |
| two fields `status`, a label and one in the line | the one that more lines have |
| `status:`, `status: 500` | nothing yet: it asks for a value. `500` is a text |
| `statuscode:500`, `hostname:8080`: a number behind a name like a field's | text, as it may be a port; says "Did you mean status?" too |
| `ratio:1.50` where `ratio` is a fraction in JSON | `1.50` or `1.5`, as the database writes it |
| `status:500,>600` | text, and says why: a list has values only |
| `status:>x`, `level:>=warn`, `upstream:>5` where `upstream` holds words | text, and says why |
| `-status:>500` | nothing: it says to write `status:<=500` |
| `status:500 -status:500`, `status:>500 status:<400`, `x -x` | none of these words, and says so: no line could pass |
| `-5`, `--force` | text: a minus leaves out only what begins with a letter or a quote |
| `{"a": 1}`, `{Name:foo}`, a comment before a query | text, with a notice that a query begins with a label |
| `sum(rate({app="shop"}[5m]))` | a whole query |
| `OR`, `AND`, `*` | text like any other. All words must be there |

While the fields aren't loaded (`null`), `status:500` waits and texts work.

## What it can't read

These show as one chip, "written by hand", and stay as they are:

- queries that count, such as `sum(…)`: all of the text is one part. `readCount` reads them
- a stage that isn't finished, or that the database doesn't know, up to the next `|`, `|=` or `!=`
- a comment, to the end of its line; the database refuses these
- label names in quotes or with letters outside `a` to `z`

`line_format`, `label_format`, `keep`, `drop`, `decolorize` and `unwrap` are read, but only kept. Conditions on several fields joined
by `or`, or a value and a range, are one chip that can only be removed. Whether a query is valid is for the database to say (T09-002).

## Tests

| Gate | |
|---|---|
| `unit:line-texts`, `prop:line-texts`, `unit:line-faults` | `lineTexts.test.ts`, `faults.test.ts`; `server/internal/pulsusdb/logs/linefaults_test.go` has the same patterns and addresses |
| `unit:logql-reader` | `literals`, `read`, `edit`, `chips`, `box` and `count.test.ts` |
| `prop:logql-reader` | `reader.property.test.ts`, over the made-up texts of `src/test/logqlTexts.ts`. `src/test/logqlMeaning.ts` runs a query over made-up lines as the database was seen to, so that an edit is judged by the lines that pass |
| `bench:logql-reader` | `reader.perf.test.ts`: 64,000 characters in under 50 ms |
| `unit:logql-count` | `counting`, `countEdit` and `count.fixture.test.ts`, which writes `wire/fixtures/logql/counts.json` |
| `prop:logql-count`, `bench:logql-count` | `count.property.test.ts`, `count.perf.test.ts`. `src/test/logqlCounts.ts` has the queries of boards and what a count gives for made-up lines |
| `itest:logql-count` | `server/internal/pulsusdb/logcount_itest_test.go`: the texts of the fixture, asked of a [real source](../development/testing-pulsusdb.md#the-logql-count-contract-test) |
