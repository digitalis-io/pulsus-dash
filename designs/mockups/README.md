# Mockups

Mockups are hand-authored SVG files. They are **illustrative**: requirements in `product/` win
over a mockup, and a mismatch is a defect in the mockup.

## Conventions

- **Canvas:** `viewBox="0 0 1440 900"` (desktop) · `0 0 390 844` (phone) · `0 0 3840 2160` (wall).
  Always set `width`/`height` equal to the viewBox.
- **Theme:** dark by default, with tokens from [08 Visual language](../product/08-visual-language.md):

  | Token | Value | Token | Value |
  |---|---|---|---|
  | canvas | `#0E1014` | surface-1 | `#15171C` |
  | surface-2 | `#1D2026` | hairline | `#FFFFFF` at 8% (`#FFFFFF14`) |
  | text | `#E9EBEF` | text-muted | `#9AA1AC` |
  | ok | `#2FB59A` | watch | `#D9C84A` |
  | degraded | `#E8923A` | failing | `#E0457B` |
  | unknown | `#6B7280` + hatch | accent / focus | `#4D9BFF` |
  | series-1…8 | `#7AA2D6 #C9A36B #8FBF8F #B48FC9 #6FB8B8 #C98F8F #A8A8D9 #BFB07A` | | |

  The chrome tokens follow the #282 refresh ([08](../product/08-visual-language.md) §3.1); the
  existing SVGs keep the earlier values until they are redrawn.

- **Type:** `font-family="Inter, system-ui, sans-serif"` for the UI and
  `"JetBrains Mono, ui-monospace, monospace"` for data and code. Sizes are 11/12/13/16/20 px,
  with tabular numerals for numbers.
- **Layout:** 32 px top bar, 40 px Time Ribbon, 4 px grid, 8 px gutters, 6 px radius, 1 px
  hairlines.
- **State is always encoded twice:** colour plus a glyph or ring: OK ●, Watch ◐, Degraded ◉, Failing ■, Unknown ○ (hatched), with solid or dashed rings. Unknown
  is hatched.
- **Realistic content:** use the storyboard incident from [13](../product/13-core-flow-storyboard.md):
  - checkout degraded since 12:22, origin `psp-api`;
  - ⚙ timeout config change at 12:19;
  - INC-2041 with investigation INV-2041;
  - ~€38k/h at risk.
- **Self-contained:** no external images or fonts, no scripts. `<title>` and `<desc>` are
  required (accessibility). Group logical regions with `<g id="…">`.
- **Annotations:** design callouts sit outside the UI area or in a `<g id="callouts">` layer,
  drawn in accent dashed lines and numbered (①②③). They are referenced from the product doc
  that owns the screen.
- **File names:** `NN-short-name.svg`, numbered in storyboard/reading order.

## Rendering check

```sh
google-chrome --headless=new --disable-gpu --no-sandbox --window-size=1440,900 \
  --screenshot=out.png file://$PWD/mockups/01-atlas-topology.svg
```

## Index

