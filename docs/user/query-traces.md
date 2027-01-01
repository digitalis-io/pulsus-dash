# Traces

A trace is one request, or one job, as the steps it was made of: who called whom, and for how long. This page is about [finding traces](#find-traces) and [reading one](#read-one). For developers: [the pages of traces](../client/traces.md).

## Find traces

**TraceQL** under *Query* in the menu, or **Traces** at the top of the [other query pages](query-pages.md). You need no query language: everything has a control, and the text under the controls always says the same.

**To the slowest failed request of one service**: press the service in the list at the left, press **Failed only**, press **Show the slowest** if it is there, and press the first trace.

### What you see

| Part | What it says |
|---|---|
| **The picture** | Every request by when it began and how long it took; the stronger the colour, the more there were. They are counted, not a sample. The number stands above it |
| **The list at the left** | How each service does, or each value of another attribute: requests a second, how many failed, what 95 of 100 took at most, and how that compares with the same time a day before |
| **Traces** | The requests themselves, the slowest first. It says how many they are of: "50 most recent", or "all 76". A failed one is red, one that took at least three times as long as others of its name is orange. Press one to open it |

**A value needs a look** if over 5 % of its requests failed, whether they did the day before or not, or if it takes over 1.5 times the usual and at least 5 ms more, or 3 times the usual, from 100 requests on, today and the day before. Without a day before only failures count, and the list says so.

**What the list is by** was chosen from your data: it is what changes when one step calls another somewhere else. Press the name above the list for another attribute; it is remembered. The number beside it says how many values there are, and of how many when your conditions narrow them. Press the **i** to see which steps are counted, and which of your conditions the list leaves out.

### Look closer

- **Drag over what looks wrong** in the picture. The traces below are those that you selected, and the line above says how many. **Add duration to the query** keeps the durations as a condition, **Zoom to this time** sets the time range, **×** drops the selection.
- **Press a value** in the list to see it alone, another one to change over, the same one again to take it out.
- **Show the slowest** selects the slowest in the picture, so that the list has them all. Among very many that takes a moment: it looks for a duration above which there are 50 to 990. If too many took about as long to tell them apart, or the source stopped counting early, it says so.

### Conditions

Each condition is a chip. Press it to change it, its **×** to take it out. **+ Condition** opens a box: choose an attribute at the left, then its values at the right. What you press holds at once.

| You want | Press |
|---|---|
| one value, or one of several | tick them; the number says how many steps have each |
| all but some | **is not**, and tick them |
| a part of a text | **contains** |
| slower than something | *duration*, then **1s** or your own bounds, with their unit: `500ms`, `2s` |
| an attribute that is there, or missing | **is there**, **is missing** |
| requests, not the steps inside them | *first step of a request*. The page begins with it |
| a request that also has some other step | **Another step of the same request** |

- **inside** beside a number: the steps inside your requests have this value, but not the first one. Pressing it asks for those steps, and the picture is of them then.
- "Is not" finds steps that have the attribute with another value of the same kind. A step without it is found by **is missing**.
- **Two steps of one request** can be found but not counted. The picture is then made from the 1,000 most recent requests, and the list at the left is off.

The box beside the chips is a short cut: a word finds steps with it in their name, `region:eu` is a condition, an id opens its trace, and a text that begins with `{` is a whole query.

The text can be edited; **Enter** runs it. What the chips can't say stays as you wrote it and is shown as **Written by hand**.

### Save a query

**Save** keeps the query under a name, for yourself or for everybody, and **Saved** finds it again, as on the [other query pages](explore-logs.md#saved-queries). The name that is offered says what you look for: *service.name is cart, failed*.

- Saved are the text, run or not, and what the list is by if you chose it on this page. **Not saved** are the time range and the refresh: a saved query opens with those you have.
- **What you selected in the picture isn't saved**, and the dialog says so. To keep the durations, press **Add duration to the query** before.
- Which one is open stands in a line over the text, with *changed since* once the page asks for something else. A selection is no change.
- **Clear** and **×** in that line go on without the name.

### With the keys

| Key | What it does |
|---|---|
| `/` | goes to the box |
| arrows in a list | from row to row; `Enter` presses it |
| arrows in the picture | from cell to cell, each is read out; with `Shift` five at a time |
| `S` in the picture | begins a selection, the arrows grow it, `Enter` takes it, `Escape` drops it |
| `Shift+T` | the numbers as a table |
| `Ctrl+Z`, `Ctrl+Shift+Z` | undo, redo |

### If something is missing

Each part reads by itself: a slow one says so and keeps nothing else waiting, one that fails has **Try again**. What is pale is still of the query, time or selection before; the picture says of which time. A refresh changes nothing until the new numbers are there. Over 7 days the list waits until you press **Count them**.

The address has the query, what the list is by and the selection: copy it with **Share**. **Back** undoes the last step.

> What is different about the slow ones, who held each trace, comparing two traces and the map of calls aren't built yet.

## Read one

Press a trace in the list, or open its address, `/t/{tenant}/query/traceql/trace/{id}`. **Traces** above its name leads back.

### What a trace shows

**The sentence** says who held the request longest: *"payments held this request for 1.77 s of 2.84 s, in wait for connection. Three attempts, each stopped after 604 ms."* It is made by fixed rules from
the numbers, never guessed. If nobody held a quarter of it, it says so and names the first three.

**Held** means: the request waited for this step and for nothing below it. At each moment of the request exactly one step holds, so what all held adds up to the whole request. After the answer nobody holds.

Work that goes on after the step that started it has ended wasn't waited for, so it never holds: a cache that is refreshed in the background, or whoever handles a message. Sometimes a trace can't tell, for example
where the caller of a step wasn't received. If that is so for over half of the longest time, the sentence names nobody and says why: *"For 460 ms of 500 ms it can't be told whether POST /quote was waited for, so nobody is named."*

**The line below** has the name and the time, how long it usually takes (the median of the day before, from 100 steps on), how many steps there are, whether it failed, and what changed in the hour before if one of
your events names the one who held it.

**What stands out** is a row of buttons; each leads to the step.

| It says | It means |
|---|---|
| **3 attempts** | The same step was tried again, one after the other: two or more failed, at most one didn't |
| **18 in a row** | Eight or more of the same, one after the other, together 5 % of the request or more. One call might do |
| **16 waited together** | Over five of the same, each over a tenth of the request, that ended at the same moment |
| **3 errors began in …** | Where the failure began, and how far it went: to a step that carried on, to the caller, to nobody because nobody was waiting, or not recorded |
| **1.2 s with nothing recorded** | A step was busy or waited, and none of what it called says with what |

**The lanes.** One lane for each service, or for whatever tells the steps of *this* trace apart. What stands high and in full colour held the request; the line between them hands it on. What is pale worked beside it or waited
for a step below. A red end is a failure, hatching a step whose caller wasn't received. After the dashed line *answered here* (or *ended here*, where there is no caller) the work went on without the caller.

**Usually** stands only beside the time of a whole step, never beside a part of it: a box that says *180 ms* alone is one of several stretches of its step.

**The line at the bottom** is one moment: who held the request then, what else was at work, and the last thing that step said.

### Moving

| To | With the mouse | With the keys, when the lanes have the focus |
|---|---|---|
| go closer, further | wheel; **+**, **−** | `+`, `-` |
| move along the time | drag; Shift and wheel; the bar at the bottom | `Shift` and `←`, `→` |
| see all of it | **Show all**; double-click beside a step | `Home` |
| fit a step | double-click it | `F` |
| go along who held it, step by step | | `←`, `→` |
| go to the next error | | `E` |
| look at a moment | press there; press beside a step and the moment follows the pointer | |
| see what a step was | press it, or **Open step**; press beside a step to close it | `Enter`, `Esc` |
| see all steps as a table | the list button | `Shift+T` |

On a touch screen one finger moves along the time and two zoom.

### One row for each step

A trace whose steps all ran in the same place has no lanes to tell apart. It is shown as rows, from the top down: the first step, and below each step those that it called, one level further in. At the left are the name and how long it took, at the right the bar.

- **Full colour** is the time in which the step held the request, pale is the rest. The thin lines lead from one to the next. A grey name held nothing.
- **The colour** is the kind of step: calls another, own work, serves a call and so on. If nearly all steps are of one kind, it is their name. The line above the rows says which.
- **18 × SELECT stock** is eight or more like steps, one after the other, in one row. Press its name to open or fold it. The time beside it is how long at least one of them was at work. If a step has called very many others by turns, like ones are together in one row, where the first of them began.
- **A red cross** is a failure. Beside like steps stands how many of them failed; a cross without a number means that only steps below them did.
- **Hatched, at the far left** below all others: the step that called it wasn't received, so nobody is named as its caller.

Of a trace with 5,000 steps or more you see first who held it longest; all others begin at the top.

Any trace can be shown so, and any trace can have lanes: press **one row for each step**, or what the lanes are, and choose. If an attribute splits the trace, such as `service.name`, the colour of the rows is that. If it has more than eight values, those that held least share one, and the line says "the others".

| To | With the mouse | With the keys |
|---|---|---|
| go up and down | wheel over the names, drag up or down, the bar at the right | `↑`, `↓`, `Page Up`, `Page Down` |
| open or fold like steps | press their name | `Space` |
| open a step | press its name or its bar | `Enter` |

All else is as in the lanes.

### What the lanes are

Beside the number of steps stands what the lanes are, such as **8 service.name**. It was chosen from the data: what changes when one step calls another somewhere else. If nothing does, there is a row for each step. Press it for another choice. The next trace
starts with your choice, if it can be split by it.

### A step

The details of a step show who called it, from the first step down (press one to go there), how long it took, how much of that was its own work or wait, how long it held the request, its attributes, where it ran, its events and its links to other traces.

**Logs of this moment** goes to the log lines five seconds around the moment that carry the trace's id, from where the step ran. It is off, and says why, when the logs have no label for that.

### Large and broken traces

| It says | It means |
|---|---|
| **99,999 steps drawn as how many work at once** | A lane with 150 steps in sight or more is a hill: the higher, the more work at once. Go closer to see each |
| **30 steps folded into 2 rows** | Like steps, and all that they called, are in one row each. Press its name to open it |
| **12 steps share a pixel with others** | They are too short to be told apart at this distance |
| **100,000 of 143,210 steps shown** | The rest is left out, the deepest first. The sentence is about all of them |
| **At least 187,000 steps. Too large to read whole** | Reading stopped at the limit, so nobody is named |
| **still running** | A step hasn't ended; the picture is as of now. **Read again**, in the line below the sentence, brings what has come since. A trace has a time of its own, so the header has no time range and no refresh here |
| **Too many traces are being read right now** | The server reads a few at a time, and one large one for each tenant. Try again in the seconds that it says |
| **This trace can't be shown** | It is longer than 104 days, one of its times is wrong, or none of its steps can be used |
| **The answer ended early** | What had come is shown. Press **Try again** |
| **The beginning of this trace wasn't received** | What called the first step is missing, so this is a part of a trace |
| **–** as *Own work or wait* | Not known: steps below it aren't shown, or the trace wasn't read whole |
| **Several beginnings** | Steps of one trace without a common first one. Between them nothing was recorded |

### Links

The address has the part in sight, what the lanes are and the open step: copy it with the button at the top right, and others see the same. **Back** undoes the last choice.
