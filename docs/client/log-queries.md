# Log queries by click

The logic behind the search box, the chips and the filter buttons of the log page
([SRF-081](../../designs/product/04-surfaces.md#srf-081--one-box-for-words-fields-and-queries),
[T09 §4.10](../../designs/technical/T09-query-editors.md#410-log-queries-by-click-the-text-is-the-truth)). **No page uses it yet.**
It is plain TypeScript in `client/src/editor/lang/logql/`, without React, the editor or any request:

| Module | What it does |
|---|---|
| `read.ts` | `readQuery(text)`: the parts of a query, each with its place |
| `edit.ts` | `editQuery(text, edits)`: the new text, and what changed |
| `chips.ts` | `chipsOf(text)`: the parts in words, and what a click may do to each |
| `box.ts` | `readBox(text, fields)`: what the search box means, as edits; `boxNotice(item)`: what to say about a word |

The words are in `client/src/i18n/messages.logQuery.ts`. Import these modules only from a page that loads on demand: together they
are about 11 kB compressed, and nothing of them belongs into the first load.

**The text is the truth.** There is no other state: read the text again after each change.

## Edits

```ts
const r = editQuery('{app="shop"}', { do: 'only', field, values: ['500'] });
// field: { name: 'status', source: 'line', parsers: ['json'] }, as POST /query/logql/fields answers it
r.text;      // {app="shop"} | json | status="500"
r.splices;   // [{ from: 12, to: 12, insert: ' | json | status="500"' }], for the editor
r.stretches; // [{ from: 12, to: 34 }], to light up in the new text
r.parsers;   // ['json']: added with it
```

| Edit | What it does |
|---|---|
| `only` | The field has one of `values`, instead of all that was asked of it before. Without values nothing is asked of it |
| `not` | It has none of `values`. If they are among those asked for, they are taken off that list |
| `range` | A number between `min` and `max`, instead of the range or values before. `open`: without the end itself |
| `text` | The line contains each of `values`, or with `not` none |
| `remove`, `negate`, `replace` | The part at `at`: the place of a chip |

Several edits in a list are one change: all or none, labels first. If the query says so already, `splices` is empty.

**Where a condition goes** depends on the field's `source`:

| `source` | Written | Example |
|---|---|---|
| `label` | into the selector | `{app="shop", pod="a"}` |
| `metadata`, `query` | as a filter at the end | `\| detected_level="error"` |
| `line` | at the end, after its parsers; one that is missing is added | `\| json \| status="500"` |

- Several values are one pattern, `status=~"500\|502"`. In the values all that means something in a pattern is escaped.
- A `$` before a name is written `\x24`: the server would take `$name` for a variable.
- A field named like a stage (`json`, `pattern`, `ip`…) goes into brackets, `| (pattern="x")`. Without them the database refuses it.
- A range of a label is a filter after the selector, since a selector can't compare numbers.
- A text goes before the parsers, unless a stage changes the line: then after that one.
- New stages start on a line of their own if the last one does. They go before a stage that isn't finished.
- **Errors of a parser are not filtered out.** A line that isn't JSON has no `status`: "is 500" leaves it out, "is not 500" keeps it.
  The database also keeps lines in a range when the field's value is no number, so offer ranges only for fields that hold numbers.

**Taking a condition away leaves its parser**, since the text doesn't tell who wrote it. To take the parser away too, give `remove` the
`parsers` that the edit answered. They stay all the same if something after them may read their fields.

When an edit can't be made, `ok` is `false`, with a `reason`:

| `reason` | |
|---|---|
| `needs-label` | The database refuses a query without a label that has a value: choose a service first, or keep the last one |
| `metric`, `by-hand` | The query counts lines, or doesn't begin with a selector: change its text |
| `unfinished` | The selector isn't closed, or words that are no stage follow it |
| `name` | No query can name the field, or it is said to be in the line without a parser |
| `number` | Not a number. The database takes no negative ones |
| `no-part` | Nothing at that place can be changed so |

## What the box takes

| Typed | Taken as |
|---|---|
| `timeout payments` | lines with both words, large and small letters as typed |
| `"connection refused"` | the text as it stands; `\"` for a quote in it |
| `-debug`, `-"health check"` | lines without it |
| `status:500`, `-status:500` | the field has this value, or hasn't |
| `status:500,502`, `status:500 status:502` | either value. `app:"a, b"` for one with a comma or space |
| `status:>=500`, `took:<1.5s` | a comparison, for fields with numbers, durations or sizes |
| `level:error` | the field that holds the level here, with every way the lines write it: `ERROR`, `err` |
| `{app="shop"} \|= "x"` | a whole query, instead of the one before |

**In doubt it searches for the text.** A search for the wrong text is seen at once; a filter on the wrong field looks like an answer.

| Typed | Taken as |
|---|---|
| `https://example.test/a` | text, and says why |
| `14:05`, `10.0.0.1:80` | text: no field begins with a digit |
| `localhost:8080`, `Error:`, `std::string` | text, unless there is such a field; `::` always |
| `colour:red`, no such field | text, and says that there is no field `colour` |
| `statuscode:500`, no such field but `status` | nothing yet: "There is no field statuscode. Did you mean status?" If the known fields may not be all, it says "No field … was found in the lines looked at" |
| `Status:500`, `http.route:/pay` | the field `status` or `http_route`, if only one fits |
| two fields `status`, a label and one in the line | the one that more lines have |
| `status:`, `status: 500` | nothing yet: it asks for a value. `500` is a text |
| `status:>x`, `upstream:>5` where `upstream` holds words | text, and says why |
| `-5`, `--force` | text: a minus leaves out only what begins with a letter or a quote |
| `{"a": 1}` | text: it is JSON, not a query |
| `sum(rate({app="shop"}[5m]))` | a whole query |
| `OR`, `AND`, `*` | text like any other. All words must be there |

While the fields aren't loaded (`null`), `status:500` waits and texts work.

## What it can't read

These show as one chip, "written by hand", and stay as they are:

- queries that count, such as `sum(…)`; all of the text is one part
- a stage that isn't finished, or that the database doesn't know, up to the next `|`, `|=` or `!=`
- a comment, to the end of its line; the database refuses these
- label names in quotes or with letters outside `a` to `z`

`line_format`, `label_format`, `keep`, `drop`, `decolorize` and `unwrap` are read, but only kept. Conditions on several fields joined
by `or` are one chip that can only be removed. Whether a query is valid is for the database to say (T09-002).

## Tests

| Gate | |
|---|---|
| `unit:logql-reader` | `literals`, `read`, `edit`, `chips` and `box.test.ts` |
| `prop:logql-reader` | `reader.property.test.ts`, over the made-up texts of `src/test/logqlTexts.ts` |
| `bench:logql-reader` | `reader.perf.test.ts`: 64,000 characters in under 50 ms |