| File | Screen | Owning requirements |
|---|---|---|
| [01-landscape-map.svg](01-landscape-map.svg) | **3D globe** (Map view, ⌥1): real Earth (continents, shaded relief, ocean, atmosphere, night side with city lights), regions as hex districts (height = load), eu-west-1 Failing with ⊕ beacon, great-circle arcs, unplaced/outside-estate sites, docked 2D error-rate strip | [15](../product/15-estate-navigation.md), [07](../product/07-alerting.md) |
| [01-landscape-map-2d.svg](01-landscape-map-2d.svg) | (2D `T` variant) Atlas Map view (L0): regions and DCs on a dot-matrix world map; eu-west-1/prod-eu-1 Failing for INC-2041; layer, view and L0–L5 ladder; care queue | [15](../product/15-estate-navigation.md), [07](../product/07-alerting.md) |
| [02-atlas-topology-2d.svg](02-atlas-topology-2d.svg) | (2D `T` variant of 22) Topology view: 43-node service graph with team territories; ⊕ psp-api, dashed victims, causal path, ⚙ 12:19; First Light lanes; Inspector | [15](../product/15-estate-navigation.md), [06](../product/06-ai-copilot.md) |
| [03-infra-cluster.svg](03-infra-cluster.svg) | **3D Infra view** (⌥4, capacity): node pools as glass nodes on plinths (allocatable / requested / used), batch-etl bulging, psp-api node Failing, docked node memory and pool headroom | [15](../product/15-estate-navigation.md) |
| [03-infra-cluster-2d.svg](03-infra-cluster-2d.svg) | (2D `T` variant) Infra view: prod-eu-1 node grid, pods packed by request, Capacity tint, MemoryPressure node opened at L3; floors indicator | [15](../product/15-estate-navigation.md) |
| [04-segments-matrix.svg](04-segments-matrix.svg) | **3D Segments** (⌥5): region × tier columns (height = error rate), eu-west-1 × Tier 0 glowing with ⊕, SLO plane, docked row bars and Inspector | [15](../product/15-estate-navigation.md), [07](../product/07-alerting.md) |
| [04-segments-matrix-2d.svg](04-segments-matrix-2d.svg) | (2D `T` variant) Segments view: region × service tier, care-sorted, origin/victim cells, Unknown hatched; segment Inspector | [15](../product/15-estate-navigation.md), [07](../product/07-alerting.md) |
| [05-service-lens.svg](05-service-lens.svg) | checkout Lens, **hybrid**: 3D dependency neighbourhood on tier planes with the lit causal path, linked to the 2D golden-signals strip by one time cursor | [04](../product/04-surfaces.md), [05](../product/05-visualisation-catalogue.md) |
| [05-service-lens-2d.svg](05-service-lens-2d.svg) | (2D `T` variant) checkout Lens: 4-lane stacked-axis golden-signals strip with −7d ghost and ⚙/◆ markers; dependency mini-map; log/trace pivots | [04](../product/04-surfaces.md), [05](../product/05-visualisation-catalogue.md) |
| [06-metrics-workbench.svg](06-metrics-workbench.svg) | Metrics workbench: PromQL with inline error, rps/p99 dual Y, top "last Tue" X axis with drag and Align on onset, manual-range pin, all-axes crosshair, ⚡/☁/✓ badge | [04](../product/04-surfaces.md), [05](../product/05-visualisation-catalogue.md) |
| [07-logs-workbench.svg](07-logs-workbench.svg) | Logs: LogQL editor, level-stacked volume with brush, patterns "NEW since 12:19", detected fields, paused live stream with trace pivots | [04](../product/04-surfaces.md) |
| [08-traces-workbench.svg](08-traces-workbench.svg) | Traces: TraceQL editor, RED tiles vs −7d, span scatter (density + outliers, 2.000 s ceiling), waterfall with psp-api timeout. *Replaced: SRF-040 to SRF-042 describe the pages of traces* | [04](../product/04-surfaces.md) |
| [09-alert-lens.svg](09-alert-lens.svg) | Alert Lens INC-2041, **hybrid**: 3D incident mini-world (floors, runs-on thread, ⊕), docked 2D impact strip, First Light, 14 merged alerts, RCA card whose evidence lights the 3D scene | [07](../product/07-alerting.md), [06](../product/06-ai-copilot.md) |
| [09-alert-lens-2d.svg](09-alert-lens-2d.svg) | (2D `T` variant) Alert Lens INC-2041: impact line, causal sentence, mini-Atlas ⊕ psp-api, First Light, 14 merged alerts, RCA card, ack/escalate/INV-2041 | [07](../product/07-alerting.md), [06](../product/06-ai-copilot.md) |
| [10-alerts-list-timeline.svg](10-alerts-list-timeline.svg) | Alerts List (Alt+6) over Timeline (Alt+7): grouped by incident, all states as colour + glyph/pattern, ◆/⚙ markers | [07](../product/07-alerting.md) |
| [11-rule-editor-backtest.svg](11-rule-editor-backtest.svg) | Rule editor: query, condition/for, labels, 7-day backtest (6 firings, 14 sends), flapping warning, routing + Slack preview | [07](../product/07-alerting.md) |
| [12-routing-simulator.svg](12-routing-simulator.svg) | Routing: policy tree, 7-day Sankey label sets → routes → endpoints, simulator with match reasons, per-endpoint delivery health | [07](../product/07-alerting.md) |
| [13-investigation.svg](13-investigation.svg) | Investigation INV-2041, **hybrid**: pinned 3D evidence scene with E1–E7 pins and a collaborator camera frustum; ledger, hypothesis tree (H1 ✔), timeline, AI dock | [04](../product/04-surfaces.md), [06](../product/06-ai-copilot.md) |
| [13-investigation-2d.svg](13-investigation-2d.svg) | (2D `T` variant) Investigation INV-2041: timeline, evidence ledger, hypothesis tree (H1 ✔), ✦ dock with cited answer, presence, REC | [04](../product/04-surfaces.md), [06](../product/06-ai-copilot.md) |
| [14-board.svg](14-board.svg) | Board "Payments — overview", **mixed**: 3D cluster city and latency surface viewports beside 2D tiles, series, SLO burn, table, state timeline; one shared cursor | [04](../product/04-surfaces.md), [05](../product/05-visualisation-catalogue.md) |
| [14-board-2d.svg](14-board-2d.svg) | (2D `T` variant) Board "Payments — overview": variables, stats, time series in hover-edit, SLO burn, heatmap, table, state timeline | [04](../product/04-surfaces.md), [05](../product/05-visualisation-catalogue.md) |
| [15-command-palette.svg](15-command-palette.svg) | ⌘K palette over a dimmed Lens: fuzzy results by entities/actions/queries/views/keys, preview, ✦ ask | [03](../product/03-interaction-model.md) |
| [16-gallery.svg](16-gallery.svg) | Showcase gallery on a **3D** entry: fleet line stack of 2 000 lanes with fps/frame/points readout, tier and camera switches, editable spec | [05](../product/05-visualisation-catalogue.md) |
| [16-gallery-2d.svg](16-gallery-2d.svg) | (2D `T` variant) Showcase gallery, Line 10⁸: nav, live chart, fps/frame/points readout, tier + theme switches, editable spec, "Use in a board" | [05](../product/05-visualisation-catalogue.md) |
| [17-mobile-alert-card.svg](17-mobile-alert-card.svg) | Phone PWA Alert Lens card (offline): as-of banner, impact, sparkline, ⊕ path, RCA, thumb-zone Ack/Escalate | [07](../product/07-alerting.md) |
| [18-noc-wall-2d.svg](18-noc-wall-2d.svg) | (2D variant of 24) 4K NOC wall: near-monochrome hexbin, one glowing failing block ⊕ psp-api, segment matrix, static-X charts, salience ticker | [01a](../product/01a-audiences-and-perspectives.md), [08](../product/08-visual-language.md) |
| [19-estate-3d-landscape.svg](19-estate-3d-landscape.svg) | **3D** Landscape (L0): regions as plateaus on continents, cluster districts (footprint = capacity, height = load), prod-eu-1 glowing with ⊕ psp-api beacon, victim rings, traffic arcs, care queue | [15](../product/15-estate-navigation.md), [07](../product/07-alerting.md) |
| [20-city-cluster-3d.svg](20-city-cluster-3d.svg) | **3D** City (L2→L3): prod-eu-1 as 40 node buildings in pool districts, pods as floor slabs, one node cut away to pods and containers, Capacity height legend, node Inspector | [15](../product/15-estate-navigation.md), [08](../product/08-visual-language.md) |
| [21-floors-3d.svg](21-floors-3d.svg) | **3D** `V` floors: glass application floor over the infrastructure city; causal path crosses down a runs-on thread to the node and pods; A/L ladders | [15](../product/15-estate-navigation.md), [06](../product/06-ai-copilot.md) |
| [22-topology-3d.svg](22-topology-3d.svg) | **3D** Topology: 45 services on tier planes, bundled arcs with particles, causal path as a lit tube, ⊕ beacon, victims in fog, First Light | [15](../product/15-estate-navigation.md), [05](../product/05-visualisation-catalogue.md) |
| [23-semantic-zoom-flight.svg](23-semantic-zoom-flight.svg) | Storyboard: one continuous camera flight, world → region → cluster → node → pod → container flame, with pre-fetch per step | [15](../product/15-estate-navigation.md), [03](../product/03-interaction-model.md) |
| [24-noc-wall-3d.svg](24-noc-wall-3d.svg) | **3D** 4K NOC wall: calm auto-orbiting estate world, one glowing district with ⊕ beacon, incident rail with salience ladder | [01a](../product/01a-audiences-and-perspectives.md), [08](../product/08-visual-language.md) |
| [25-fleet-line-stack-3d.svg](25-fleet-line-stack-3d.svg) | **3D signal view:** 120 node CPU lines as lanes in depth, hot psp-api lanes lit, time-cursor plane, linked 2D chart, top-preset heatmap | [05](../product/05-visualisation-catalogue.md) |
| [26-latency-surface-3d.svg](26-latency-surface-3d.svg) | **3D signal view:** latency histogram surface with contours, ridge moving to the 2 s bucket, linked 2D slices | [05](../product/05-visualisation-catalogue.md) |
| [27-span-point-cloud-3d.svg](27-span-point-cloud-3d.svg) | **3D signal view:** 10⁷ spans as a point cloud, 2.000 s timeout sheet, 3D box selection driving 2D divergence. *Replaced: requests by duration as counts (SRF-040); the point cloud waits for R2* | [05](../product/05-visualisation-catalogue.md), [04](../product/04-surfaces.md) |
| [28-multicloud-estate-3d.svg](28-multicloud-estate-3d.svg) | **3D hybrid multi-cloud estate** (Map view, ⌥1): provider islands named by text badge only, accounts as fenced lots, one shape per class family, managed vs self-hosted, VPN / interconnect / peering bridges, unknown type drawn as a hatched box; docked provider × class health matrix | [16](../product/16-infrastructure-model.md), [15](../product/15-estate-navigation.md) |
| [29-k8s-workloads-3d.svg](29-k8s-workloads-3d.svg) | **3D Kubernetes Workload arrangement** (Infra ⌥4, group by workload): namespace districts, Deployment towers banded by revision during rollout, HPA ghosts, StatefulSet PVC anchors, DaemonSet ribbons, pending cloud, Service with 0 ready endpoints, control-plane hall, ghosted node floor; docked rollout chart and events | [16](../product/16-infrastructure-model.md) |
| [30-network-layer-3d.svg](30-network-layer-3d.svg) | **3D Network layer** on eu-west-1: virtual networks as glass enclosures, subnet tiles, security-boundary walls, gateways, peering / transit hub / VPN bridges, denied flow stopped at a wall; docked flows table and denied-flow chart | [16](../product/16-infrastructure-model.md) |
| [31-datacentre-hall-3d.svg](31-datacentre-hall-3d.svg) | **3D data-centre hall** (Infra ⌥4, physical layout): racks with U-slot hosts, hypervisor cut-away with VM slabs, ToR / spine discovered links, storage array LUN threads, self-hosted services, PDU load and thermal haze (Facilities layer) | [16](../product/16-infrastructure-model.md), [15](../product/15-estate-navigation.md) |
| [32-globe-dive-to-dc.svg](32-globe-dive-to-dc.svg) | **Dive from the globe into a data centre** (Map ⌥1): filmstrip Orbit 9 800 km → Continent 1 200 km → Metro 25 km → Site 0.8 km on real geography; lon-dc1 campus with halls as buildings (Hall B Watch, cut-away to racks), energy centre, fibre and power entry; altitude ladder; built-in relief imagery chip | [15](../product/15-estate-navigation.md) |
| [33-aws-region-3d.svg](33-aws-region-3d.svg) | **AWS region, Architecture style** (City ⌥3, INF-034), real perspective 3D: the VPC as a glass building whose floors are tiers (edge slab above the roof → public floor with IGW, ALB, NAT → app floor with EKS node buildings → data floor with Aurora), AZ slices through every floor, DynamoDB towers and S3 outside on the region ground, EKS control plane outside the wall, psp-api beyond the cloud boundary; request path descends through the floors; health as badges and rings; docked ALB panel | [16](../product/16-infrastructure-model.md) |
| [34-application-layout.svg](34-application-layout.svg) | Application layout (D9): 240 px sidebar, 56 px page header, board with 24 px padding and 16 px panel gaps. *Superseded by 35 for the shell; still shows the board panel gap* | [02](../product/02-information-architecture.md), [08](../product/08-visual-language.md) |
| [35-application-shell.svg](35-application-shell.svg) | **Application shell** approved 2026-11-19: sidebar top block with the org and tenant switcher, groups Boards, Query (PromQL, LogQL), Starred and Recent, footer Admin and Collapse; page header with breadcrumb, truncating title and star toggle, time range trigger (absolute window from 1520 px), refresh split control and user menu; empty page body with its 24 px padding | [02](../product/02-information-architecture.md) IA-016, IA-021, [08](../product/08-visual-language.md) VL-017 |
| [40-flame-3d.svg](40-flame-3d.svg) | **3D flame**: checkout CPU profile extruded by self, hottest frame first, regressions glowing, minimap, Inspector, top table | [05](../product/05-visualisation-catalogue.md) |
| [41-inspector.svg](41-inspector.svg) | **Inspector** (T25): the floating translucent sheet over the board "checkout overview" for the p99 point at 13:41:20 (fixture P), origin panel outlined and the series highlighted; sections header, value, details, labels, pivots (Query and Logs ±1 min enabled with their Context lines; Traces, Profiles, Entity and Label filter disabled with visible reasons), query with ✎, and the staged actions Pin, Create alert and Ask AI with their M-UI4 reasons; callouts for the material, disclosed pivots, the Esc ladder and collapse | [03](../product/03-interaction-model.md) INT-034, INT-035, [T25](../technical/T25-inspector-and-pivots.md) |
| [42-histogram.svg](42-histogram.svg) | **Histogram** (T21 part 2a): board "release health" with request latency by `version` overlaid as step outlines in colour and dash with exact ECDF curves on a 0–100 % axis, the tooltip open on the 250–300 ms bin (count and share per version, share ≤ x, "Values pooled over Last 1 hour"); pod memory by `region` stacked on a log value axis, seven patterned regions plus "other (2)" in the grid pattern, and the coverage meter's "2 ≤ 0 not shown (log)" button with its per-group popover | [05](../product/05-visualisation-catalogue.md) VIZ-090, [T21](../technical/T21-time-and-distribution-panels.md) |
| [43-bucket-histogram.svg](43-bucket-histogram.svg) | **Bucket histogram** (T21 part 2a-ii): board "release health" with request latency by `version` from histogram buckets on a log axis, one bin per returned bucket with tick labels at the true bounds and "+∞" at the open end, v1 and v2 overlaid in colour and dash with each CDF from cumulative counts; the tooltip on the "0.005 – 0.01" bin ("v1 ≤ 0.01: 62 %", footer "Buckets at 12:00:00 · median ≈ 0.0088 (estimate)"); the coverage meter "120 in (−∞, 0.005] not shown (log) · 1 families with different bounds not shown" with its popover open | [05](../product/05-visualisation-catalogue.md) VIZ-090, [T21](../technical/T21-time-and-distribution-panels.md) |
| [44-genai-overview.svg](44-genai-overview.svg) ([light](44-genai-overview-light.svg)) | **GenAI overview** (AI group landing, INC-3107): tiles for calls, errors, TTFC, tokens/s, tokens by class, cost against budget burn, faithfulness and safety events; cost per hour by model with the budget's even burn and the ⚙ triage v14 marker; latency vs input tokens density with bucketed p95; TTFC, faithfulness by prompt version with the regression note, finish reasons and 429s; models table with conformance | [17](../product/17-ai-observability.md) AIO-036, AIO-013, AIO-012 |
| [45-agent-run-tree.svg](45-agent-run-tree.svg) ([light](45-agent-run-tree-light.svg)) | **Agent run** triage 7f3a9c: call tree with kinds across three services (MCP joined), retry badge, diff with the v13 run, totals without double counting; step timeline with queue, first chunk, generation, a 429 ghost and tool-wait hatching; token-flow river; the selected step's anatomy, context fill, serving instance pivot and redacted input with reveal gated and audited | [17](../product/17-ai-observability.md) AIO-030 to AIO-035, [17a](../product/17a-ai-observability-quality-and-intelligence.md) AIO-041 to AIO-044 |
| [46-cost-governance.svg](46-cost-governance.svg) ([light](46-cost-governance-light.svg)) | **Cost governance**: support budget with multi-window burn and forecast over budget; budgets list; price catalogue v12 with token classes and an unpriced model; cumulative spend with the forecast cone; spend by team, feature and tenant with unattributed; reconciliation with explained deltas; quality-aware model advice frontier from a capped replay | [17](../product/17-ai-observability.md) AIO-020 to AIO-026 |
| [47-eval-regression.svg](47-eval-regression.svg) ([light](47-eval-regression-light.svg)) | **Evaluation regression** for answer_ticket: verdict with test, effect, interval, checkpoint and alpha spent; evaluators × versions with collecting; score distributions with ECDFs; mean over time with the regression annotation; low-score examples with retrieval-miss chips; golden dataset on deploy | [17a](../product/17a-ai-observability-quality-and-intelligence.md) AIO-050 to AIO-055, AIO-083 |
| [48-model-fleet-3d.svg](48-model-fleet-3d.svg) ([light](48-model-fleet-3d-light.svg)) | **3D model fleet** (bubble panel of #481, AI preset): X p95 latency, Y cost per 1k tokens, Z faithfulness, size traffic, colour error rate; near planes hidden; the breaching oss-70b bubble glowing with a billboard and its trail since 13:00; hover card with five values; time scrub; channels, top movers and the docked 2D twin | [17a](../product/17a-ai-observability-quality-and-intelligence.md) AIO-101, AIO-103 |
| [49-chart-bound-alerts.svg](49-chart-bound-alerts.svg) ([light](49-chart-bound-alerts-light.svg)) | **Chart-bound alerts** on the board "checkout overview" (INC-2041): the p99 panel enlarged with the alert editor drawer, its 7-day backtest drawn on the same chart, dashed display thresholds against the solid alert line held as the drag handle, the alert lane with fired and would-have-fired spans; the 5xx panel with the Firing badge, SEV1 alert line, firing tint and a lane with pending hatches, ⚠ onsets and a ✓; a drifted range rule with "Panel query changed since this alert was created", Compare and Re-sync; a NoData badge; a duplicated panel with no rule; the panel menu with Add alert, Promote thresholds and its Alerts list; the drawer with link chip, panel rule switcher, condition, bound variables, backtest figures, severity, routing, labels and Detach | [07](../product/07-alerting.md) ALR-088 to ALR-098 |
| [50-standalone-rule-editor.svg](50-standalone-rule-editor.svg) ([light](50-standalone-rule-editor-light.svg)) | **Standalone rule editor** (Alerts › Rules › New rule): "Standalone · not linked to a board" with Pin to board; refs A and B in PromQL and expression C = A / B; the condition builder (Anomaly disabled with its reason), `for`, keep firing, interval, no-data and error policies; a 30-day backtest with the alert line, would-have-fired hatches and matched incidents; instances now by service; details, labels, annotations, routing preview, links (none) and the rule as YAML with `links: []` | [07](../product/07-alerting.md) ALR-099 to ALR-103 |

## Known mockup defects (to fix)

- **`-2d` files** are the earlier flat versions, kept as the `T` (flattened 2D) mode of the hybrid/3D defaults.

- **Failing glyph:** mockups draw Failing as a ringed ● or ◉. The normative glyph is ■
  ([08](../product/08-visual-language.md)).
- **Timeline:** some screens show the incident unmitigated at 13:02 ("since 12:22 (40m)"). In the
  storyboard the revert happens at 12:24:40. Read these as the "what if not reverted" state.
- **Impact figure:** 09 shows ~9% failing (the 12:30 state), and 17 shows 4.1% (the 12:23 state).
  Both are valid points on the storyboard timeline.
- **Fonts:** renders on machines without Inter or JetBrains Mono fall back to system fonts.
