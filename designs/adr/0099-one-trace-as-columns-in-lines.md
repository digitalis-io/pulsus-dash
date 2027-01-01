# ADR-0099: One trace goes to the browser as columns in JSON lines, is read in an application worker, and is drawn without the engine

| | |
|---|---|
| **Status** | Proposed (2026-12-31); its schemas, the server's part and the page of one trace are there |
| **Amends** | [T04](../technical/T04-wire-format-and-data-plane.md) §4.3 `trace_tree/1`, whose four Arrow parts it replaces for a trace that a page or a program opens |
| **Applies** | [ADR-0007](0007-in-house-vis-engine.md), [ADR-0014](0014-typescript-react-web-client.md), [ADR-0015](0015-go-bff.md), [ADR-0021](0021-query-planning-is-server-side.md), [ADR-0042](0042-app-worker-policy.md) |
| **See** | [04](../product/04-surfaces.md) SRF-042, SRF-086; T04-020; [T06](../technical/T06-bff-architecture.md) T06-031; [T23](../technical/T23-graph-trace-profile-and-hierarchy-panels.md) T23-040 to T23-045 |

## Context

A trace is a tree of steps, from ten to some hundred thousand, and a step has up to a hundred attributes. The picture needs the tree at once and
the attributes of a step only when somebody asks for them. T04 has a trace as Arrow in the stream that the engine reads. But the engine is 1.5 MB that a trace
doesn't need: lanes for 20,000 steps took 4.1 ms of script a frame on a 2D canvas. Programs read traces too, and they have no reader of that stream.

## Decision

1. **Lines.** The answer is `application/x-ndjson`: one JSON object a line (`TraceLine` in `api/openapi.yaml`), each flushed as it is ready and zipped when the caller
   takes that. In order: `head`; texts and resources before their first use; the tree, 10,000 steps a line, in columns and depth first; the path when steps were left
   out; attributes, events and links, 2,000 steps a line; `end`. The page can be used from the last line of the tree on.
2. **Whole or not.** A body without `end` is an error, never a finished trace. What fails after the 200 has gone out is the line `error`.
3. **One form.** Browser and programs read the same.
4. **Limits are said.** Reading ends at the end of the trace, at 256 MB or at 250,000 steps; at most 100,000 are sent, chosen level by level from the first step, and
   each says how many are hidden below it; the path is then worked out from all that were read, and a step on it that isn't sent gives its time to the next one above it. `cut` says that reading stopped early: then the number of steps is "at least", and nobody is named as the one who held the request.
5. **An application worker** (`traces/read/trace.worker.ts`, on the list of ADR-0042) reads the lines and works out path, lanes and findings. The page gets columns it can draw.
6. **Canvas 2D** draws the lanes, the durations and the map from above. The engine is loaded for what stands up ([ADR-0100](0100-boxes-that-stand-up.md)) and for line charts.

## Consequences

- A trace opens before the engine is there, and where there is none.
- Two decoders less: neither the server nor the client needs Arrow for traces. `trace_tree/1` stays in T04 for a frame of the engine, should one need it.
- JSON is larger than Arrow. Columns, places in lists instead of repeated texts, and gzip bring it to about a third; 100,000 steps are at most 6 MB of tree.
- What is worked out in the server for lists and in the worker for one trace has the same rules twice; the same fixtures hold both.

## Alternatives considered

| Option | Rejected because |
|---|---|
| Arrow in the engine's stream | Opening a trace would wait for the engine; programs can't read it |
| One JSON document | Nothing is seen before all of it is read, and it is held twice |
| Whole steps as objects | Three times the size, and garbage for each of 100,000 |
