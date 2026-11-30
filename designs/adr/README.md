# Architecture Decision Records

| # | Decision | Status |
|---|---|---|
| [0001](0001-rust-wasm-everywhere.md) | Rust/WASM everywhere; browser JS is a byte/event shim only | **Superseded** (2026-11-19) → 0014, 0015 |
| [0002](0002-no-js-ui-framework.md) | No JavaScript UI framework (React, Vue, Svelte, Angular) or JS component libraries | **Superseded** (2026-11-19) → 0014 |
| [0003](0003-wgpu-rendering.md) | wgpu for all rendering: WebGPU primary, WebGL2 fallback, native headless | Proposed |
| [0004](0004-leptos-dom-rooms.md) | Leptos for DOM rooms | **Superseded** (2026-11-19) → 0014 |
| [0005](0005-arrow-wire-format.md) | Arrow IPC from BFF to browser; JSON only for config/CRUD | Proposed; applies from the chart engine on (0014 §5) |
| [0006](0006-pulsusdb-and-postgres.md) | PulsusDB for all telemetry; PostgreSQL for configuration and state | Accepted (amended by 0009, 0012) |
| [0007](0007-in-house-vis-engine.md) | In-house vis engine built from GPU mark primitives | Accepted |
| [0008](0008-dash-alert-evaluator.md) | Pulsus Dash evaluates alerting rules first; migrate to the PulsusDB ruler later | Proposed |
| [0009](0009-optional-object-storage.md) | Optional S3-compatible object storage for large artefacts | Proposed |
| [0010](0010-dash-writes-derived-series.md) | Dash writes derived telemetry back to PulsusDB | **Rejected** (2026-11-18) → 0012 |
| [0011](0011-terraform-provider-in-go.md) | Terraform provider written in Go | Proposed |
| [0012](0012-derived-state-in-postgres.md) | Dash-derived state (alert history, baselines, anomaly scores, change events, fallback pyramids) lives in PostgreSQL | **Accepted** (2026-11-18) |
| [0013](0013-metrics-data-scopes.md) | Data scopes on metrics without promoted resource attributes | Proposed — **open decision** |
| [0014](0014-typescript-react-web-client.md) | TypeScript, React and Vite web client; a WASM chart engine later behind a typed API | **Accepted** (2026-11-19; amended by 0016, 0017, 0019, 0020, 0022, 0023, 0024, 0025, 0026, 0027, 0028, 0031, 0038, 0039, 0044, 0051) |
| [0015](0015-go-bff.md) | The BFF is written in Go | **Accepted** (2026-11-19; amended by 0021, query validation) |
| [0016](0016-asset-integrity-verified-by-bff.md) | Asset integrity is verified by the BFF, not per module in the browser (amends 0014's lazy-chunk SRI) | **Accepted** (2026-11-19) |
| [0017](0017-react-router.md) | React Router (data mode) replaces TanStack Router | **Accepted** (2026-11-19) |
| [0018](0018-query-language-modules.md) | One PulsusDB client with a module per query language; one QueryLanguage per language in the browser | **Accepted** (2026-11-21) |
| [0019](0019-chart-frame-drawn-event-and-frame-id.md) | The chart engine seam reports completed draws (`drawn`) and carries a frame identity (`FrameInit.id`); amends 0014 §3 | **Accepted** (2026-11-21) |
| [0020](0020-chart-camera-commit-and-value-range.md) | The chart engine seam reports camera commits (`commit`) and carries a value-axis range (`valueRange`, `valueAxis`); amends 0014 §3 | **Accepted** (2026-11-21) |
| [0021](0021-query-planning-is-server-side.md) | Query planning (substitution, rate rewrites, size limits) is server-side, in the Go language modules; the browser sends inputs, not a plan; amends 0015 "Query validation" | **Accepted** (2026-11-21; §1 rate window revised 2026-11-27, #303; §1 step amended by 0038) |
| [0022](0022-chart-thresholds-and-stat-sparkline.md) | The chart engine seam carries threshold lines (`thresholds`, `thresholdLabels`) and draws a stat sparkline; amends 0014 §3 | **Accepted** (2026-11-22; amended by 0031, 0037) |
| [0023](0023-chart-event-markers.md) | The chart engine seam carries event markers (`setEvents`, `eventLabels`), drawn as lines over the series with labels in a band above the plot; amends 0014 §3 | **Accepted** (2026-11-23; amended by 0031) |
| [0024](0024-markdown-runtime-dependencies.md) | Markdown runtime dependencies: `commonmark`, `parse5` and `parse5-sax-parser` join the runtime allowlist, the parse5 tree and tokenizer used together as a union; amends 0014 §7 | **Accepted** (2026-11-25) |
| [0025](0025-chart-frame-selection.md) | The chart engine seam carries the selection (`setSelection`, the `select` item) and draws it in the layer pass; amends 0014 §3 | **Accepted** (2026-11-25; amended by 0032) |
| [0026](0026-engine-csp-and-worker-policy.md) | The chart engine's CSP: `'wasm-unsafe-eval'` and the `pulsus-engine` Trusted Types policy for its worker URLs; assets carry COEP; amends 0014 §9 | **Accepted** (2026-11-25; amended by 0033) |
| [0027](0027-geomap-frame-seam.md) | The chart engine seam carries the geomap (`geomap` kind, `geoCommit`, `geoBrush`, `geoMarks`, `setFocusMark`, `cameraKey`) in one Web Mercator world that never repeats across ±180°; amends 0014 §3 | **Accepted** (2026-11-25) |
| [0028](0028-chart-seam-bar-chart.md) | The chart engine seam carries the bar chart (`barchart`, `categories`, `mark`, `pick`, `coverage`) with one category extent and layout for every engine; amends 0014 §3 | **Accepted** (2026-11-26; amended by 0029) |
| [0029](0029-bar-chart-keys-and-brush.md) | The bar chart takes keys and brushes (`keyTarget` mirror listbox, `PickEvent.source`, focus mark, brush band); amends 0028 §4 | **Accepted** (2026-11-26) |
| [0030](0030-engine-camera-controller-on-main.md) | A 2D engine frame's camera controller is the application's (#93's, shared with Canvas 2D), on the main thread; the worker applies the camera, band and value view from the input ring and emits no `commit`; amends 0014 §2 and 0020 decision 4 | **Accepted** (2026-11-26) |
| [0031](0031-gpu-engine-default-renderer.md) | The GPU chart engine is the default renderer and Canvas 2D the fallback; only `canvas2d` forces Canvas 2D; a failed boot marks the session; every build includes the engine; amends 0014 §4, 0022 decision 2 and 0023 decision 4 | **Accepted** (2026-11-26) |
| [0032](0032-selection-dims-as-one-layer.md) | While a selection is active, a line chart's unmatched series are dimmed together: one layer composited once at `dimmed`, in every renderer; amends 0025 | **Accepted** (2026-11-26) |
| [0033](0033-st-render-worker-script.md) | The `pulsus-engine` policy admits the single-thread render worker (three exact URLs); pages that are not isolated, and browsers without `Atomics.waitAsync`, get the ST engine; amends 0026 | **Accepted** (2026-11-27) |
| [0034](0034-grid-part-joined-into-one-chunk.md) | A streamed grid part's batch chunks are joined into one chunk on the pool (one more exact-size copy); the MT engine's DSF memory contract; DSF is MT-only until #281; amends T04-015 | **Accepted** (2026-11-27; §3 amended by 0038) |
| [0035](0035-platform-ui-face.md) | The platform UI face on Apple systems (`html[data-platform="apple"]`); Inter and JetBrains Mono stay self-hosted and draw every canvas; amends 0014 §1 | **Accepted** (on merge of #282 Part 1) |
| [0036](0036-line-spec-area.md) | The line `VisSpec` carries `area`; engines draw a gradient area under 1–4 series along the line's joins (one gap rule, the piecewise edge rule), none under a selection, lanes, forced colours or reduced transparency; amends 0014 §3 | **Accepted** (on merge of #282 Part 2b) |
| [0037](0037-stat-graph-mode-none.md) | A stat's graph mode `none` draws the value alone, centred, with no sparkline; absent means sparkline; amends 0022 decision 4 | **Accepted** (on merge of the #297 fix; decision 3 amended by 0051) |
| [0038](0038-page-range-store-and-scope-lease.md) | Board range data from a page-wide store of 256-step buckets under a scope epoch, `scope_seq` and a 5 min lease; the client picks a ladder step, the server validates and plans; a line frame holds its window ± 1 with `fit`; one scheduler for every board range request; amends 0021 §1, 0014 §3, 0034 §3 | **Accepted** (on merge of #304) |
| [0039](0039-data-crossfade-on-the-seam.md) | The series `FrameData` carries `transition: 'crossfade'`; both engines fade the line over 150 ms; reduced motion cuts; amends 0014 §3 | **Accepted** (on merge of #304) |
| [0040](0040-service-map-api-snapshot-and-stream.md) | The service map API is a binary topology snapshot per scope plus a server-pushed change stream, with REST detail reads; no GraphQL | **Accepted** (owner, 2026-11-28) |
| [0041](0041-state-timeline-seam.md) | The chart seam gains the state timeline: `StateTimelineSpec`, the `segment` item, the summary's `states` and `facts`, `FrameInit.panelId` and frame-owned keys on the shared camera; Canvas 2D draws it until the engine port; amends 0014 §3, §4 | **Accepted** (on merge of #170) |
| [0042](0042-app-worker-policy.md) | Application workers start through one `pulsus-app-workers` Trusted Types policy in `client/src/workers/`, admitting a build-checked allowlist of bundled worker URLs; T03-001 has no exception; amends 0026 and 0033 | Proposed |
| [0043](0043-line-spec-style.md) | The line `VisSpec` carries `style` (fill and stack) and `thresholdDirection`; both engines stack in f64 and fill CPU-clipped bands from base or floor; `HoverRow.drawn` places a stacked row; amends 0014 §3 | **Accepted** (on merge of #405) |
| [0044](0044-chart-3d-view-and-engine-rebind.md) | The chart seam gains the 3D view (`setView`, `view3d`), the comparison layers and the rebind to the engine; amends 0014 §3 and 0031 | **Accepted** (on merge of #69 Part 1) |
| [0047](0047-chart-seam-bar-gauge.md) | The seam carries the bar gauge: `bargauge` with its shared scale, modes and track, up to 2 000 `categories` rows scrolled on the engine, the bar chart's input, and `setFocusMark` to focus and reveal a row; Canvas 2D until #69's marks; amends 0014 §3 | **Accepted** (on merge of #415) |
| [0048](0048-board-refresh-follow-glides-together.md) | A board's charts glide together on a refresh: a chart whose answer is in waits for the board's other answers (at most 2.5 s), then all glides start in one frame; the follow's hold is 3 s; an equal spec is not sent again; a follow draws no stale hatch; amends T02-007's v1 note | Proposed |
| [0049](0049-3d-forms-equal-pose-and-comparison-layers.md) | 3D forms of the metrics kinds: front and top equal-pose classes on the T27-012 morph; the bar chart, pie and ungrouped histogram take depth from comparison layers at −1 d and −7 d; the pie in 3D is comparison rings, never tilted; amends 0014 §3 | Proposed |
| [0051](0051-chart-seam-stat-tiles.md) | The chart engine seam carries stat tiles and the pie: `stats` data, the stat modes, the shared tile grid, the stat's value axis, and the `pie` kind with its layout and validation; amends 0014 §3 and 0037 decision 3 | **Accepted** (on merge of #174 and #175) |
| [0054](0054-refresh-glide-frames-hold-the-summary.md) | A refresh follow's motion frames hold the frame summary: each frame is reported in `drawn.glide` and the landed summary goes out once, so a glide frame renders nothing on the page; Canvas 2D draws it with no layer blit; `bench:refresh-glide`; amends 0014 §3 and T02-007's v1 note | Proposed |

Format: context, decision, consequences. An ADR is immutable once Accepted. It can be changed
only by a later ADR that supersedes it.
