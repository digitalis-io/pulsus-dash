# The service map

Who calls whom among the requests of a time, how often, how many of the calls fail, and how long they take against the day before. It is **Service map** in the left menu, between *Boards* and *Query*. For developers: [the map of calls](../client/traces.md#the-map-of-calls).

## What you see

**The sentence** names the one to look at first, and who waits for it: *"fraud fails 31 % of its calls. payments waits for it, and checkout and edge wait for payments."* It is made by fixed rules from the numbers. What fails is named before what is slow, and all others that need a look are counted. If nothing needs one, it says *Nothing stands out*, and what fails often in only a few calls.

**The boxes.** One for each service, or whatever else the map is told apart by. At the left is where requests begin; each column is one call further in. After five calls, the last column holds the rest.

| A box | It means |
|---|---|
| filled pink, **■**, *31 % failed* | It fails over 5 % of its calls, from 100 calls on, whether it did the day before or not |
| filled orange, **◉**, *3.6 × usual* | 95 of 100 calls take over 1.5 times as long as at the same time a day before, and at least 5 ms more |
| a pink edge, *28 % fail for callers* | Those who call it record at least twice as many failures as it does itself. They may have given up waiting, or count an answer such as "not found" as a failure. What is usual for that isn't known |
| a pink edge, *40 % failed* | It fails often, but of fewer than 100 calls, which is too few to be sure |
| a broken pink edge or stripes, **?**, *4.4 % may fail* | Calls that failed may have been to it: others like them went there, but nobody is known to have taken these. They aren't in its numbers, but at *not recorded* or at an address that never answered; the share is what it would be if all of them were its own. With stripes it needs a look |
| a dashed edge | It sends no traces itself: a database, or another company. Its numbers are those of its callers |
| *not recorded* | Calls that nobody took and of which the callers don't say where they went. Some may have been meant for a box on the map |
| several edges behind it, *14 boxes* | Several in one. Press it to see them |
| a dotted edge, *not seen now* | It was there before the last refreshes and isn't in the requests of this time. After three without it, it goes |

**The lines** are calls; thicker is more. Pink ones fail; the twelve with the most calls have their share on them, where it covers no name. Once you point at a box or choose one, its calls run the way they go.

**No caller seen**, at the right, are those that took calls though none of the requests that were looked at went through them.

**The line under the sentence** says what the boxes are, how many kinds of call there are, and from how many requests they are counted. That is a sample of up to 1,000 requests, so a rare call can be missing. Without conditions the numbers of the boxes are those of all calls. With conditions they are those of the sample, and it says so. What could not be read or counted stands above the map.

**At first** the map is counted from 100 requests, so that there is one soon. It then says *So far* and *counted from 100 requests so far*; a line may be missing, and the shares on the lines are rough. The map of up to 1,000 takes its place by itself. If a box would move that you point at, it waits until you point elsewhere, or the next refresh; the sentence is that of the whole map already. *1,000 are counted: show them* shows it at once. A table taken along from the first map is called *so far*.

## What you can do

| To | With the mouse | With the keys |
|---|---|---|
| see all about a box | press it | arrows to it, `Enter` |
| see all about the calls of a line | press it | in the facts of a box, the row of the other one |
| go along the calls | | `→` to the one called most, `←` to who calls most, `↑` `↓` in a column |
| let go | press beside the boxes, or **Everything on the map** | `Esc`, on the map or beside it |
| find a box by its name | the field at the left | `/`; what is chosen is let go |
| see all as a table, and take it along as CSV | **Table** | `Shift+T` |

What a box calls, and all who wait for it, stay bright while it is chosen; the rest steps back.

**The facts of a box** are its calls, failures and time, now and as usual; who calls it, whom it calls, and whether its callers wait for the answer. From there:

- **Its traces** and **Failed ones** find those of the map's requests that went through it, and those in which it failed.
- **Its logs** are those of the same time. It is off, and says why, when the logs have no label for it.
- **Only its neighbours** leaves on the map what hangs together with it.
- **Only requests through it** counts the map anew from just these. The condition then stands above the map, in the place of one on the same attribute; press × to take it out. Calls can't be counted for two steps of a request, so with other conditions above the map it is off, and says so.

On a phone the facts are below the map; a line at its foot says what is chosen and leads there.

## In 3D

**2D / 3D** at the top, or `T`, stands the map up: each column becomes a floor, with the entry on top, and the calls go down; the lowest floor has those of which no caller was seen. What fails has its name and number above it from every side, with a line to its box where others took that place. A press on a box does the same as in 2D.

| To | With the mouse | With the keys, when the map has the focus |
|---|---|---|
| turn | drag | arrows |
| move | Shift and drag, right button | `Shift` and arrows |
| nearer, further | wheel | `+`, `-` |
| as it stood up | double-click | `Home` |

From the menu it opens as you left it; a link opens as the map was when it was copied. 3D needs the graphics engine; where that can't run, the switch is off and says so, and nothing is missing in 2D or in the table. On a touch screen one finger turns, two move and zoom.

## Another way to tell apart

Press the name beside the number of boxes, such as **service.name**, and choose: a region, a version, a pod. The best ones for your data come first. The choice is remembered, and also used for the lanes of a trace.

**What records nothing is named by** an attribute of the calls, found by a rule. Where it reads badly, press it and choose another, such as the address.

## Many boxes

The map draws 60 at most. What needs a look, and what you choose, stays by itself; the rest is joined by the attribute that tells second best apart, such as pods by their service. The list at the left has all of them, and so has the table. If it can't be read what joins them, they are joined by how far they are from the entry, and the map says so.

## Refresh

What is on the map keeps its place when it is counted anew, and what joins the boxes stays. A box that belongs in another column moves there after three counts that say so. If that fails, the last map stays, and it says that it is an older one. Counting takes some seconds for many requests; a faster refresh waits for the answer before.

## Links

The address has the time, the conditions, the attribute and what is chosen: copy it with the button at the top right.
