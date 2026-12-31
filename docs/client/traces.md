# The pages of traces

So far the page of one trace ([SRF-042](../../designs/product/04-surfaces.md#srf-042--who-held-the-request),
[T23 §4.3](../../designs/technical/T23-graph-trace-profile-and-hierarchy-panels.md#43-traces), [ADR-0099](../../designs/adr/0099-one-trace-as-columns-in-lines.md)). For users: [reading a trace](../user/query-traces.md).

A trace is read in an application worker of its own and drawn on a 2D canvas; the engine isn't loaded. No attribute is known by name: `ci:no-built-in-names`.

| Module | What it does |
|---|---|
| `traces/read/trace.worker.ts` | The worker: takes chunks of the body, answers with columns, facts and silhouettes |
| `traces/read/protocol.ts` | What page and worker say to each other. Times are ns after the trace began; a step is a place in the columns |
| `traces/read/columns.ts` | The lines into columns; one first step for all; a step's attributes when they are asked for |
| `traces/read/values.ts` | What can split the trace, and the rule that chooses (T23-041) |
| `traces/read/tree.ts`, `path.ts`, `lanes.ts`, `findings.ts`, `silhouette.ts` | Children by start; who held, and own time; lanes and levels; what stands out and the sentence, as kinds and numbers; how many work at once |
| `traces/read/store.ts` | The page's side: one store and one worker for each reading, ended when the page leaves |
| `traces/draw/scene.ts`, `find.ts`, `paint.ts`, `took.ts` | Where lanes and steps stand; which step is where; the drawing; times as text |
| `pages/traces/one/OnePage.tsx`, `Trace.tsx` | What there is before a trace, and why there is none; what is chosen, and the moment |
| `pages/traces/one/Lanes.tsx`, `lanesView.ts` | The canvas with its buttons and bar; what the hand does with it ([canvas tools](pan-zoom.md)) |
| `pages/traces/one/Head.tsx`, `Moment.tsx`, `StepSheet.tsx`, `StepTable.tsx`, `StepTip.tsx` | The parts. `StepActions.tsx` is the row of ways on from a step |
| `pages/traces/one/useBefore.ts`, `useLogs.ts` | What is usual and what changed before; the way to the logs. Read once all steps are here |
| `state/oneTraceParams.ts` | The keys `split`, `step`, `view`, `at` (T09-023) |

## Reading

1. The body goes to the worker chunk by chunk, handed over, not copied.
2. After the last line of the tree (with steps left out: after `path`) the worker posts `trace` and `facts`: the page draws. Attributes come later.
3. The lines of attributes are kept as bytes. Each is read once for its values, and again when one of its steps is opened.
4. After `end` the steps' own attributes can split the trace, too. If the rule then chooses another one, the lanes change once.

A body without `end`, a line that can't be read and the line `error` are said above what came before them.

**Rules where the design leaves room** (the server's half has to do the same; `wire/fixtures/trace-splits`):

- A step without the attribute changes nothing at a call, whichever side it is on.
- A step whose parent wasn't received, or that was cut out of a ring, hangs under the first step; it is on the path only if there is no single first step.
- Two stretches of one step in a row are one.
- Steps that waited together and are the callers of others that did aren't told: those they waited for are.
- Of findings alike in kind, name and lane the longest stands for all.

## Drawing

Per lane the steps stand by start, with the latest end of each 64: only those in sight are visited. From 150 in sight a lane is a silhouette: the worker counts 4,096 slices of what is in sight and half as much on each side; until
the closer one is there the last one stretches. The path is drawn step by step, those under a pixel joined; if that is over 4,000 shapes, those under two pixels, and so on. What is joined or in a silhouette is counted in the line
under the sentence.

A lane is as high as what it held, by a square root, at least 30 px (22 from 13 lanes on). If the lanes need more than the window has, the page scrolls.

`strengthRamp` gives each lane three colours: the hue for the path, its pale end for steps that wait, a step between for those that work beside it.

## Numbers

100,000 steps: `bench:trace-worker-1e5` holds reading to 1.5 s, `bench:trace-lanes-1e5` the script of a frame to 8 ms.

## Tests

| Gate | File |
|---|---|
| `unit:trace-read`, `prop:path-covers`, `unit:findings`, `unit:splits`, `bench:trace-worker-1e5` | `traces/read/*.test.ts` |
| `unit:trace-lanes`, `unit:trace-took` | `traces/draw/draw.test.ts` |
| `unit:trace-page`, `unit:trace-address` | `pages/traces/one/OnePage.test.tsx`, `state/oneTraceParams.test.ts` |
| `e2e:trace-page`, `golden:trace-lanes`, `bench:trace-lanes-1e5` | `e2e/trace-page.spec.ts`, `golden-trace-lanes.spec.ts`, `perf-trace-lanes.spec.ts` |

The stub has the traces of the server's `tracegen` under the same ids, `7ace` and the number in 28 digits: 1 `typical`, 2 `wide` (100,000 steps), 3 `deep`, 4 `broken`, 5 `plain`, 6 `other`, 7 `over` (cut off), 8 `quick`. The large ones
are made in the browser when they are opened (`api/stub/traces/large.ts`), by a small writer of lines (`build.ts`) that tests use for any tree.
