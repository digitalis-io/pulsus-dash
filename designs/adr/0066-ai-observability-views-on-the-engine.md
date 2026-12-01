# ADR-0066: AI observability views are engine kinds with an exact 2D twin: surface, bubble fleet, token river and run spiral

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (new seam kinds `sankey` and `spiral`; `surface` and `bubble` per their own designs) |
| **Source** | AI observability design ([17](../product/17-ai-observability.md), [17a](../product/17a-ai-observability-quality-and-intelligence.md) §8), D16 |
| **See** | [T31](../technical/T31-ai-observability-ingest-model-and-cost.md) §4.9; [T29](../technical/T29-3d-forms-of-the-metrics-kinds.md); [ADR-0044](0044-chart-3d-view-and-engine-rebind.md); [ADR-0049](0049-3d-forms-equal-pose-and-comparison-layers.md); #481 |

## Context

The incumbent's 3D view is a fixed tiered layout of cubes whose geometry carries no data. D16 puts
every metrics chart on the GPU engine with a 2D↔3D morph on `T`. AI observability has data with
real extra dimensions: model × hour × measure, five measures per model, tokens flowing through
agent steps, and runs of thousands of steps.

## Decision

1. Five views are engine kinds on the existing seam and 3D workspace: the latency-vs-tokens density
   (`scatter`), the cost or latency surface (`heatmap` ↔ `surface`), the model fleet (`bubble`, the
   panel of #481 with an AI preset), the token-flow river (`sankey`, new) and the run spiral
   (`spiral`, new).
2. Each 3D form is built from the same frame as its 2D form and morphs with the T27-012 camera and
   T29-002 pose classes; river band widths are exact token counts in both.
3. Every kind renders on WebGPU and WebGL2, and its 2D form on Canvas 2D; each has a table mirror.

## Consequences

- AI views inherit the engine's budgets, fallbacks, Inspector and goldens; no separate 3D stack.
- Two new seam kinds need their own seam specs when built.
- The bubble fleet waits for #481 and the engine scatter work of #69.

## Alternatives considered

| Alternative | Why not |
|---|---|
| A separate WebGL scene for AI views | Duplicates the engine, loses the 2D twin and the fallbacks |
| 3D without data-carrying geometry | The incumbent's weakness; D16 requires depth that carries data |
