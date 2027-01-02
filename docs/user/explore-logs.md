# Query: LogQL

**Query › LogQL** is for finding log lines. You need to know neither the names of the fields nor the LogQL language: click what you want
to see or not, and read the query that comes of it. If you know the language, write it. For developers: [the log page](../client/log-page.md).

**Metrics | Logs | Traces** at the top, and the buttons at the right, are the same [on all query pages](query-pages.md). The tenant in the address chooses the data source. The time range, the auto-refresh interval and **Refresh now** in the header apply here as on boards.

## Start: the newest lines of everything

The page opens with the newest lines of all logs in the time range, their volume and their fields. Nothing has to be chosen first: add a text, type into the box or click a
field at once. What you do while the page still looks for the query waits for it, and then runs.

The text shows the query that runs, such as `{service=~".+"}`. The source of data needs a label for every query, so the page takes the one that most of the log data has, and
says so beside the lines: "Lines with service". Lines without it may exist, which the source can't always say.

- **"Without edge, about 40 % of the log data: too many streams to read together."** The source refuses to read `edge` with the rest. To see its lines, ask for it: `service:edge`.
- **The first label that you ask for** takes the place of what the page had set: after `app:shop` the query is `{app="shop"}`. Texts and fields are added to it.
- **Another time range** may have another label. The page takes that one as long as you haven't changed the query.
- **A query that you type without a label**, such as `|= "timeout"` or `{}`, stays as you typed it, and rows, box and fields work all the same. If you run it as it is the source refuses it, and
  **Look in everything** puts the label in.

Sometimes there is no such query: the source refuses it whatever is left out, or doesn't answer in time. The page says which, offers **Try again** when that can help, and lists the values of a
label. Choose one, or another label in the list beside them. A moment after the names come the errors (with a red mark) and the lines of each. Rest the mouse on one, or go to it with **Tab**, to
read its numbers in full. Where there are none it says why:

| Beside the name | It means |
|---|---|
| **0** | No lines in this time range |
| **too many** | It has too many log streams to be counted. You can open it all the same |
| **–** | Not counted yet: it is when you come back or press **Refresh now**. In a list of over 1,000 services the last ones aren't counted, nor is one whose name is very long or has a reserved word such as `ALERTS` in it |

The numbers may be a minute old, and follow the auto-refresh once a minute. When that fails for some minutes the page says as of when they are. Over more than a day nothing is counted.

## The search box

