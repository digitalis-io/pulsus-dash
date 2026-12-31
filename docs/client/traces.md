# Traces in the client

How the pages of traces work inside ([T09 §4.11](../../designs/technical/T09-query-editors.md#411-trace-queries-by-controls-the-text-is-the-truth)). The pages
themselves aren't built yet; what stands here is what they are made from.

## A query and its conditions

Every task on the find page has a visible control
([SRF-084](../../designs/product/04-surfaces.md#srf-084--traces-without-their-language)), and the TraceQL text below it always says the same.
**The text is the only query.** There is no other state: read it, show what was read, and make each press an edit of the text.

It is plain TypeScript in `client/src/traces/query/`, without React, the editor or any request:

| Module | What it does |
|---|---|
| `read.ts` | `readQuery(text)`: the conditions, each with its place; `readValue(text)`: one value |
| `edit.ts` | `apply(reading, edit)`: the text after an edit; `whyNot(reading, edit)`: why it can't be made, for a control that is off |
| `chips.ts` | `chipsOf(reading)`: the conditions in words, and what a press may do to each; `onlyWords(as)`, `whyWords(why)` |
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
| `is` with `not` | `f != 1`, `(f != "a" && f != 1)` | |
| `is` with the value null: the step hasn't got it; with `not`: it has | `f = nil`, `f != nil` | |
| `contains` | `f =~ "(?s).*text.*"` (`(?s)`: the text may have several lines) | |
| `matches`, a pattern of any other kind | `f =~ "a.*"` | `f =~ ".*text.*"`, which misses texts of several lines |
| `range` | `f > 1`, `f <= 5`, `f > 1 && f <= 5` | |
| `first`, the first step of a request | `nestedSetParent < 0` | `nestedSetParent = -1` |

- **"Is not" is about steps that have the attribute.** A step without it is found by neither `is` nor `is not`.
- A range with both ends is two comparisons. One below and then one above for the same field, side by side, are read as one condition.
- `f !~ "a|b"` stays a pattern: it leaves out numbers, which `f != "a"` doesn't.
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
| `replace`, `negate`, `remove` | The condition at `at: { step, item }`. "Isn't" of a list typed as a pattern is written anew as `!=`, since `!~` leaves out numbers |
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
([T09-023](../../designs/technical/T09-query-editors.md#t09-023--the-addresses-of-traces)): `readFind` and `writeFind`, `readOne`, `readTwo`, `readMap` and their pairs. It works on the pairs that the
shared reader leaves over, keeps every key that isn't its own (`saved` too), and leaves out what is as usual. Attributes and the `focus` of the map are written as TraceQL writes them, so a box for the text `"1"`
isn't the one for the number 1. What can't be read says nothing.

## The editor's language

`LANGUAGES.traceql()` gives the `QueryLanguage` for the text field: highlighting, and where a run failed. It has no completion, since every task has a control.

## Tests

| Gate | What it covers |
|---|---|
| `unit:traceql-lex` | the tokens, and what the editor marks |
| `unit:traceql-chips` | each task with its exact text; what is read and what stays by hand; refusals; words; values and fields |
| `prop:traceql-roundtrip` | thousands of made-up queries, typed and by controls: what comes back is what was asked for, and each edit does what it says, judged by the steps that are found |
| `unit:traceql-meaning` | the judge itself: `client/src/test/traceqlMeaning.ts` reads TraceQL as the [made-up source](../development/testing-pulsusdb.md) does. `wire/fixtures/traceql/meaning.json` holds about 450 texts with the steps each finds, and `TestMeaning` asks the source the same |
| `unit:traces-params` | the keys of the addresses |

After a change of the language in the made-up source or in the judge: `npx vitest run src/traces/query/meaning.test.ts -u` in `client/`, then `go test ./internal/pulsusfake/tracegen -run TestMeaning` in `server/`.
