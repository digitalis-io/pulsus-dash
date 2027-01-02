# The log page: box, chips, text and fields

Query › LogQL (`client/src/pages/explore/LogsPage.tsx`,
[SRF-033 to SRF-037, SRF-081](../../designs/product/04-surfaces.md#45-logs-workbench),
[T09 §4.10](../../designs/technical/T09-query-editors.md#410-log-queries-by-click-the-text-is-the-truth)). How it is used is in the
[user guide](../user/explore-logs.md). The logic of the edits is in [Log queries by click](log-queries.md), the list of lines in [Log stream](logs.md), what the
page shares with the other query page in [Query](explore.md#logs-page).

**One query.** The LogQL text in the address (`q`) is what runs. The text in the query field may be ahead of it (`Draft`). Chips and marks in the fields are read
from the draft; clicks, chips and the box are edits of the draft, and run it. There is no other state of the query.

| Module | What it does |
|---|---|
| `explore/logs/useLogQuery.ts` | `apply(edits)`, `run(text)`, `undo()`, `redo()` over the draft and the address |
| `explore/query/steps.ts` | The queries that ran, for Undo and Redo, and which [saved query](prom-page.md#saved-queries) each is of |
| `explore/query/draft.ts` | The typed text outside React's state: a key re-renders only what shows it |
| `explore/logs/planBox.ts` | What Enter in the box does: the edits, what stays in the box, what is said |
| `explore/logs/lineItems.ts` | The texts in the lines: which is which after the text has changed, and when one can run |
| `explore/logs/lineWords.ts` | What a text in the lines says as a chip, and as a row |
| `explore/logs/suggest.ts` | The word at the caret and what fits it |
| `explore/logs/rail.ts` | The order of the fields, how each is shown, honest counts |
| `explore/logs/choices.ts` | Places to look in, the filter in the way, a longer range, a missing bracket |
| `explore/logs/useBegin.ts` | The query for everything, and what the page says of it |
| `editor/lang/logql/everything.ts` | Puts that query into one without a place to look in, and finds it again |
| `explore/logs/useLogFields.ts` | The reads of fields, values and labels |
| `explore/query/readGate.ts`, `explore/logs/gatedApi.ts` | At most four reads at once, and which comes first |
| `explore/query/useTextQuery.ts` | A query whose text is the truth: draft, runs, Undo, shared with the PromQL page |
| `explore/logs/placeCounts.ts` | Lines and errors of the places at the start, as the server counts them |
| `logs/lineField.ts`, `logs/lineActions.ts` | What a value of an opened line is for a query, and the context that gives lines their Only and Not |
| `logs/lineParts.ts` | The parts of a line by their shape, what is lit in it, and a terminal's codes |
| `logs/useKeptPager.ts` | The lines before, until the new ones are there |
| `pages/explore/logs/` | The parts one sees: `LogQueryBar`, `LogSearchBox`, `LogChips`, `LineTexts`, `LineChips`, `LogFieldsRail`, `LogVolumeCard`, `LogLinesCard`, `LogStates` |

The words are in `i18n/messages.logPage.ts` (`tl`). All of this is in the chunk of the page; `ci:dep-audit` fails if any of it, or the reader, gets into the first
load or a board.

## The query for everything

[T09-030](../../designs/technical/T09-query-editors.md#t09-030--nothing-has-to-be-chosen-first). `useBegin` asks `POST query/logql/begin` ([T07-042](../server/pulsusdb.md#a-query-of-everything-t07-042)) when the
query or the typed text has no label with a value, when some label has any value (`=~".+"`), and when an edit wants one. A query with a place of its own asks nothing. While the answer is `pending` it
asks again every 2 s, 30 times at most. It ends after three failures in a row, too; without a query the page then says so (`why`), and *Try again* counts anew. Each range, label filter, tenant and **Refresh now** is a question of its own.

- **`fill` puts it into the address** in place of an empty query, or of one that it filled in before and nobody has touched (`Step.isFilled`), without a step: Undo never stops at an empty page. The same text typed, linked, saved or left over after a click is the person's own. A text that was typed
  meanwhile stays in the field (`LogQueryControl.value` holds the field back).
- **`editQuery` takes it as `everything`.** It is put into a text without a place, and when an edit takes the last label away. The first *is* on a label takes its matchers out, if the one with any value
  is among them. Without it such an edit is refused with `needs-label`.
- **What waits:** a row of a text in `LineTexts` (`waits`), the words in the box (`waits: 'place'`), any other press (`later`). Each runs once the query is there, or a value was chosen, unless the text has been changed since.
  It belongs to the query that it was asked in: a link, Back, a saved query, Undo or a run of another query is another `visit()`, and then it only stays where it was written.
- **What the page says** follows from the query's text and the answer alone (`everythingNote`), so a reload and a link have it too. Where another range has another answer, the earlier ones of the visit still tell what the query leaves out, without a share. An alert made of it gets the sentence in its `prefill.note`.

## A click

1. `editQuery` makes the change in the draft, with the parsers that clicks have added to this text before, and the names of all labels, so that it can refuse what
   it can't filter for certain.
2. The editor makes the same splices (`QueryEditorHandle.change`), so the caret and the rest of the text stay. What is new is lit for `LIT_MS` and fades; under
   reduced motion it only goes.
3. The new text is pushed to the address, and that is the run. The entry is marked as a step.

A refusal changes nothing and is said under the text (`no.*` in the messages).

**Undo** outside a text field, or in the empty box: a text that was typed and never run goes first. Then it goes through the page's own list of queries (`Steps`), and changes the query
alone: the time, the order and Wrap lines stay, and it never leaves the page. The list knows at once where it is, so keys pressed in one go are steps too. Each step is an entry of the
history as well. The browser's Back and Forward are the browser's; where they lead to the query before or after, the list follows.

The list belongs to the tenant: another one begins with the query it comes with.

**The running query, put into the box while other text is typed,** takes the place of that text (`run`), though the address doesn't change.

**What is typed after Run stays,** also before the address has the text that ran: `QueryEditorHost` and `QueryFallback` don't put a text in place that was run there, here, on
Query › PromQL and in the panel editor. The draft follows the address only when that changed from outside the page.

**Keys** without a field in focus: `/` the box, `j` and `k` the lines (then the list's own, `rowStep`), `a` an alert.

## Text in the lines

`LineTexts` ([T09-029](../../designs/technical/T09-query-editors.md#t09-029--text-in-the-lines-is-a-chip-that-opens-as-a-row)) stands by itself: it takes the draft, a function
that makes an edit and says whether it could, and what the source said of the query that ran. Its chips and rows are read from the draft.

- **Chips and rows.** Each filter of the query is an item (`LineItem`) and a chip (`LineChips`), before the chips of the other parts, which `LineTexts` has as its children. Of the rows there is the one in place: the item that was opened (`opened`), or else the empty one. Those that can't be folded are there too (`isStuck`): not run as they stand, with a fault, or refused by the source.
- **What happens to a row** is in one place in `LineTexts`: `open`, `enter`, `choose`, `discard` (Escape), `remove`, `leave`, and `arrive` when there is a query at last. The focus that goes calls `leave`, so each of the others settles first what was typed. `leave` always looks at the rows as they are drawn now.
- **The row with the focus** (`held`) stays, whatever an answer says of it meanwhile. One that was left is there only as long as it can't be folded.
- **Where the focus goes** is a wish for the next drawing (`wish`), tried once. Without an empty row it is the row that is open, else the search box.
- **Pressed while something is typed:** leaving a row runs it, and its chip would move the pressed one away. So during a press on a chip that waits until the click is through (`useAfterPress`), which by touch comes after the finger is up. For a press elsewhere, such as *Save*, it runs at once.
- **Keys of the chips** are in `chipKeys.ts`, for both lists of chips together.

- **What is typed in a row and hasn't run** is kept beside the row (`LineItem.draft`). When the text changes, `follow` finds each row again by its filter, so a field that is wrong keeps what was typed while another row goes.
- **Leaving** is leaving the row: its own buttons take what was typed along, so a text and a choice are one run. A choice and *Aa* leave it open, also in the empty row, so that the focus isn't lost.
- **A new row** has no filter yet. There is always one (`withBlank`, `data-blank`), out of sight while another is open in its place, unless the query takes none: then the reason stands there.
- **More than three rows**, which takes several with a fault, scroll in themselves from 1,000 px on (`data-many`), with the empty one and the one in use in sight.
- **Chosen as a pattern**, a plain text with `(?i)` reads like a text. The page remembers such a choice by what the filter means.
- **The source's answer** stands at a row if its position is in it, or else if only one pattern or address is in the message.

## The lines in their parts

Lines are coloured here and in the log panels of boards. `LinePartsContext` has what this page's query looks for, which is lit here alone. `linePartsOf` cuts a line by shape, without any name built in:

| Part | Colour |
|---|---|
| A name before `=`, or in quotes before `:` | `query-label` |
| The value behind it, a text in quotes, an id, an address | `query-value` |
| A number, with its unit | `query-gauge` |
| A date, a time | `text-muted` |
| Words of an error, a status from 500 on behind a request | `level-error`; on light the text's colour, underlined |
| Found by a text of the query, or by a pattern (`litOf`) | on `query-value` |

- Together the parts are the line, letter by letter. A line that goes on out of sight has parts in its first 2,000 letters and about 40 at most; one that is wrapped or printed, in 8,000 letters and about 600. Codes of a terminal count as well, 400 and 4,000 with them; the rest is one part.
- **A person's pattern** is never given to the browser's own engine, which can take for ever over one. `security/matcher.ts` matches it: `matcherOf(pattern, how)` gives a `Matcher`, or `wrong` (the sources take it for no pattern either) or `unknown` (not read here, or too large). It goes through a text once with all ways at a time, so the work is at the most the letters times the states, and it means what it does in RE2: the leftmost place, and there the way that is named first.
  - **It reads** letters, escapes (`\n`, `\x41`, `\x{e9}`), `.`, classes with ranges and names (`[[:alpha:]]`), `\d \w \s \b` and their opposites, groups with and without names, `|`, `* + ? {n,m}` and the lazy ones, `^ $ \A \z`, and the flags `i`, `s`, `m`. Not `\p{…}`, `\Q…\E`, octal numbers and the flag `U`.
  - **Its bounds** are counted, not timed: 2,000 letters, groups 100 deep, and 1,000 states once counted repeats are written out, which is known before they are. Each use gives it a `Budget` of steps, and a step is a bounded piece of work for any letter: the ranges of a class are in order and looked up by halving.
  - **In the lines** texts and patterns are searched in the first 20,000 letters. A match that reaches this cut, or that could go on behind it, isn't lit. `.*` at either end isn't a part of what is looked for. Plain texts come first and need no program (`textOf` in `security/plainText.ts`), whatever their length. One line may cost 300,000 steps and all that is drawn at once 2,000,000 (some 20 ms); the rows for which there was no time are lit in the next frames, those in sight first (`Lit.later`).
  - **Elsewhere** it is used on label values (the lists of the metrics page), in the example of a new label, and in the [column filter of tables](tables.md). A new place that runs a person's pattern MUST use it too.
- **A terminal's codes** (`ESC[32m`) are not drawn and not copied, neither in the list nor in the opened line (`logs/codes.ts`). Plain text behind one has the colour that it names.
- **Nothing of a line is there twice.** Where the first hit lies beyond what is in sight, the line is scrolled, wrapped or opened.
- Each row has its level's colour at its edge, and errors and warnings a tint. The fields, the volume and the lines are sections of the kit ([the skeleton](query-frame.md)), and the tools of the lines stand in their head where there is room (`LogStream`'s `toolsIn`).

The page fills the window from 1,000 px on: only the fields, the lines and many rows of texts scroll.

## The box

- While the fields of the query aren't known, words run at once and `field:value` stays in the box. It goes on by itself when the fields are there.
- Before the query for everything is there only the labels are known. Other names wait for the fields, since they may be some.
- `level:` means the field that the server names as the level's. Before that is known it waits; it is never taken for a label called `level`.
- The suggestions open on a press into the box, on typing and on the arrow keys, not when a click elsewhere or `/` puts the focus there: they would cover the query and the fields.
- Suggestions come from the fields of the sample; the values of the field that is typed are asked for (`field-values`, or the label's values before any query).
- **A slash before the first word** is left out when a filter follows (`/level:error`): `/` is the key to the box, which may have the focus already. A path stays text.

## The fields

| Shown | When |
|---|---|
| The level | Always first, and counted in all lines: a sample can miss a burst of errors |
| Then | Fields the query asks something of, those in at least 20 % of the lines with more than one value, and all others; each in the server's order |
| Open at first | The first four with a list of values, the others closed. After that each keeps its place and its state (`shownAs`, `inOrder`), so nothing moves under the pointer |
| A range | Numbers with more than 12 values |
| "Find another…" | More values than are listed |

- **Counts are those of the sample, scaled to all lines and rounded to two digits,** with a "~". When nobody knows how many lines there are, shares are shown instead. Why, and from how many lines, is
  in the hint beside the row (`whyAbout`, `useHint`): after a rest, as it is on every such row. The whole of a name that is cut is there at once. When every line was read, the counts are exact.
- **An opened field is counted in all lines,** of the query without what it asks of this field, so that other values can be chosen. So is one that the query takes some values of (`takesIn`), opened or not:
  its lines have no others. Until the counts are there the values from before keep their places (`inPlace`). A field that is open at first and has all its values
  in the sample isn't read until somebody opens it. A closed one never is. If it can't be counted the estimates stay, and the hint gives the reason.
- **The values of a field have a sample of their own** (`LogFieldValuesResult.sample`): they are asked for without the field's own filter, so they are about other lines than the page's.
  `lines: null` means that all were counted, and nobody knows how many they are.
- **What answers another question is marked:** `old` of `useLogFields`, `useFieldValues` and `useLogsVolume`, whatever comes of the new read. A refresh asks the same question.
- **The last label of a query can't go,** so its other values are those of the label in the time range, by name and without numbers.
- **A tick** takes one more value in, or out again: `=~` of all that are ticked. While some are taken in, the others have no **Not**: there is nothing to leave out. The key `x` says so.
- At most the last 31 days are asked for (`isCut`), as the server takes no more.
- The fields are one grid with one stop for Tab. Arrows, Home and End move; `o` is Only, `x` is Not.
- Every surface ends at the list's right side, every number and button 6 px before it, and the scroll bar stands 8 px beside it. The values of a field scroll without a bar of their own.
- The head says how many fields there are, and "2 of 5" when a query has narrowed them (`useOfAll`). The glass opens the search.
- Under 1,000 px they are a sheet from the bottom (`useNarrow`).

## What is read, and when

| Read | When | Rank |
|---|---|---|
| The query for everything (`logql/begin`) | Without a place to look in, or for what is said of one about everything | 0 |
| Lines (`logql/range`) | Each run; pages while scrolling | 0 |
| Volume | Each run, but not for a query that counts | 1 |
| Fields | Once the lines are there | 1 |
| Values of an open field: the level, one with values taken in, one with more values than the sample gives, one opened by hand. Of a typed field | With the fields; on opening; on typing `field:` | 2 |
| Names and values of labels | Once a visit and range; values only for the places and the box | 2 |
| Lines and errors of the places (`logql/places`, one read) | With the places, up to a day; again when an auto-refresh has moved the range by a minute, and on the next visit when the count wasn't finished. Cancelled when a place is chosen | 2 |
| Lines without one of the filters (`fields`) | When nothing was found: one after the other from the last, four at most, until there are lines | 1 |

- **`ReadGate` lets four run at once.** The others wait by rank. A read that is cancelled gives its place back at once, and never starts if it was still waiting. Reads of alerts
  and the Inspector don't go through it.
- **Another query, range, order or tenant, and leaving the page, cancel the reads before.** Each read belongs to a key, so a late answer has nowhere to go.
- **An auto-refresh reads the lines and the volume, not the fields.** Refresh now reads all.

## States

| State | What shows |
|---|---|
| First read | Grey rows as high as lines and fields |
| Another query | The lines, bars and fields from before, dimmed (`data-old`), never across tenants or label filters |
| Slow, from 3 s | How long, "Last 15 minutes", Stop, over the lines |
| Stopped | The lines from before, "Read again" |
| Too many streams | Values of a label to look in: the best of `PLACES` that the query doesn't pin down. No shorter time, as that doesn't help. *Leave out* the values that `begin` found too large, unless the query names that label itself |
| Too much for other reasons, or too late | A shorter time, errors only, or again |
| No lines | `inTheWay` looks for the filter that leaves none: how many lines there are without it, and a button for that. When none alone does, a longer range is the main button. The buttons come with the answer, so none changes under the pointer |
| An error in the text | Underlined and said below; "Add the closing bracket" when that is it. Lines from before stay |
| No query yet | Grey rows; from 3 s on how long |
| No query for everything | Why, *Try again* if that can help, and the same places as above, of any label, with their errors and lines. A place without says why: none in this time, too many streams, or not counted yet. In short beside the name, in words for screen readers and as a hint on hover and focus. A count that failed, or a range over a day, is said above the list, and as of when the numbers are once they are 5 minutes behind the range |
| Too many streams, in a query that a click can't change | What to change in its text, and no places (`takesPlace`) |
| Stopped or failed on the first read | No grey rows, and nothing says that it is read |

**An alert** made here from a query that lists lines counts them over 5 minutes ([`countQuery`](log-queries.md#when-the-numbers-differ)).

## Tests

| Gate | |
|---|---|
| `unit:log-page` | `explore/logs/*.test.ts`, `logs/lineField.test.ts`, `pages/explore/LogsPage.query.test.tsx` |
| `unit:logs-open`, `unit:logql-everything` | `pages/explore/LogsPage.open.test.tsx`, `editor/lang/logql/everything.test.ts` |
| `unit:log-page truth` | `pages/explore/LogsPage.truth.test.tsx`: whose numbers show, Undo, nothing typed is lost, buttons that work |
| `unit:editor-typed-on` | `editor/typedOn.test.tsx` |
| `unit:log-fields-page` | `api/http/logFields.test.ts` |
| `unit:logs-page` | `pages/explore/LogsPage*.test.tsx`: the run, the address, the cards |
| `e2e:log-page` | `e2e/log-page.spec.ts`: the lit change, nothing moves, axe in both themes, the sheet on a phone |
| `e2e:logs-open` | `e2e/logs-open.spec.ts`: lines at once, wide and on a phone; a text that waits |
| `e2e:keyboard` L33 | `e2e/keyboardExplore.ts` |