Press **/** anywhere on the page to go to the box, type, and press **Enter**.

| Type | You get |
|---|---|
| `timeout payments` | lines with both words, large and small letters as typed |
| `"connection refused"` | lines with exactly this text |
| `-debug` | lines without it |
| `status:500` | lines whose field `status` is 500. `status:500,502` for either |
| `-status:200` | all but those |
| `status:>=500`, `took:<1.5s` | a comparison, for numbers, durations and sizes |
| `level:error` | errors, however the lines call the field for it and write the word |
| `{app="shop"} \|= "x"` | this query, instead of the one before |

- **Suggestions** come while you type: fields, then the values of the field, with how many lines have each. **↓** and **↑** choose, **Enter** or **Tab** takes it, **Esc**
  closes the list.
- **A word that can't be used stays in the box, and the page says why.** For `statuscode:ok` it says "There is no field statuscode. Did you mean status?", with a button for that.
- Something like `http://example.test` or `14:05` is searched for as text, and the page says so if it could have been meant as a field.
- **A slash too many** does no harm: `/level:error` is the filter `level:error`. A path such as `/api/v1` is searched for.

## Text in the lines

On top of the page is an empty row to type in: write what to look for and press **Enter**. It becomes a chip below, such as "contains timeout", and the row is empty for the next one. So the lines keep their room, however many texts you add. Click a chip to change it: it opens in the place of the empty row. What is found is lit in the lines; where it is further right than you can see, scroll, wrap the lines or open one. What a pattern finds is lit too, unless the pattern has something rare, such as `\p{Greek}`, or is very large; the lines are the right ones either way.

| Choose | You get lines |
|---|---|
| contains, doesn't contain | with this text in them, or without it |
| matches the pattern, doesn't match the pattern | in which a regular expression fits, or doesn't: `took \d+ms` |
| has an IP address, has no IP address | with an address such as `10.1.2.3`, in a network such as `10.0.0.0/8` or in a range such as `10.0.0.1-10.0.0.9`; also IPv6. Every line is read for this, so choose a label or a text too |

- **+ or** adds another text to a row: one of them is enough. With "contains none of" a line may have none of them. All texts hold together.
- **Aa** lit: capitals count, `Error` isn't `error`. Press it and they are the same; the chip then says "any case". The next new row begins as you left it.
- A row runs when you press **Enter**, leave it, choose something else in its list or press **Aa**. What you typed stays when you choose. **Enter** and leaving it also fold it into its chip. Each run is a step for **Undo**. **Esc** brings back what ran, and folds it.
- **×** on the chip or in the row takes it away.
- **What is wrong is said under the field and isn't run**, such as a bracket that isn't closed or an address that is none. The lines stay those of the query before, and the row stays open until it is right. So does one that the source refuses, with what the source says.
- **Text that you typed in LogQL shows as chips too.** What no choice says exactly stays as it is written, and the reason shows when you point at it or open it: for example `word("…")`, a variable, or a sign that the source doesn't know.
- "Of the changed line", in a row: a stage before it changes the line, and the row looks at the new one. Point at a chip and it says so too.
- A query that counts has no empty row, and the page says why.

## The query: chips and text

Each other part of the query is a **chip** beside the box. Click a chip to turn it into its opposite ("status is 500" becomes "status is not 500"). Click **×** to take it away.

The LogQL **text** is always below. It is the same query: what you click changes the text, and that part lights up for a moment, which is a good way to learn the
language. What you type changes the chips. A part that the page can't read is a chip "written by hand" and stays as it is.

- **Undo** takes back the last change of the query, whether you clicked or typed it. So does **Ctrl+Z** (**⌘Z** on macOS) outside a text field; **Ctrl+Shift+Z** does it again. **Clear** goes back to the lines of everything.
  They change the query only: the time, the order and Wrap lines stay, and you stay on the page. The browser's **Back** goes back through all of it.
- With the box empty, **Backspace** goes to the chips. There **←** and **→** move, and **Backspace** takes one away.
- Take the last label away and the query is of everything again. The label that the page has set stays: the database takes no query without one.
- **Share** has a link, with the time fixed if you like, so others see the same lines.
- **Create alert** opens a new alert rule with this query. If the query lists lines, the rule counts them over 5 minutes. If they can't be counted, the page says why. What a query of everything leaves out is said there too.

## The fields

On the left are the fields of the lines, those most useful to narrow by first and the **level** before all. The first four are open and show their values, the others
are closed: press a field's name to open or close it. The number beside a name says how many values the field has. Behind each value a soft fill shows how many of the lines have
it, and the number at the right says the same.

- **Only** shows only lines with this value, **Not** all but those. They come in place of the number when the pointer or the focus is on a value. A tick or a cross, and the
  colour of the row, show what is in force. Click again to take one back; the **×** of its chip above takes back all of a field.
- **Several values:** tick the box before each. The other values stay in the list, so you can also press **Only** on another one to change to it. While some values are ticked, the
  others have no **Not**, as they are left out already.
- **Mind what the numbers are.** A number with **~** is an estimate from some of the lines, rounded, and a rare value can be missing. Rest on the row to see how many lines were
  looked at and why. A number without it is exact. The levels are always counted in all lines where that is possible.
  Numbers of the query before are dimmed until the new ones are there. The counts of the level, of a field with ticked values, and of a field you have opened, leave out what the query asks of that same
  field, so that you can choose another value.
- **Opening a field** counts it in all lines where that is possible, up to 50 values. Many values scroll by themselves. **Find another…** puts the name into the search box, to type
  one that isn't listed.
- **Numbers** with many values have a range as well: fill in one end or both, then **Only**. The ends are those of the query.
- **A long name** is cut in the middle. The whole of it shows beside the row under the pointer and the focus.
- **Over more than 31 days** the fields are those of the last 31, and the page says so.
- **Fields such as ids**, where nearly every line has its own value, may have no list. **Find another…** puts the name into the box.
- **The glass** in the head, *Find a field*, searches all of them, also those in few lines and those with a single value, which come last.
- **By keyboard**, Tab goes to the list, the arrows move, **O** is Only and **X** is Not.
- **On a phone** or in a narrow window press **Fields**: they come from the bottom.

An auto-refresh doesn't change the fields. **Refresh now** does.

## Keys

| Key | |
|---|---|
| **/** | The search box |
| **J**, **K** | The next and the previous line; **→** opens its fields, **Enter** the Inspector |
| **O**, **X** | Only and Not, on a value in the fields or in an opened line |
| **Ctrl+Z**, **Ctrl+Shift+Z** (**⌘** on macOS) | Undo and redo |
| **Enter** | In the text: run it (**Shift+Enter**: a new line) |
| **A** | Create alert |
| **Esc** | Closes what was opened last |

