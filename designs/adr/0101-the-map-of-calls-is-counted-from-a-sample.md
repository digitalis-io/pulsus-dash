# ADR-0101: The map of calls is plain JSON, counted from a sample of traces, with at most 60 boxes

| | |
|---|---|
| **Status** | Proposed (2026-12-31); the server answers it, the page follows |
| **Applies** | [ADR-0015](0015-go-bff.md), [ADR-0021](0021-query-planning-is-server-side.md) |
| **Leaves** | [ADR-0040](0040-service-map-api-snapshot-and-stream.md), the snapshot and stream of the estate's map, as it is |
| **See** | [04](../product/04-surfaces.md) SRF-044, SRF-085, SRF-087; [T07](../technical/T07-scene-query-planner.md) T07-039; [T23](../technical/T23-graph-trace-profile-and-hierarchy-panels.md) T23-047 |

## Context

The source has a graph of services, but by one fixed attribute, without a filter, and it can be empty where traces are not. The question of the page is who calls whom among *these* requests,
told apart by *that* attribute.

## Decision

1. **Counted from traces.** The server reads up to 1,000 traces of the query, spread over the time, and counts the calls between the values of the chosen attribute. The answer says from how many.
   Rates, failures and durations of the boxes are exact counts of the source, beside the same of a day before (`usual`; absent when there is no such day), by which a box needs a look (T23-047).
   The source counts single steps, so that holds only where no condition can leave out a step of the requests: without conditions, and for such as are about the first step or the whole trace. Some traces that meet a condition with all their steps, such as a region, prove nothing for the others: what breaks it may begin late. Else the numbers are those of the sample (`sampled`), and a sample of 200 traces is the day before.
   The rate of a call is its share in the sample of the box it comes from. What the source counted and no trace of the sample has is shown without calls.
2. **Plain JSON**, one answer (`TraceCallsResponse`), asked again on refresh. No stream: a map of a query is read, not watched.
3. **At most 60 boxes** are drawn. Those with a problem stay single; the others join by the second-best attribute (T23-041).
   A box doesn't carry its value of that one, as most maps have under 60. The page asks for it only then: `groups` of the same query and time, by the chosen attribute and the second one. A box joins where most of its
   steps are; one that isn't recorded has no steps of its own, and joins the others that aren't.
4. **What records nothing** is shown by what its callers say of it, or as "not recorded". It is never left out in silence. Which of their attributes says it is found by a rule (T07-039); who reads the map can name one to be tried first.
   A call that nobody recorded taking is drawn to a value only by proof. Where that is missing, the values that it may have been to carry the number of such calls, so that one that is down doesn't look well in silence.
5. **Who waits** is told for each call (`waited`, by T23-040), so that no sentence says that somebody waits for a message that was only sent.

## Consequences

- A rare call can be missing, so the page says "from 1,000 traces" and never "all".
- The estate's map stays apart: it has entities, their health over time and a stream.

## Alternatives considered

| Option | Rejected because |
|---|---|
| The source's graph | One fixed attribute, no filter, and empty on our data |
| The estate's snapshot and stream | Made for entities that are watched all day; it knows no query |
