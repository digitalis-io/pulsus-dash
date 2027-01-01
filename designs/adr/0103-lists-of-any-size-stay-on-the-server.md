# ADR-0103: Lists of any size stay on the server, and say what they leave out

| | |
|---|---|
| **Status** | Proposed (2027-01-01); metrics, labels and values are there, logs and traces follow |
| **Amends** | T07-036 for the lists of names and values |
| **Applies** | [ADR-0015](0015-go-bff.md), [ADR-0018](0018-query-language-modules.md), [ADR-0021](0021-query-planning-is-server-side.md), [ADR-0093](0093-access-tokens-for-programs.md) |
| **See** | [04](../product/04-surfaces.md) SRF-091; [T07](../technical/T07-scene-query-planner.md) T07-041 |

## Context

The query pages loaded whole lists: of a source with 7,000 metrics, 943 KB before the first press. With a million metrics, or a label of ten million values, that breaks the
browser, and it asks the source for work that it may never finish. By single reads of a source of 433,000 series, put in proportion, all names at 100 million series take about 30 s, the labels' names and
the values of the largest label never come, and a part of a name is refused, since the source looks at 200,000 entries at most. The source has no "next page" either: a `limit` cuts its answer, not its work.

## Decision

1. **The server keeps the list; the browser gets pages** of a hundred and asks it to search. One form serves metrics, logs and traces: `POST lists/names` and `POST lists/values`.
2. **A list says what it is:** whole or not, and why not; the time that it is of; each number exact, about or at least, or not there. That a source is late or refuses is an answer, no error.
3. **There is always a way on.** Where not everything can be read, the largest, those of shared boards (marked as not looked up) and the whole name that somebody types still lead somewhere.
4. **The time is read in whole hours**, which is all that the source knows of a metric. So everybody who asks within an hour shares a read.
5. **A late source is asked less, not more.** A question that was late rests for a minute, then twice as long, up to an hour; a person may ask again once a minute. A read of all names may go on by
   itself for a minute, one at a time, since what it finds serves everybody.
6. **Few long searches, and no person ends another's.** A source may work on after we have left it. So a search among values runs to its end and is kept, a tenant has two at a time, a page of a person
   one, and a label that was too slow for two texts rests.

## Consequences

- A page costs a few kilobytes, whatever the size of the source, and the second person costs the source nothing.
- Words and ranks of a search have to be the same in the server and in the page (owed with the catalogue of names).
- Kept lists and remembered pauses are memory of each server; three servers read each list up to three times.

## Alternatives considered

| Option | Rejected because |
|---|---|
| Scrolling through the source | It has no next page; each would cost the whole read again |
| An index of our own, in Postgres | Always behind the source, and a second copy of somebody's names and values |
| Whole lists in the browser, drawn in part | The reading and the sending are what breaks, not the drawing |
| An error when the source is late | The page would have nothing to show, though much is known |