Letters do nothing of this while you type in a field.

## When nothing shows

| You see | What to do |
|---|---|
| Grey rows | It is being read |
| "Still reading, 12 seconds so far" | Wait, choose **Last 15 minutes**, or **Stop**. The lines from before stay, dimmed |
| "That is too much to read at once" | The query covers more than 100,000 streams. A shorter time doesn't help: choose one of the values listed, or **Leave out** the one that is too large, if the page knows it. In a query that counts, name one in the text |
| "of the query before", beside the volume | The new volume could not be read; the bars are the old ones |
| "That took too much to read" | Choose a shorter time or **Errors only** |
| "No lines match" | The page looks for the filter that leaves no lines, from the last to the first (four at most), and says how many lines there are without it, with a button to remove it. If taking away one doesn't help, choose a longer time |
| "This query can't be read" | The text has an error: it is underlined, and said below. If only the closing bracket is missing, a button adds it |

## Writing a query

- **Completion.** Inside `{…}` the editor offers label names, and label values after `=`, `!=`,
  `=~` or `!~`. The suggestions come from the data source over the time range shown. After the
  selector it offers the pipeline stages (`|=`, `|~`, `| json`, `| logfmt`, `| line_format` and the
  rest), the functions of metric queries, and the durations inside `[…]`.
- **Run keys.** **Enter**, **Ctrl+Enter** (**⌘+Enter** on macOS) or **Run** run the query.
  **Shift+Enter** starts a new line. **Esc** leaves the editor and moves the focus to **Run** (when a
  completion list is open, Esc closes it first).
- **If the editor cannot load**, the query box is plain text with a message to reload. Run and
  Shift+Enter (or Ctrl/⌘+Enter) runs the query.
- **Running the same query again** (Run with the text unchanged) cancels the requests still in
  flight and starts the stream and the volume again.
- **Running an empty query** clears the result.

Run is disabled, with the note "Run is available once the chart has a size.", until the editor and
the width of the results are known. This takes a moment after the page opens.

The text is sent as you typed it. The server builds the volume query from it and checks the size.

## Errors

- A **syntax error** from PulsusDB underlines the place it reports in the text (for
  `{app="x"`, the last character, with "expected '}'"). When PulsusDB gives no position, the whole
  query is underlined and the message ends "(position unknown)". Editing the query removes the
  underline.
- **Busy**, **unavailable**, a network error and an unknown tenant are shown as such, as on
  Query › PromQL.
- When only the volume fails, the **Volume** card says "The volume could not be loaded: …" and the
  lines still show.

## Reading the volume

The **Volume** card is a bar chart of the lines in each time step, stacked by level: critical,
error, warning, info, debug, trace and lines without a level, from the bottom up. Each level has
its own colour, the same as its bar in the log lines. The tooltip under the pointer (or the
keyboard crosshair) names each level with its count, so the colours are never the only clue.

Above the bars are the number of lines and of each level. **Click a level** to see only its lines.

