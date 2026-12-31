# Traces: read one

A trace is one request, or one job, as the steps it was made of: who called whom, and for how long. This page is about reading one. For developers: [the pages of traces](../client/traces.md).

> The page opens from its address, `/t/{tenant}/query/traceql/trace/{id}`. It isn't in the menu yet, and the server doesn't hand out traces yet: until it does, the page says that there is no
> such trace. Finding traces, comparing two and the map come with their own pages.

## What you see

**The sentence** says who held the request longest: *"payments held this request for 1.77 s of 2.84 s, in wait for connection. Three attempts, each stopped after 604 ms."* It is made by fixed rules from
the numbers, never guessed. If nobody held a quarter of it, it says so and names the first three.

**Held** means: the request waited for this step and for nothing below it. At each moment exactly one step holds, so what all held adds up to the whole request.

**The line below** has the name and the time, how long it usually takes (the median of the day before, from 100 steps on), how many steps there are, whether it failed, and what changed in the hour before if one of
your events names the one who held it.

**What stands out** is a row of buttons; each leads to the step.

| It says | It means |
|---|---|
| **3 attempts** | The same step was tried again: two or more failed, at most one didn't |
| **18 in a row** | Eight or more of the same, one after the other, together 5 % of the request or more. One call might do |
| **16 waited together** | Over five of the same, each over a tenth of the request, that ended at the same moment |
| **3 errors began in …** | Where the failure began, and where it stopped or that it reached the caller |
| **1.2 s with nothing recorded** | A step was busy or waited, and none of what it called says with what |

**The lanes.** One lane for each service, or for whatever tells the steps of *this* trace apart. What stands high and in full colour held the request; the line between them hands it on. What is pale worked beside it or waited
for a step below. A red end is a failure, hatching a step whose caller wasn't received. After the dashed line *answered here* the work went on without the caller.

**The row at the bottom** is one moment: who waited for whom, down to the one that held it, what else was at work, and the last thing that step said.

## Moving

| To | With the mouse | With the keys, when the lanes have the focus |
|---|---|---|
| go closer, further | wheel; **+**, **−** | `+`, `-` |
| move along the time | drag; Shift and wheel; the bar at the bottom | `Shift` and `←`, `→` |
| see all of it | **Show all**; double-click beside a step | `Home` |
| fit a step | double-click it | `F` |
| go along who held it, step by step | | `←`, `→` |
| go to the next error | | `E` |
| look at a moment | press there; press beside a step and the moment follows the pointer | |
| open a step | **Open step** | `Enter` |
| see all steps as a table | the list button | `Shift+T` |

On a touch screen one finger moves along the time and two zoom.

## What the lanes are

Beside the number of steps stands what the lanes are, such as **8 service.name**. It was chosen from the data: what changes when one step calls another somewhere else. Press it for another choice. The next trace
starts with your choice, if it can be split by it.

## A step

**Open step** shows how long it took, how much of that was its own work or wait, how long it held the request, its attributes, where it ran, its events and its links to other traces.

**Logs of this moment** goes to the log lines five seconds around the moment that carry the trace's id, from where the step ran. It is off, and says why, when the logs have no label for that.

## Large and broken traces

| It says | It means |
|---|---|
| **99,999 steps drawn as how many work at once** | A lane with 150 steps in sight or more is a hill: the higher, the more work at once. Go closer to see each |
| **12 steps share a pixel with others** | They are too short to be told apart at this distance |
| **100,000 of 143,210 steps shown** | The rest is left out, the deepest first. The sentence is about all of them |
| **At least 187,000 steps. Too large to read whole** | Reading stopped at the limit, so nobody is named |
| **still running** | A step hasn't ended; the picture is as of now. **Refresh now** reads it again |
| **The answer ended early** | What had come is shown. Press **Try again** |
| **Several beginnings** | Steps of one trace without a common first one. Between them nothing was recorded |

## Links

The address has the part in sight, what the lanes are and the open step: copy it with the button at the top right, and others see the same. **Back** undoes the last choice.