A longer range or a narrower window has longer time steps, so the bars stay wide enough to tell apart. For a moment
while you zoom out, steps can be too narrow to draw: each bar then adds up several, and the chart says how many.

- **Brush** (drag with the right mouse button, or **Alt** and drag) across the bars to set the
  time range of the whole page to that span: the volume and the lines run again for it. It is one
  step in the browser history, so **Back** returns to the previous range.
- **Double-click** zooms out.
- With the keyboard, focus the chart and use the arrow keys to read the values under the
  crosshair.

## The log lines

The **Log lines** card lists the lines, **newest first** by default.

- **Colours** tell the parts of a line apart: names, values, numbers and words of an error. The edge of a row has the colour of its level, and errors and warnings are tinted.

- **On a phone** the order and **Wrap lines** are in **Display**, the sliders button. A line shows its level, its time if its text has none (with the day when the range is longer than one), and two
  rows of its text; with **Wrap lines** all of it. A pattern has two rows of its own under its numbers, and **Baseline** and **Sort** are in **Display** too.
- **Order**: **Newest first** or **Oldest first**. Changing it runs the query again in that order.
- **Wrap lines** wraps long lines onto several rows. It changes nothing that is loaded.
- **Filter lines** narrows the list, as you type, to the loaded lines that contain the text. Case is
  ignored and the text is matched as written (`.`, `*` and the like are not patterns). It runs in
  the browser only: the query is not changed and nothing is loaded again. The field shows how many
  of the loaded lines match (for example `12 of 3,400`, in italics while it is still counting), and
  screen readers hear the count once it is done. A line loaded later (**Load more lines** under the
  matches) is filtered too. **×** or **Escape** clears the filter and shows every line again, at the
  place you were reading. At most 100 000 matches are listed; narrow the filter to see the rest.
- **The minimap** is the narrow column at the right of the list. Its strip stands for every loaded
  line from top to bottom (or every match while **Filter lines** narrows the list), not only the
  part you can scroll to with the scrollbar. A red bar marks where errors are: the longer the bar,
  the more of the lines there are errors or critical (the densest band is the longest bar, and a
  single error still shows a short one). The box over the strip is the part of the list on screen.
  Press anywhere on the strip to jump there (the place you pressed comes to the middle of the
  list), or drag the box to move through the lines.
- **Previous error** and **Next error** (the arrows above the strip) go to the error before or
  after the top of the list and show it on the list's second row; screen readers hear "Error 3 of
  41 loaded lines" and its time. With no error that way they say "No earlier error" or "No later
  error" and nothing moves; with no error loaded at all both are greyed out. The strip itself is
  for the pointer: the two buttons do the same from the keyboard.
- **Display** (the sliders button after Wrap lines) has **Minimap**, to hide or show the column,
  and **Prettify JSON**. Click an item, or move to it with the arrow keys and press **Space**, to
  turn it on or off with the menu kept open; **Enter** does the same and closes it, **Escape**
  closes it.
- **Prettify JSON** shows each JSON line (an object or an array) laid out over several rows: one
  field or item per row, indented two spaces per level, `"key": value`. Only the spaces and line
  breaks between the parts change: numbers, strings and their escapes stay exactly as written
  (`2.50` stays `2.50`, `"x\u00e9"` stays as it is). Other lines show as they are. A printed line
  shows at most 100 rows and scrolls inside itself beyond that; with **Wrap lines** on, each row
  wraps too. **Filter lines**, the fields tree and the Inspector still use the line as written.
- **Dedupe** (in **Display**) folds runs of the same line, one after another, into one row with a
  count such as **×12** before its text. **Exact** folds lines that are exactly the same;
  **Numbers** also folds lines that differ only in their numbers (`took 12ms` and `took 15ms`);
  **Signature** folds lines that differ only in their words and numbers, keeping the punctuation
  (`user=alice logged in` and `user=bob logged in`). **Off** shows every line. Only neighbouring
  lines of the same level fold, so an error never hides under an info line, and the order is
  never changed. While it works through the loaded lines the end of the list says
  "Deduplicating…"; then it says how many lines are hidden (for example "1,234 duplicate lines
  hidden"), and screen readers hear "120 rows for 3,400 loaded lines". With **Filter lines** it
  folds the matching lines. A folded row opens in the Inspector as its first line; turn dedupe off
  to see every line. At most 100 000 rows are listed.
- **Context lines** (in **Display**) show the loaded lines around each match of **Filter lines**:
  **2**, **5** or **10** lines before and after it, or **None**. Type a filter first: until then
  the choices are greyed out and the menu says "Filter lines first". Matches close together share
  their context, so no line shows twice. A match has a blue bar at its left edge (screen readers
  hear "match"); the lines around it are in grey text. Where lines are left out between two groups,
  a thin rule marks the jump, and screen readers hear how many were skipped ("6 lines skipped").
  The count in the field still counts the matches. With **Dedupe** on, repeated matches fold
  together and repeated context lines fold together, but a match never folds into a context line.
  Clearing the filter (**×** or **Escape**) sets Context lines back to **None**. Context lines are
  not kept in the address.
- Each line starts with a coloured bar and a three-letter level glyph, then the line as it
  was written. The glyphs are `CRT` (critical), `ERR` (error), `WRN` (warning), `INF` (info), `DBG`
  (debug), `TRC` (trace) and `UNK` (no level). Screen readers announce the level's name, not the
  glyph.
- **Time.** A line that begins with its own time shows that one alone, exactly as written: it is not put into your time zone,
  so beside lines without one it can be in another. Any other line has the time it was stored with in front, in your time
  zone. An opened line has the stored time in the Inspector, also when the list doesn't show it.
  - A time counts at the very start or after a level, a thread in brackets, a process or the address of an access log
    (`2026-01-01T12:00:00Z …`, `INFO  [main] 2026-01-01 12:00:00 …`, `Jan  1 12:00:00 …`, `10.0.0.7 - - [01/Jan/2026:12:00:00 +0000] "GET …`),
    and in a time field among the first of a JSON or logfmt line (`{"time":"…"`, `level=info ts=…`).
  - It has to be in sight: within the first 60 letters, and in a narrow list, such as a board's panel, within the part of
    the line that fits beside its labels. A list that is made wider or narrower follows.
  - It has to be the stored time, to half a minute, in some time zone. Otherwise it is something else, such as how long a
    step took or when a certificate ends, and both show. By chance such a time can still fit, about one in fifteen: then the
    row shows that one alone, and the Inspector has the stored time.
  - A time without its day (`12:00:00 INFO …`) is enough in a time range of a day at most. In a longer one the stored time
    stays in front, which has the day.
- **Expanding a line.** A line that is JSON (an object or an array) or logfmt (`key=value` pairs,
  such as `level=info msg="cache refresh" took=3.20ms`) has a **›** after its level glyph. Press it
  to show the line's fields under it, one per row; press it again to hide them. It never opens the
  Inspector. Values show exactly as written in the line: `12345678901234567890` and `2.50` are not
  rounded or reformatted, strings are in quotes. A nested object or array shows as `{…} 3 keys` or
  `[…] 12 items`; press it to open it. A long list shows 200 entries, then **Show 200 more (of
  1,234)**. A tree taller than 100 rows scrolls inside the line. Up to 50 lines can be open at once:
  opening another closes the one opened first. The same lines stay open when you filter, and close
  when they are let go (scrolled far away) and loaded again. Lines with text before the JSON, JSON
  over 65 536 characters or nested more than 64 deep are shown as plain lines (and are not
  prettified).
- **Expanding by keyboard.** Focus a line (Tab to the log lines, then **Enter**), then **→** opens
  it and **→** again moves into its fields. In the fields, ↑ and ↓ move, **→** opens a nested object
  or moves into it, **←** closes it or goes back up, **Home** and **End** go to the first and last
  field, and **Enter** on **Show more** shows the next entries. **←** on a top-level field or
  **Escape** returns to the line, and **←** on the line closes it. Screen readers hear the fields
  as a tree named "Fields of the line at" the line's time, with each field's level and position.
- **Only and Not on a line's fields.** Each value in an opened line has them too, on hover and always on a phone. By keyboard: **O** and **X** on the field. The Inspector has
  them on the line's labels.
- **Loading more.** The lines arrive in pages of 1 000. Scrolling near the end loads the next page;
  scrolling back past lines that were let go loads them again. **End of results** marks the last
  line of the time range. When a page fails, the list shows **Retry**.
- **Changed lines.** When lines loaded again differ from the first time (the data changed), the list
  says "These lines changed since they were loaded." with **Run again**, which starts the lines
  from the first page (the volume is left as it is).

## Patterns

**Show** at the start of the card's toolbar switches between **Lines** and **Patterns**. Patterns
groups the lines of the time range by their shape: the parts that change from line to line (numbers,
ids, durations) become `<_>`, so `timeout calling payments after 1500ms` and `… after 900ms` are
one pattern, `timeout calling payments after <_>`. Each row shows:

- **NEW** when the pattern does not occur in the baseline window (the same length of time just
  before, or 1 or 7 days earlier). Screen readers hear "NEW, absent from the baseline".
- the number of lines of the pattern in the time range;
- a small chart of when they happened across the range (60 slots, each scaled to the row's own
  busiest slot);
- the pattern itself, with each `<_>` in grey; hover a long one to read it whole.

In Patterns the toolbar shows **Baseline** (**Previous window**, **1 day earlier**, **7 days
earlier**; 7 days earlier unless you choose another) and **Sort** (**Care**: NEW first, then the
busiest; **Count**: the busiest first; **A–Z**). Filter lines, the order, Wrap lines and Display
are hidden until you go back to Lines, which shows the lines where you left them without loading
anything again. Sort always starts at Care.

A line above the list sums it up, for example "142 patterns · 3 new · baseline 7 days earlier".
It adds "· top 1,000 patterns" when there were more patterns than the list keeps, and "· 2 not
checked" when some candidates could not be proved absent from the baseline (they show no NEW badge).
"No lines in the baseline window; NEW is not shown" means there was nothing to compare with. Screen
readers hear "142 patterns, 3 new" when the list arrives. Tab to the list and press **Enter** to
reach the first row, then **↑** and **↓** to move through the rows. After you change **Sort** or
**Baseline**, Tab back into the list returns to the row you were on (or the first row when its
pattern is gone).

While Patterns is shown, the card's notice is the patterns' own: **Partial data** when the list hit
its 1 000-pattern cap, **Warnings** such as "NEW not verified for 2 patterns", and a note that NEW
compares templates with the baseline window. Going back to Lines shows the lines' notice again.
When the patterns cannot be loaded, the card says "Could not load patterns." with **Retry**.

For a query that is only a stream selector, such as `{app="checkout"}`, the patterns come from
the server and cover the whole time range. Choosing Patterns again, or another baseline you have
already seen, loads nothing again until the query or the time range changes.

### Patterns for a query with a pipeline

For a query with a line filter, a parser or anything else after the selector, such as
`{app="checkout"} |= "payments"`, the patterns are made in the browser from the **loaded lines**:
the lines the card holds (up to 10⁶), not the whole time range. The summary says so: "12 patterns
· 1 new · baseline 7 days earlier · from 3,400 loaded lines". Loading more lines (scrolling in
Lines) adds them; lines the card lets go are taken out again.

- The list fills in as the lines are read, without holding up the page; screen readers hear the
  count once the list and its NEW checks are done.
- NEW is checked against the baseline on the server, a batch of up to 200 patterns at a time (the
  busiest first), at most one batch every 2 seconds. Until a pattern's check comes back it shows
  no badge, and the summary ends "· Checking the baseline…". A badge that arrives while you are
  looking at its row fades in (with reduced motion it just appears); "· 2 not checked" counts
  patterns the check could not prove absent.
- If a check fails, a line under the summary says "Could not check the baseline." with
  **Retry**, and no row shows NEW for that baseline until a check succeeds. Retry sends the batch
  again (still at most one batch every 2 seconds); until it comes back the line says "Checking the
  baseline…" and the badges stay hidden.
- At most 10 000 patterns are listed. Lines of any later pattern are counted in the footer, for
  example "1,234 lines in other patterns"; when listed patterns' lines are let go, those patterns
  are taken off the list and the others take their places.

## Inspect and select

Click a log line (or select a bar in the volume, or a point of a metric query's chart) to open the
**Inspector** over the right of the page, as on [boards](boards.md#inspect-and-select): the line
itself, its level, its exact time in nanoseconds and in your time zone, its stream labels, metadata
and parsed fields, pivots and the query. Selecting text in a line does not open it. The clicked line
is the page's **selection**: matching lines are highlighted with a bar in the gutter, the other
lines of the same stream go grey, and the volume shows the instant as a band.

By keyboard: Tab to the log lines, press **Enter** to focus the first visible line, move with ↑ and
↓, and press **Enter** (or **Space**) to inspect it. **Escape** clears the selection, then closes
the Inspector. **Edit query** (✎) moves the focus to the query editor. The **Logs ±1 min** chip
opens the lines one minute either side of this one, for the same stream labels.

## Label filters

As on [Query › PromQL](explore-metrics.md#label-filters), the board's filters arrive as
`f=<label>=<value>` from a board's **Query** pivot or **Open in Query**, and the server adds
each to every stream selector, for the lines and the volume: `{app="checkout"} |= "error"` with
`f=env=prod` runs as `{app="checkout",env="prod"} |= "error"`. Filters are taken as written (a
board's `job` filter is not translated, unlike the **Logs ±1 min** pivot, whose selector already
holds its translated filters). They show as **Filters** chips under the time summary; **Remove
filter `label=value`** drops one.

## Metric queries

A metric query (a range aggregation such as `count_over_time`, `rate` or `sum by (…)`) draws a line
chart in the **Result** card, one line per series, and no volume, lines or fields. Running it again keeps the
last chart, with a thin bar along its top while it waits more than 300 ms; when the run fails the
chart stays and the error is said under the text. The card says how many series came back
and the step.

A metric chart shows the alert rules that cover its query (a rule whose LogQL query is exactly this
one, on this tenant): their badge in a row above the chart, and the firing tint, alert lines and
lanes on it, as on [Query › PromQL](explore-metrics.md#alerts-on-the-query). See
[alerts in Query](alerting.md#alerts-in-query).

## Partial data

When PulsusDB returns only part of a result, the card concerned shows the **Partial data** badge
with its message and **Narrow the time range**: the lines (warnings from every page loaded are
merged), the volume and a metric chart each have their own. Warnings on a complete result show
under **Warnings**; other notes under **Notes**.

## Refresh, time changes and the address

- **Refresh now** and the auto-refresh interval run the stream and the volume again. Under a fixed
  time range (two dates, not "Last 1 hour") the list goes back to its first page each time.
- Changing the time range (the picker, a brush on the volume, or the `[` `]` `-` `=` keys outside
  the editor) runs both again; the requests for the old range are cancelled.
- The address keeps the query (`q`), `dir=forward` for **Oldest first**, `wrap=on` for **Wrap
  lines**, `minimap=off` when the minimap is hidden, `pretty=on` for **Prettify JSON**,
  `dedupe=exact`, `numbers` or `signature` for **Dedupe**, `view=patterns` for **Patterns** and
  `baseline=prev` or `1d` for its **Baseline**, and the label filters (`f`), with the time
  range. Reloading or sharing it shows the same view. The scroll position is
  not kept.

## Saved queries

**Save** keeps what the page asks for under a name.

| | |
|---|---|
| Name | One is offered; type over it, or press **Enter** |
| Who sees it | **Only you**, or **Everybody**. Everybody needs the role Editor or Administrator. What you save for yourself only you can open, but the [audit log](audit-log.md) has it, with its name and text, for administrators |

What stands in the query is saved, run or not. So are the label filters, the order of the lines, how equal lines are folded, and *Patterns* with what they are compared with. **Not saved** are the time range, the refresh and how you like to read lines (wrapped, JSON over several lines, the minimap): a saved query opens with those you have.

**Until people sign in**, *Only you* reads *Personal*, and everybody who can open the site sees what is in it. The dialog says so. On the day sign-in is turned on, those queries become shared.

**Find one.** **Saved** lists yours and the shared ones, the last changed first. Type a few words of the name or of how the query begins, in any order. A press opens one, or **↓** and **Enter**. **Back** and **Undo** go
to what was there before.

**⋯** beside a query has:

- **Rename…**: type the name and press **Enter**; **Escape** leaves it as it was.
- **Delete…**: asks first. A deleted query can't be brought back, and a shared one is gone for everybody.

**Which one is open** stands in a line over the query, with *changed since* once the page shows something else:

- **Save changes** writes what the page shows over it. For another name, or to change who sees it, use **Save**.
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

## Limits

| Limit | What happens |
|---|---|
| Four reads at once | The others of the page wait for their turn |
| Fields come from 1,000 lines | Rare fields and values can be missing; open a field to count it in all lines |
| 50 values of a field | Type the field's name in the box to find others |
| 128 KB of query text (UTF-8) | Completion pauses and a note says so; Run sends nothing and shows the message |
| 1 000 lines per page | The next page loads as you scroll |
| 10⁶ lines held | Lines far from the view are let go and loaded again when you scroll back |
| The minimap maps the loaded lines | Lines not loaded yet, or let go, are not on the strip; a jump that needs lines let go loads them again |
| 1 000 patterns, 10 NEW checks | The list keeps the first 1 000 patterns; at most 10 NEW candidates are checked against the baseline, the rest are "not checked" and show no badge |
| Patterns of loaded lines | A query with a pipeline lists the patterns of the loaded lines only (up to 10⁶), at most 10 000 of them (the rest are "lines in other patterns"); NEW checks go 200 patterns at a time, one batch every 2 seconds |

Not built yet: live tail, what changed at a peak, adding a query to a board, patterns of a pipeline query over the whole time range, filtering or excluding a pattern, links from a line or a field to its trace,
copying from a field, expanding a folded row, and context lines from the server
around a line (context shows loaded lines only, counted in lines, not time).

Requirements: [SRF-033](../../designs/product/04-surfaces.md#srf-033--log-volume-histogram),
[SRF-035](../../designs/product/04-surfaces.md#srf-035--detected-fields), [SRF-081](../../designs/product/04-surfaces.md#srf-081--one-box-for-words-fields-and-queries),
[SRF-036](../../designs/product/04-surfaces.md#srf-036--log-stream) (the stream and its
minimap), [SRF-034](../../designs/product/04-surfaces.md#srf-034--patterns-as-the-default-for-large-results)
(patterns, in part), [VIZ-035](../../designs/product/05-visualisation-catalogue.md#viz-035--log-patterns-with-new-badge),
[AUD-010](../../designs/product/01a-audiences-and-perspectives.md#aud-010--care-is-the-default-order), [SRF-037](../../designs/product/04-surfaces.md#srf-037--line-expand-and-links) (the
fields tree; links later), [VIZ-034](../../designs/product/05-visualisation-catalogue.md#viz-034--log-stream),
[VIZ-067](../../designs/product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel),
[PRF-020](../../designs/product/09-performance-contract.md#prf-020--10⁶-log-lines-scrollable),
[PRF-030](../../designs/product/09-performance-contract.md#prf-030--cancel-superseded-requests),
[PRF-031](../../designs/product/09-performance-contract.md#prf-031--truncation-honesty),
[IA-022](../../designs/product/02-information-architecture.md#ia-022--deep-links-reproduce-the-view);
design rules [T09](../../designs/technical/T09-query-editors.md) (query editors),
[T26](../../designs/technical/T26-log-panel.md) part L1 (the minimap, T26-001 to T26-005; the fields tree, T26-006 to T26-008;
Prettify JSON and the Display menu, T26-009 to T26-011), part L2 (dedupe, T26-020 to T26-022 and
T26-024 to T26-027; context lines, T26-023), part L3 (patterns, T26-040, T26-041, T26-045 to
T26-051; patterns of loaded lines, T26-043, T26-044, T26-052) and
[ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md) (the server plans the query).
