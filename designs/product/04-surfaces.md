# 04 — Surfaces

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.45-rc · 2027-01-02 |
| **Requirement area** | `SRF` |
| **Source draft** | plans/04-surfaces.md (not tracked) |
| **Depends on** | [01 Vision & principles](01-vision-and-principles.md) · [01a Audiences & perspectives](01a-audiences-and-perspectives.md) · [02 Information architecture](02-information-architecture.md) · [03 Interaction model](03-interaction-model.md) · [05 Visualisation catalogue](05-visualisation-catalogue.md) · [07 Alerting](07-alerting.md) · [08 Visual language](08-visual-language.md) · [09 Performance contract](09-performance-contract.md) · [15 Estate navigation](15-estate-navigation.md) |
| **Technical designs** | [T01 Frontend architecture](../technical/T01-frontend-architecture.md) · [T08 DOM rooms & component kit](../technical/T08-dom-component-kit.md) · [T09 Query editors](../technical/T09-query-editors.md) · [T11 Postgres schema](../technical/T11-postgres-schema.md) |
| **Mockups** | [34-application-layout](../mockups/34-application-layout.svg) · [01-landscape-map](../mockups/01-landscape-map.svg) · [22-topology-3d](../mockups/22-topology-3d.svg) · [05-service-lens](../mockups/05-service-lens.svg) · [06-metrics-workbench](../mockups/06-metrics-workbench.svg) · [07-logs-workbench](../mockups/07-logs-workbench.svg) · [08-traces-workbench](../mockups/08-traces-workbench.svg) · [09-alert-lens](../mockups/09-alert-lens.svg) · [10-alerts-list-timeline](../mockups/10-alerts-list-timeline.svg) · [11-rule-editor-backtest](../mockups/11-rule-editor-backtest.svg) · [12-routing-simulator](../mockups/12-routing-simulator.svg) · [13-investigation](../mockups/13-investigation.svg) · [14-board](../mockups/14-board.svg) · [15-command-palette](../mockups/15-command-palette.svg) · [24-noc-wall-3d](../mockups/24-noc-wall-3d.svg) |

## 1. Purpose & scope

This document specifies every screen ("surface") in the product: the job it serves, its layout
regions, and its key interactions. Section numbers 4.1–4.15 match the source draft because other
documents cite them (e.g. "04 §4.14").

Layouts are given as region tables, so each requirement is unambiguous without a picture. The SVG
mockups illustrate them; where a mockup and a requirement disagree, the requirement wins.
Visual treatment is in [08](08-visual-language.md). The estate experience (Atlas views, zoom ladders,
floors, layers) is specified in [15](15-estate-navigation.md); §4.1 here covers only Atlas encodings
and interactions that are not in 15. Alerting surfaces are specified in [07](07-alerting.md).

Which surface a user lands on, and how each is encoded, depends on their **Perspective**
([01a](01a-audiences-and-perspectives.md)). The role-specific homes (NOC queue, Alert Lens, Platform
Atlas, Release Compare, Journeys) are in 01a; this document describes the shared surfaces.

## 2. Definitions

| Term | Meaning |
|---|---|
| **Surface** | A top-level screen. It is a **space** (content drawn by the chart engine: one GPU scene for the Atlas and a Lens, one canvas per viewport on Boards and workbenches), a **room** (React DOM UI, [ADR-0014](../adr/0014-typescript-react-web-client.md)) or both |
| **Viewport** | One vis instance in a scene ([05](05-visualisation-catalogue.md)) |
| **Context** | Shared filters, time window, comparison and focus ([02](02-information-architecture.md)) |
| **Inspector** | The side panel that shows details and pivots for the current selection ([03](03-interaction-model.md)) |
| **Time range picker** | The Context time window in the page header of every page ([02](02-information-architecture.md) IA-020) |
| **Time Ribbon** | The time overview strip at the bottom of the Atlas and Lens scenes ([02](02-information-architecture.md) IA-028, [03](03-interaction-model.md) §6) |
| **Lens** | An auto-built scene for one entity or a small set (§4.2) |
| **Board** | A curated, saved scene (§4.3) |

## 3. Surface inventory

**Table 4-1 — Surfaces**

| § | Surface | Kind | JTBD ([01](01-vision-and-principles.md) §5) | Milestone | Mockup |
|---|---|---|---|---|---|
| 4.1 | Atlas | Space (3D/2.5D) | Triage, ambient awareness | M-UI3 | [22-topology-3d](../mockups/22-topology-3d.svg) |
| 4.2 | Lens | Space (auto scene) | Triage, root cause, validate change | M-UI2 | [05-service-lens](../mockups/05-service-lens.svg) |
| 4.3 | Boards | Space (curated scene) + room (library/editor) | Build & share, ambient | M-UI5 | [14-board](../mockups/14-board.svg) |
| 4.4 | Metrics workbench | Space | Root cause, build | M-UI1 | [06-metrics-workbench](../mockups/06-metrics-workbench.svg) |
| 4.5 | Logs workbench | Space | Root cause | M-UI2 | [07-logs-workbench](../mockups/07-logs-workbench.svg) |
| 4.6 | Traces workbench | Space | Root cause | M-UI2 | [08-traces-workbench](../mockups/08-traces-workbench.svg) |
| 4.7 | Profiles workbench | Space | Root cause, validate change | M-UI2 | — |
| 4.8 | Correlate (split / stack) | Space | Root cause | M-UI2 (First Light M-UI3) | — |
| 4.9 | Investigation | Room + space | Root cause, collaborate, post-mortem | M-UI4 | [13-investigation](../mockups/13-investigation.svg) |
| 4.10 | Alerts | Room + space | Define alerting, triage | M-UI4 | [09-alert-lens](../mockups/09-alert-lens.svg) · [10-alerts-list-timeline](../mockups/10-alerts-list-timeline.svg) |
| 4.11 | Home | Room | Orientation | M-UI4 | [15-command-palette](../mockups/15-command-palette.svg) |
| 4.12 | Admin & settings | Room | Govern | M-UI1 (enterprise items M-UI6) | — |
| 4.13 | NOC / Wall mode | Space | Ambient | M-UI5 (attention management M-UI6) | [24-noc-wall-3d](../mockups/24-noc-wall-3d.svg) |
| 4.14 | Journeys & customer lookup | Space + room | Business impact, support | M-UI5 | — |
| 4.15 | Release & rollout compare | Space | Validate change | M-UI5 | — |

Every surface is a page of one web application with the layout of
[02](02-information-architecture.md) §3.1 ([mockup](../mockups/34-application-layout.svg)). Boards and the
workbenches are reached from the left navigation sidebar (Boards, Query); their viewports are chart
frames drawn by the chart engine, and by the interim Canvas 2D renderer until the engine lands
([ADR-0014](../adr/0014-typescript-react-web-client.md) §3–§4).

#### SRF-001 — Every surface uses the application layout
**MUST** · M-UI1 · SRE, Engineer, Platform, NOC, Business, Support

Every surface MUST show the application layout of [02](02-information-architecture.md) IA-016: the
left navigation sidebar and the page header with the surface title (or breadcrumb) on the left and
the ⌘K entry, alert count and AI entry (once they exist), the time range picker, the refresh control
and the user menu on the right. A room whose content does not depend on time (for example Admin) MAY
omit the time range picker and refresh control. The Atlas and Lens also show the Time Ribbon
(IA-028). Wall mode (§4.13) is the only exception.

*Acceptance:* Given each surface of Table 4-1 available at the milestone, when it is opened, then the
sidebar and the page header are present, with the time range picker and refresh control on every
time-dependent surface, and for the Atlas and Lens the Time Ribbon; and in Wall mode none of them is
shown.

---

## 4. Surfaces

### 4.1 Atlas — the estate as a living map

**Purpose:** see the entire estate, where it hurts, and how the hurt propagates. Mockups:
[01-landscape-map](../mockups/01-landscape-map.svg), [22-topology-3d](../mockups/22-topology-3d.svg).

> **Note:** The full landscape → infrastructure → container design (two zoom ladders, the app/infra
> floors, the six synced views including Explorer, layers for capacity/cost/coverage, the fetch plan)
> is normative in [15](15-estate-navigation.md). The draft's three Atlas layouts map onto 15's views:
> Topology → Topology, Hierarchy ("city") → City, Geography → Map.

**Atlas regions**

| Region | Contents |
|---|---|
| Page header | Breadcrumb, scope (e.g. `prod ▾`), view switcher (Map · Topology · City · Infra · Segments · Explorer, [15](15-estate-navigation.md) §5), ⌘K, alert count ⚠, AI ✦ |
| Layer bar | Active layer ([15](15-estate-navigation.md) §7) and the active find/hide filter (e.g. `team=payments`) |
| Scene | The active view; territories (region / cluster / namespace) drawn as translucent groups |
| Legend | State glyphs and edge encodings for the active layer |
| Minimap | Bottom-right; whole Landscape with a viewport rectangle |
| Time Ribbon | Bottom; scrub replays health and traffic |

**Table 4-2 — Atlas default encodings (Health layer, Topology view)**

| Channel | Default meaning |
|---|---|
| Node colour | Five-state health ([08](08-visual-language.md)) from SLO burn and anomaly vs baseline; unknown / no data is grey and hatched, never green |
| Node size | Throughput (rps) |
| Node ring | Mini RED donut: share of errors; pulsing ring = active alert |
| Edge particles | Request flow; speed/density ∝ calls/s; red particles ("red rain") = failed calls, drawn only on degraded edges |
| Edge thickness | p95 latency (thicker = slower), toggleable |
| Glow / halo | Deviation from baseline (anomaly score); the eye lands here first |
| Badge glyphs | Recent deploy (◆), config change (⚙), firing alert (⚠), open investigation (✚) |

**Data:** PulsusDB `service_graph` (edges with calls, failed, p50/p95/p99) plus per-entity RED/USE
rollups (recording rules or a dedicated entity-health endpoint;
[T01](../technical/T01-frontend-architecture.md) §5). Baselines and anomaly scores are Dash-derived
state in PostgreSQL ([ADR-0012](../adr/0012-derived-state-in-postgres.md)).

#### SRF-002 — Atlas default encodings
**MUST** · M-UI3 · SRE, NOC, Platform

The Atlas Topology view with the Health layer MUST encode entities and edges as in Table 4-2. State
MUST be encoded by colour and by a glyph or ring, never colour alone.

*Acceptance:* Given the storyboard incident ([13](13-core-flow-storyboard.md)), when the Atlas opens on
Topology/Health, then checkout is drawn degraded with a pulsing ring, the ⚙ badge sits on payments,
red particles flow only on degraded edges, and a node with no data is grey-hatched.

#### SRF-003 — Atlas hover, click and dive
**MUST** · M-UI3 · SRE, NOC, Platform, Engineer

Hovering a node MUST highlight its edges and dim non-neighbours, with a tooltip of its RED numbers.
Clicking MUST open the Inspector with RED sparklines and pivot chips. Double-clicking MUST fly the
camera into the entity's Lens.

*Acceptance:* Given the Topology view, when the user hovers checkout, then its edges highlight within
one frame and the tooltip shows rate, errors and duration; click opens the Inspector; double-click
flies into the checkout Lens within the camera-transition budget of [09](09-performance-contract.md)
(≤ 250 ms).

#### SRF-004 — Lasso to compare
**MUST** · M-UI3 · SRE, Platform

Lassoing a set of Atlas nodes MUST select them, and `B` on that selection MUST run Universal Compare
([05](05-visualisation-catalogue.md) §2). Selecting 2–8 nodes MUST also offer a multi-entity Lens
(§4.2).

*Acceptance:* Given five lassoed services, when the user presses `B`, then Compare opens over those
five; and "Open Lens" opens a multi-entity Lens of the five.

#### SRF-005 — Time scrub replays propagation
**MUST** · M-UI3 · SRE, IC, NOC

Scrubbing the Time Ribbon over the Atlas MUST replay node health and edge traffic across the window,
so that incident propagation is visible as colour spreading along edges. Replay MUST come from the
local summary pyramids without new queries ([15](15-estate-navigation.md) §8).

*Acceptance:* Given the storyboard window 12:15–12:30, when the user scrubs forward, then psp-api
changes state first, then payments, then checkout, at ≥ 60 fps and with no network request during
the scrub.

#### SRF-006 — Topology stays readable at scale
**MUST** · M-UI3 · SRE, NOC, Platform

The Topology view MUST provide:
- ownership/segment super-nodes with bundled edges between them;
- fisheye focus + context around the cursor or selection (hold `Alt` while hovering to magnify);
- `X` to show only the anomalous subgraph plus one hop of context, with an animated collapse;
- find/hide expressions in the filter bar (e.g. `p99 > 1s and team = payments`);
- a stable, org-pinned layout ([05](05-visualisation-catalogue.md) VIZ-029).

*Acceptance:* Given 10k services, when the user presses `X` during the storyboard incident, then only
the degraded path and one hop of neighbours remain; and given the expression `p99 > 1s and team =
payments`, then non-matching nodes are hidden.

#### SRF-007 — Atlas scale and truncation
**MUST** · M-UI3 · SRE, NOC, Platform

The Atlas MUST hold the frame targets of [09](09-performance-contract.md) with 10 000 entities and
50 000 edges, collapsing distant groups into aggregate nodes and expanding them as the camera
approaches. If the service graph is truncated, the coverage meter MUST show it.

*Acceptance:* Given a 10k / 50k fixture, when the user zooms from estate to one namespace, then p99
frame rate is ≥ 45 fps on reference hardware (b); and given a `service_graph` response truncated by
PulsusDB, the coverage meter reads "edges truncated" with the count.

> **Note:** Relies on assumption A1 (PulsusDB `service_graph` edge cap raised to ≥ 50 000).

---

### 4.2 Lens — the auto-built view of one entity

**Purpose:** everything about *one* entity (or a small set) on one screen, with zero configuration. A
Lens is what dashboard users spend days building as "the service dashboard", generated for every entity
type from a template. Mockup: [05-service-lens](../mockups/05-service-lens.svg).

**Lens regions (Service template)**

| Region | Contents |
|---|---|
| Header | Breadcrumb (`prod › eu-west-1 › core › checkout ▾`), current version with deploy age and ◆, owner team, firing-alert count |
| Golden-signals strip | Health (state, SLO attainment, burn rate), Rate (with −7d ghost), Errors (onset marker), Duration (p99 + heatmap, 3D toggle); stacked lanes per [05](05-visualisation-catalogue.md) VIZ-017 |
| Dependencies | Upstream / downstream mini-Atlas, degraded edges marked |
| Spans | Duration × time scatter of every span, outliers visible |
| Log patterns | Error + warn patterns with sparkline, count and NEW badge |
| Profile | Top CPU frames with share and change ▲ |
| Instances | Pods as small multiples, sorted by anomaly, "N more" |
| Time Ribbon | With deploy and change markers |

**Table 4-3 — Lens templates**

| Entity type | Template contents |
|---|---|
| Service | RED + dependencies + spans + log patterns + profile + instances |
| Host / Node | USE: CPU, memory, disk and network saturation; processes |
| Pod | USE, restarts, events, containers, logs |
| Database | Query latency, connections, slow queries |
| Queue | Lag, throughput |
| Endpoint | Per-route RED + exemplar traces |
| Cluster | Control-plane health, nodes, pending pods ([15](15-estate-navigation.md) §4.2) |

#### SRF-008 — Lens per entity type with zero configuration
**MUST** · M-UI2 · SRE, Engineer, Platform

Opening any entity of a type in Table 4-3 MUST show a Lens built from that type's template, with no
user configuration, laid out in the regions above.

*Acceptance:* Given a newly discovered service with metrics, logs and traces, when a user opens it
for the first time, then a Lens appears with every listed region populated, and no board or template
was authored for it.

#### SRF-009 — Lens first paint and refinement
**MUST** · M-UI2 · SRE, Engineer

Warm navigation to a Lens MUST show first coarse data in < 300 ms and be fully refined in < 1.5 s for
a typical service over 1 h ([09](09-performance-contract.md) §2).

*Acceptance:* Given the CI synthetic Lens load against a seeded PulsusDB, when the Lens is opened
warm, then p75 first coarse paint < 300 ms and p75 full refinement < 1.5 s (same percentiles as PRF-010/PRF-011).

#### SRF-010 — Tiles adapt to signal availability
**MUST** · M-UI2 · Engineer, SRE

When a template tile's signal is not ingested for the entity (e.g. no profiles), the tile MUST be
replaced by the next most useful tile. A Lens MUST NOT show an empty tile for a missing signal type;
the coverage meter MUST list the missing signal.

*Acceptance:* Given a service with no profiles, when its Lens opens, then no profile tile appears,
another tile fills the slot, and the coverage meter reads "no profiles".

#### SRF-011 — Anomaly-first ordering
**MUST** · M-UI2 · SRE, IC

During an incident, Lens tiles MUST reorder with a subtle animation so that the most deviant signal is
top-left. The user MUST be able to lock the ordering.

*Acceptance:* Given checkout's errors deviating most, when the incident starts, then the Errors tile
moves to the top-left slot; and after the user locks ordering, a later change in deviation does not
reorder tiles.

#### SRF-012 — Customise Lens as a team override
**MUST** · M-UI5 · Engineer, Platform

"Edit Lens" MUST let a team add and remove tiles for their services, saved as a Lens template override
scoped to a team or tag. "Save as Board" MUST snapshot the Lens into a regular Board.

*Acceptance:* Given team payments adds a "PSP latency" tile, when another payments service's Lens
opens, then it includes the tile, and a search-team service's Lens does not; and "Save as Board"
creates a Board with the same viewports.

#### SRF-013 — Multi-entity Lens
**MUST** · M-UI3 · SRE, Platform

Selecting 2–8 entities (e.g. by lasso in the Atlas) MUST offer a compare Lens with their series
overlaid on shared axes. Selections of more than 8 MUST offer Universal Compare instead.

*Acceptance:* Given 4 selected services, when "Open Lens" is chosen, then one Lens shows their RED
series overlaid with a legend per entity; and with 12 selected, the action offers Compare.

---

### 4.3 Boards — curated scenes

Boards are the classic-dashboard equivalent: application pages whose viewports are chart frames,
each with its own canvas, all drawn by one shared chart engine with one GPU device per page
(SRF-014; the interim Canvas 2D renderer until the engine lands). Mockup:
[14-board](../mockups/14-board.svg).

**Board edit-mode regions**

| Region | Contents |
|---|---|
| Header | Board name with "(editing)", Undo, History, Discard, Save (`⌘S`) |
| Canvas | Viewports on the layout grid; the selected one shows drag and resize handles; a "+ add" slot |
| Viewport editor (modal window) | **Data:** entity binding (e.g. `{{service}}`), signal, query with language picker; **Vis:** auto or explicit vis ([05](05-visualisation-catalogue.md)); **Axes, thresholds, overlays**; **Links / pivots** |

*Note (M-UI1, #61 Part B):* the first edit mode has a toolbar under the page header with Add
panel, Save current time range, Discard, Save (`⌘S`/`Ctrl+S`) and Done; the board name shows
"(editing)"; the panel editor is a centred modal window with a live preview at the top and title,
query language, query and visualisation below (#90). Undo
and History stay M-UI5 with the rest of SRF-020.

*Note (M-UI1, #61 Part C):* the toolbar's left side has a chip per variable referenced in the
queries and `+ Filter` (`label=value`), values in the URL only and not applied to queries until #64;
sections are collapsible with a panel count, collapsed sections neither render nor query, the
Edit-mode collapsed state is saved with the board and View-mode toggles are URL overrides
(`collapse`/`expand`), not saved; the anomaly strip stays M-UI5.

*Note (M-UI1, #64 Part B):* the panel editor gains Thresholds (up to 8 absolute steps, each a
value, a state and a label, and the direction in which values are worse) and Legend (Table or
Hidden). A line or bars panel shows a legend table under its chart (mean, max and last, with the
values beyond a threshold in the threshold's state, and click to isolate), compact with the table in
a popover on short panels; threshold lines are dashed with their labels. A stat panel with
thresholds shows a state chip and its threshold text, and a range query draws a sparkline.
*Note (#295):* Legend also offers List: a dense list of swatch, name and optional last value under
the chart (at most two lines) or at its right, chosen per panel ([T22](../technical/T22-value-categorical-and-table-panels.md) T22-019).

#### SRF-014 — Board layout
**MUST** · M-UI5 · Engineer, SRE, NOC

A Board MUST lay out viewports on a responsive 12-column snapping grid by default, and MUST offer a
free-form canvas option (for NOC storytelling boards), which MAY include 3D viewports. Every
viewport MUST be a chart frame with its own canvas, and all of them MUST be drawn by the one shared
chart engine with one GPU device per page ([ADR-0014](../adr/0014-typescript-react-web-client.md) §3).

*Acceptance:* Given a new board, when viewports are dragged, then they snap to 12 columns; when the
board is switched to free-form, then viewports can be placed at any position, including a 3D Atlas
viewport.

#### SRF-015 — Shared cursor and crosshair
**MUST** · M-UI5 · SRE, Engineer

All viewports on a board MUST share the time cursor and crosshair: hovering any time-based viewport
MUST show the value at that instant in every other time-based viewport.

*Acceptance:* Given a board of 20 time-series viewports, when the user hovers one at 12:22, then all
20 show their crosshair at 12:22 in the same frame.

#### SRF-016 — Lazy collapsed sections
**MUST** · M-UI5 · Engineer, SRE

Board rows/sections MUST be collapsible. A collapsed section MUST NOT query; it MUST show a mini
anomaly strip summarising its viewports.

*Acceptance:* Given a board with a collapsed section of 10 viewports, when the board loads, then no
query is issued for them and the section header shows an anomaly strip.

#### SRF-017 — Variables
**MUST** · M-UI5 · Engineer, SRE

Board variables MUST render as a compact filter bar with values seeded from Context. Changing a
variable MUST re-query only the viewports that use it, crossfading old to new data.

*Acceptance:* Given a board of 30 viewports where 5 use `$region`, when `$region` changes, then
exactly 5 viewports re-query and each crossfades.

*Note (#289, M-UI5 subset):* saved definitions (board spec v9: query, custom and constant kinds),
query-driven value lists, multi-select, All and defaults, and the bar's picker chips have landed; a
pick re-queries only the panels that use the variable ([T07](../technical/T07-scene-query-planner.md)
T07-013, T07-031). The crossfade and the seeding from Context are owed.

*Note (#888, board spec v38): what All means.* All is a pattern, or, with `allMode: "listed"`, the values in the variable's list.

- The second MUST be sent as those values, at most 200 and 65 536 bytes. A longer list, or one that the server cut, MAY be sent as
  every value of the label (`.+`) only where each use in the panel is the whole value of a `=~` matcher, and then every panel that
  uses the variable MUST say so; else nothing is sent and the panel says that the values are too many.
- The same holds for the request that lists another variable's values, whose limit can be lower. A query that is too long with the values
  in it MUST name the variable.
- Nothing MUST be sent while the list loads, when it failed, or before the uses are checked: the pattern is no fallback.
- An empty list is "No data" (VIZ-151) with the reason; a failed, unset or loading variable goes before it.
- The address and the saved default hold All, not the values.

*Acceptance:* Given a list of two pods while the metric has three, when All is picked, then two series are drawn; and when the list grows
to 201 values, then the panel says that it takes every value of the label, and a panel with `pod!~"$pod"` sends nothing.

*Note (#888, board spec v46): text variables.* A variable of the kind `text` is a field in the bar, and its value is what the viewer types.

- It MUST apply on Enter or on leaving the field, never on each key; Escape MUST put back what applies.
- A text MUST NOT change the structure of a query, whatever it is and wherever it stands ([T07](../technical/T07-scene-query-planner.md) T07-031). It is matched as it is
  written, or, where the variable says so (`pattern`), as a regular expression. A pattern that isn't an expression of its own MUST NOT be sent, and
  the field and the panels MUST say why.
- The empty text is a value. The address MUST tell it (`var-q=`) from no text, for which the default applies.

*Acceptance:* Given a default of `error`, when the field is cleared, then the address has `var-q=`, a reload and a copied link show the field empty, and each panel that uses the
variable has sent one request, no other panel any; and given the text `"} or up{job="`, then the query has one more matcher value and nothing else.

#### SRF-018 — Board overview zoom
**MUST** · M-UI5 · Engineer, SRE

`Ctrl/⌘+wheel` over the board background (not over a viewport) MUST zoom the board itself out to an
overview of every viewport's thumbnail and back. Over a viewport the wheel keeps its meaning from
[03](03-interaction-model.md) §4.1 (`Alt`/`⌘`+wheel zooms time; `Ctrl`+wheel is the browser's page zoom).

*Acceptance:* Given an 80-viewport board, when the user `Ctrl+wheel`s over the gutter, then the board
zooms out to show all 80 thumbnails; clicking one zooms back framed on it.

#### SRF-019 — Board capacity
**MUST** · M-UI5 · Engineer, NOC

A board MUST support 200 viewports on one page. Off-screen viewports MUST neither render nor query
([09](09-performance-contract.md) §3).

*Acceptance:* Given a 200-viewport board, when only 12 are on screen, then only those 12 have issued
queries and are drawn, and scrolling holds the frame targets.

#### SRF-020 — Edit mode
**MUST** · M-UI5 · Engineer

`Shift+E` (or the Edit button) MUST enter edit mode with the regions above. Every edit MUST be
undoable, and the History control MUST list edits since the last save.

*Acceptance:* Given a board, when the user presses `Shift+E`, moves a viewport and changes its vis,
then `⌘Z` twice restores the original, and History lists both edits.

#### SRF-021 — Build boards by collecting
**MUST** · M-UI5 · Engineer, SRE

A viewport MUST be addable to a board from the command palette, from any Inspector ("Add to board…"),
and by dragging a viewport from a Lens or workbench onto a board tab.

*Acceptance:* Given a Lens viewport, when the user drags it onto a board tab, then the board gains an
identical viewport with its query and Context bindings.

#### SRF-022 — Entity-relative viewports
**MUST** · M-UI5 · Engineer, Platform

A viewport MUST be able to bind to `{{entity}}` (or another entity variable) instead of hard-coded
labels, so that one board works for every entity of a type.

*Acceptance:* Given a board bound to `{{service}}`, when the user switches the service from checkout
to search, then every bound viewport shows search.

#### SRF-023 — Board versions and diff
**MUST** · M-UI5 · Engineer, Admin

Every save MUST create a version. A board MUST have a page of its history, newest first: who, when, the note if there is one, and in words **what changed**,
which panel and what of it, and never only a place in a file. What happened to the board without a save, a move, a deletion, a return, MUST stand between
the versions. One person's saves in a row MUST be one row that opens, but for those with a note, an import, a restore and the live version. Each version MUST open as the board it was,
with data of today and without editing. Two versions MUST be comparable by their changed panels in pairs, drawn side by side with what differs marked and
what only moved counted, and as JSON, side by side with the changed lines marked. Any version MUST be restorable, as a new version. Before a restore the page MUST say what will change, and which alert rules lose their
panel or will differ from it, without naming those that the person may not see; after it, it MUST offer Undo. A version that can't be read MUST keep its row and say why.

*Acceptance:* Given three saves, when the user diffs v1 and v3, then each changed panel is shown as it was in both, with what differs marked,
and the JSON diff highlights the changes; restoring v1 creates v4 equal to v1.

#### SRF-024 — Board schema, Git sync and Terraform
**MUST** · M-UI6 · Engineer, Admin

The Board JSON/YAML MUST be a documented schema. Optional Git sync (board-as-code, YAML) and a
Terraform provider MUST be available ([11](11-enterprise.md)).

*Acceptance:* Given Git sync enabled, when a board is saved in the UI, then a YAML commit appears in
the repo; and a YAML change merged in the repo appears as a new board version.

#### SRF-025 — Legacy dashboard import
**MUST** · M-UI5 · Admin, Engineer

Uploading existing dashboard JSON (common open dashboard formats) MUST create a Board using the parity map of
[05](05-visualisation-catalogue.md) §11, and MUST produce an import report listing every panel that
could not be mapped 1:1.

*Acceptance:* Given an existing dashboard of 40 panels with one unknown plugin, when imported, then 39
panels map to equivalents, the unknown one becomes a Table, and the report lists it.

*As built (#888, [ADR-0091](../adr/0091-one-dashboard-converter-in-the-client.md)):* a panel is exact, approximated or missing, and one
whose number, state or selection may differ is never exact. The report stays with the board. A second import of the same source is
recognised; a replace never touches a board that somebody has edited since. The screen offers
importing wherever a board is made, shows the report before anything is written, and can take an import back until it is closed; the command
line has the same rules.

#### SRF-026 — Board library
**MUST** · M-UI5 · Engineer, SRE, NOC

The board library room MUST provide folders, tags, search, starred, recently viewed and owners, and
MUST rank boards opened in investigations higher ("used during incidents"). Deleting a folder MUST move its
boards and folders to its parent, never delete them. The room MUST show the areas Shared and Personal
([02](02-information-architecture.md) IA-029) one folder at a time, with the way to it, and one search over both by
any part of a name or a whole tag, whose results say where each board is. It MUST NOT say that nothing
is found while it can't know, nor make anything in Shared for a folder that it doesn't know. It MUST be possible to find and open a
board by typing, an arrow key and Enter alone, and to make a copy of a board in any folder.

*Acceptance:* Given two boards matching a search, when one was opened in three investigations, then
it ranks first and shows the "used during incidents" signal.

---

#### SRF-092 — Deleted boards
**MUST** · M-UI5 · Engineer, Admin

The boards room MUST have a list of deleted boards for whoever may edit boards, and for nobody else, the last deleted first, with a search, where each was, who deleted it and when, if that is known. Each MUST open as the board it
was. They MUST be able to bring one back, with its versions, its stars and its links to alert rules, to the folder it was in. If that folder is gone, the list MUST say so before, and the
board comes back into the folder around it, or into one that the person chooses. If its link opens another board by now, the list MUST say so before, and the board gets another one. A board that somebody deleted in
their Personal area MUST be in nobody else's list, and if it would show to everybody once it is back, the list MUST say so and the page MUST ask before ([02](02-information-architecture.md) IA-029).

*Acceptance:* Given a board of three versions with a star and a linked alert rule, when it is deleted and a second person brings it back, then it is in its folder at its old link with all three, the star and the link in sync;
and when its folder was deleted meanwhile, the page says in which folder it is now.

### 4.4 Metrics workbench

For when you *do* want to write PromQL or browse metric names. Mockup:
[06-metrics-workbench](../mockups/06-metrics-workbench.svg).

**Regions**

| Region | Contents |
|---|---|
| Query editors | Query A, B, … each with language label, run (`⌘⏎`), status line (series count, duration, rollup used), and "⨁" to add a query |
| Metric browser (left) | Search; metric list with type and cardinality; labels for the selection with value counts |
| Result | Vis switcher (line · area · heat · 3D · table) over the result viewport |
| Legend / series table | Sortable by max, last and anomaly ratio |

#### SRF-027 — PromQL editor
**MUST** · M-UI1 · Engineer, SRE

The editor MUST provide syntax highlighting, autocomplete of metric names, labels and values from
PulsusDB metadata APIs, hover docs for functions, and inline errors from PulsusDB's parser when the
query is run, through the BFF ([ADR-0015](../adr/0015-go-bff.md), [T09](../technical/T09-query-editors.md)).
An error MUST be underlined at the position PulsusDB returns, and across the whole query when
PulsusDB returns no position. Positioned diagnostics before the query is run are SRF-078.

*Acceptance:* Given the query `rate(http_server_duration_bucket{service="checkout"[5m])`, when it is
run, then PulsusDB's parse error is shown inline: underlined at the position PulsusDB returns, or
across the whole query if it returns none, and the previous result is kept.

> **Note:** Revised 2026-11-19 (#56) through change control to match ADR-0014 and ADR-0015: the
> previous M-UI1 criterion (the missing `}` underlined at its byte offset *before* run) moved to
> SRF-078, which follows the browser parser. Accepted by the product owner on 2026-11-19
> ([12](12-roadmap.md) D11).

#### SRF-078 — Positioned query diagnostics before run
**MUST** · M-UI2 · Engineer, SRE

The PromQL editor MUST underline parse errors at their byte offset while the query is typed, before
it is run, using PulsusDB's parser crates compiled to WASM in the browser
([ADR-0014](../adr/0014-typescript-react-web-client.md) §2, [T09](../technical/T09-query-editors.md)).

*Acceptance:* Given the query `rate(http_server_duration_bucket{service="checkout"[5m])`, when it is
typed, then the missing `}` is underlined at its byte offset before the query is run.

> **Note:** Split from SRF-027 on 2026-11-19 (#56); M-UI2, the milestone that ships the browser
> parser, accepted by the product owner on 2026-11-19 ([12](12-roadmap.md) D11).

#### SRF-028 — Query explain
**MUST** · M-UI1 · Engineer, SRE

Each query MUST offer an explain view showing the rollup chosen, rows read and time taken, from
PulsusDB `X-Pulsus-Explain`.

*Acceptance:* Given a 7-day query, when the user opens explain, then the rollup resolution, rows read
and server time are shown and match the response headers.

#### SRF-029 — Building a query without its language
**MUST** · M-UI1 · Engineer, Platform

Every task of a metrics query MUST be possible with controls that are always there beside the text,
without typing a sign of the language. Controls are read from the text and change it; there is no
second copy and no mode. What they can't show MUST stay as written, run, and be marked as written by
hand.

*Acceptance:* Given any query that parses, opening it changes nothing, and a press changes only its
piece; and given `max_over_time((a / b)[1h:1m])`, filters of `a` can be changed and the rest stays to
the letter.

#### SRF-030 — Metrics auto-vis and multiple queries
**MUST** · M-UI1 · Engineer, SRE

The result MUST use the auto-vis rules of [05](05-visualisation-catalogue.md) §12 (histograms →
heatmap, counters → rate line, gauges → line, single value → stat). Multiple queries (A, B, …) and
expressions over them MUST be supported, shown overlaid or as small multiples. On the PromQL page (up to six queries, overlaid) it
MUST be plain which query the lists and functions are about; each has a letter that stays, and can be hidden, copied and taken out; one that fails MUST leave the others; numbers in another unit MUST stand on an axis of their own. The same
queries at an earlier time, dashed, and a line at a limit can be drawn beside them. The address keeps all of it. Of a query with more series than can be told apart the page MUST show the highest over the range, say of how many they
are, and offer to put all of them together; it MUST NOT do that by itself. An alert made of it is on all of them, and says so; a panel shows the same lines, or says why it can't.

*Acceptance:* Given a histogram metric, when run, then a heatmap is shown; and given queries A and B
and expression `A / B`, the three can be shown overlaid or as small multiples.

#### SRF-079 — Stable top-k over the visible range
**MUST** · M-UI1 · Engineer, SRE

On a range chart (a board panel, a Query page and the panel editor's preview), a PromQL `topk(k, X)` or
`bottomk(k, X)` at the top of the query (optionally under `sort`, `sort_desc` or arithmetic with a
number) MUST select one set of k series over the visible range and draw each in full, instead of
PromQL's per-step fragments. The set MUST be ranked by a per-query statistic: mean over the range
(the default), max, p95 or the last value; "per step (raw PromQL)" MUST keep today's behaviour
exactly. The panel MUST say which set it shows ("Top 10 by mean over the range") or why the query
ran per step. On refresh the set is chosen again for the new window; a series that stays keeps its
colour. The saved query text is never rewritten. A panel that reduces each series to one value (a
bar chart, pie, bullet, gauge, bar gauge, and a stat or table on a range query) MUST also select one
set of k, ranked by its own reducer: last value for `last`, mean for `mean`, max for `max`, and last
value for any other reducer; an explicit per-query statistic still wins. Nested top-k, instant
queries and alert evaluation are unchanged. The board spec gains the per-query option at the next
free version. On the PromQL page the set and the choice are one menu in the header of the chart, in plain
words ("Top 10 by average"); where the choice would change nothing there are only the words, with the reason.

*Acceptance:* Given a 6 h range, when a line panel runs `topk(10, X)`, then at most 10 series are
drawn, each continuous, and they are the top 10 of X by mean over the window; and the note reads
"Top 10 by mean over the range"; and choosing "Per step (raw PromQL)" sends the text as written and
reproduces today's chart; and the option round-trips through the saved board spec (v28). Given a
range where the per-step top 3 changes, when a bar chart runs `topk(3, X)`, then exactly 3 bars are
drawn, the top 3 of X by last value, with the note "Top 3 by last value".

> Owner-approved 2026-12-01 (#543). Owner scope follow-up 2026-12-01 (#549): the reducing kinds rank
> by their reducer.

#### SRF-080 — Titles show the picked values
**MUST** · M-UI5 · Engineer, SRE, NOC

`$name` and `${name}` in the title of a panel or section MUST show what the board's variable has picked: the value, the
first three of several and the count of the rest, or "All". Every place on the board that names the panel MUST say the
same: header, tooltip, Inspector, full screen, 3D view, alert windows, accessible names, announcements, copied values and file
names.

- While the variable loads it is "…". Without a value, or for a name the board doesn't know, the text stays as written.
- **The stored title doesn't change**, and it is what the editor's field, the board list and pages outside the board show: no pick is
  known there.
- A rule made on a panel (ALR-089, ALR-090) takes the title as shown. A later pick changes no
  stored rule or link.
- A value is plain text on one line, cut when it is long. The Inspector keeps the title of the moment it shows.
- A pick renders the titles that use the variable and, but for the panels whose queries use it (SRF-017), asks for nothing.

*Acceptance:* Given a panel titled "Errors of $svc" with checkout picked, then its header, menu and full screen read "Errors of
checkout" and an alert made on it is called that; when payments and web are picked, then they read "Errors of payments, web",
the alert keeps its title, and no panel without `$svc` in a query sends a request.

#### SRF-031 — Metric browser and series table
**MUST** · M-UI1 · Engineer, SRE

The metric browser MUST show each metric's type and series cardinality and the labels for the current
selection with value counts. The legend MUST be a series table sortable by max, last and anomaly
ratio.

*Acceptance:* Given `http_` typed in the browser, then matching metrics list with type and
cardinality; and sorting the series table by anomaly puts the most deviant series first.

The numbers of a metric's labels and values are of the series under the query's other filters.

#### SRF-082 — Metrics, labels, values and functions beside each other
**MUST** · M-UI1 · Engineer, SRE, Support

The lists of metrics, labels and values MUST be there together, with the functions a press away; all four MUST be usable in any order and narrow each other. A list that is narrowed MUST say so, and of how many where that is known. No label MUST be named in the code or chosen for the
person; what comes first is read from the data. The type of a metric MUST show by icon, and in words at once on pointing at it. What a press did beside what
it was for, and why one can't be done, MUST be said. With little room the lists are a sheet (SRF-093). Whoever may write boards MUST be able to put what the
page shows on a board, one that is there or a new one, as a panel that draws the same.

*Acceptance:* The same four choices in any order give one query, over two sources without a label in common; and the first of them can be made by keys alone.

#### SRF-083 — Saved queries
**MUST** · M-UI1 · Engineer, SRE, Support

What the PromQL, the LogQL or the TraceQL page shows MUST be savable under a name, and be found, opened, renamed, changed and deleted there, all by visible
controls. A saved query is **Personal**, for its owner alone, or **Shared**, for everyone ([02](02-information-architecture.md) IA-029). Everyone who may read
queries MUST be able to save their own; sharing one, and changing or deleting a shared one, needs the right to write boards, whoever made it.
Opening one MUST show what was saved; the time range stays the page's. A change MUST NOT be written over one that somebody else made meanwhile.

*Acceptance:* Given a query saved as Personal by one user, when a second user, an administrator too, lists the saved queries or opens it, then it isn't
there; when its owner shares it, then the second user finds it and opens the same.

> **Note (2026-12-31):** stored as [T11](../technical/T11-postgres-schema.md) §4.3 says; which one a page is of, through Undo and links: [T09](../technical/T09-query-editors.md) T09-022.

#### SRF-032 — Cardinality explorer
**MUST** · M-UI1 · Platform, Engineer

The workbench MUST offer a cardinality explorer: a treemap of series count by label, to find what is
exploding.

*Acceptance:* Given a metric with 3.2k series of which 2.9k come from label `pod`, when the explorer
opens, then `pod` is the largest tile with its count.

> **Note (2026-12-29):** the server part is there (T07-034): series per metric, and values and series per label of a metric.

### 4.5 Logs workbench

Mockup: [07-logs-workbench](../mockups/07-logs-workbench.svg).

**Regions**

| Region | Contents |
|---|---|
| Query bar | One box for words, fields and queries, with a chip for each part; below it always the LogQL text, run, share, alert |
| Volume | Number of lines and of each level, histogram stacked by level, brushable |
| Patterns | A view of the same query beside the lines: auto patterns with sparkline and count |
| Detected fields (left) | The level first, then the useful fields: values with counts, Only and Not. A sheet from the bottom on a phone |
| Stream (right) | GPU-rendered virtualised lines; expanded lines show parsed fields and trace links |

#### SRF-033 — Log volume histogram
**MUST** · M-UI1 · SRE, Engineer, Support

The workbench MUST show a volume histogram stacked by level (PulsusDB `/volume` and
`count_over_time`) above the stream; brushing it MUST narrow the time window.

*Acceptance:* Given a 1 h query, when the user brushes 12:20–12:25 on the volume, then Context time
becomes that window and the stream and patterns update.

> **Note (M-UI1, #66):** the stream and the volume update; patterns join with SRF-034 in M-UI2.

#### SRF-034 — Patterns as the default for large results
**MUST** · M-UI2 · SRE, Engineer

The patterns panel (PulsusDB `/patterns`) MUST collapse logs into templates with sparklines and
counts; clicking a pattern MUST filter to it or exclude it; patterns absent from the baseline window
MUST carry a NEW badge. When a result exceeds 10 000 lines, patterns MUST be the default view.

*Acceptance:* Given a query returning 250k lines, when it runs, then patterns are shown first with the
stream on demand; and "exclude" on the top pattern removes it from the stream.

#### SRF-035 — Detected fields
**MUST** · M-UI2 · SRE, Engineer, Support

A facet sidebar MUST show detected fields with value distributions;
clicking a value MUST filter.

*Acceptance:* Given detected field `upstream` with 3 values, when the user clicks `payments`, then the
query gains that filter and the stream updates.

- **Only** and **Not** on each value, by pointer, keyboard and touch; the same on the fields of an opened line (SRF-037).
- The level comes first and is the field that the server names (T07-033), whatever its name.
- A count that is an estimate MUST say so, and from how many lines. Opening a field MUST count it in all lines, or say why not.
- Numbers with many values MUST offer a range, fields with a value per line the search box instead of a list.

> **Note (2026-12-29):** the server counts over a sample of its own, since PulsusDB's `/detected_fields` has no counts of values. The level is always
> counted in all lines, since a sample can miss a burst of errors.

#### SRF-081 — One box for words, fields and queries
**MUST** · M-UI2 · SRE, Engineer, Support

The search box of the logs workbench MUST take words, `"a text in quotes"`, `field:value`, `-field:value`,
`field:a,b` and `level:error`, and a whole LogQL query when the text begins with `{`. What it understood MUST show as chips
beside the LogQL text, and clicks, chips and text MUST be one query: a click changes the text, an edit of the text changes
the chips, and what the page can't read stays as written and shows as "written by hand".

- Texts, patterns and addresses in the line MUST each be added, changed, turned into its opposite and taken away without the language: contains, matches the pattern, has an IP address. One row is open for the next; each that runs folds into a chip, which opens it again, so that filters take no room from the lines.

- **In doubt it searches for the text.** An address, a time, or a word with a colon that names no field is searched for as it stands, and the
  page says so.
- A name that is no field but like one MUST get the nearest names and no filter: "There is no field statuscode. Did you mean status?"
- Every word MUST be in the query, or the page MUST say why it isn't.

- A number MUST belong to the query and time that show, be marked as from before, or not be there.
- Undo MUST step through clicks and edits alike, change the query alone and never leave the page; each MUST be a step for the browser's Back. The part of the text that a click changed MUST light up for a moment.
- The page MUST open with the newest lines of everything; nothing has to be chosen before one can search.
- A query that can't be answered MUST offer some that can: places to look in when it covers too many streams (a shorter time doesn't help then), a shorter time when it reads
  too much, the query without the filter that leaves no lines when nothing matches, or a longer time when none alone does.

*Acceptance:* Given lines in JSON with the field `status`, when the user enters `timeout status:500` over `{app="shop"}`, then the
query is `{app="shop"} |= "timeout" | json | status="500"` with a chip for the text and for each other part; when they turn the chip of `status` into its
opposite, then only `=` becomes `!=`; and `http://example.test` is searched for as text.

#### SRF-036 — Log stream
**MUST** · M-UI2 · SRE, Engineer, Support

The stream MUST be the Log stream vis of [05](05-visualisation-catalogue.md) §4, with a minimap
scrollbar showing error density.

*Acceptance:* Given 10⁶ loaded lines, when the user drags the minimap to its densest red band, then the
stream jumps to those lines and scrolling holds the frame targets.

#### SRF-037 — Line expand and links
**MUST** · M-UI2 · SRE, Engineer, Support

Expanding a line MUST show its parsed JSON/logfmt tree. `trace_id`/`span_id` values MUST link to the
trace; known entity labels MUST link to the entity's Lens.

*Acceptance:* Given a line with `trace_id=4bf9…`, when expanded, then "Open trace" opens that trace's
waterfall; and `pod=checkout-2xq` links to that pod's Lens.

#### SRF-038 — Live tail
**MUST** · M-UI2 · SRE, Engineer, Support

Live tail MUST stream over WebSocket with rate-limited smooth insertion, ingest-to-screen latency
< 2 s, and, when paused or scrolled away, a pill counting new lines (e.g. "paused, 3 214 new").

*Acceptance:* Given live tail at 5 000 lines/s, when a line is ingested, then it is on screen within
2 s; and when paused, the pill counts new lines and clicking it resumes at the newest.

#### SRF-039 — Log to metric
**MUST** · M-UI2 · Engineer, SRE

Selecting a pattern or filter and choosing "Chart this" MUST create a metric viewport with the query
`sum by (…) (count_over_time(…))`.

*Acceptance:* Given the pattern "timeout calling payments after <*>ms", when "Chart this" is chosen,
then a line of its count over time appears, grouped by the chosen label.

### 4.6 Traces workbench

Mockup: [08-traces-workbench](../mockups/08-traces-workbench.svg), replaced by the four pages below (owner, 2026-12-30).

> **Note (2026-12-31):** nothing of it can be used yet. The page of one trace opens from its address and waits for the route of the server; the other three say that they are not built. No item of the menu leads to them.

**Pages**

| Page | Contents |
|---|---|
| Find | The conditions as chips and the TraceQL text, one query; a list by any attribute, those that need a look first; requests by time and duration, counted; what is different about the selected ones; their traces |
| One trace | A sentence that says who held the request; a lane for each value of the attribute that splits it; who held it at a moment; the details of a step with the steps that called it |
| Two traces | Both paths on one scale, bands between the same steps, the steps by how much they changed |
| Map | Who calls whom, and what fails or is slow |

#### SRF-040 — Requests by duration come first
**MUST** · M-UI2 · SRE, Engineer

The find page MUST open on the first steps of requests by time and duration, **counted** and not sampled, for whatever the query finds. Selecting a part of the picture MUST list
the traces in it. Where a list or a picture is made from a part of the data, it MUST say from how much.

*Acceptance:* Given 1.4M steps, when the user selects those above 1 s, then the picture's counts add up to all that match, the list holds traces with steps in the selected
part alone, and says that it is the 50 most recent.

#### SRF-041 — Selection vs baseline compare
**MUST** · M-UI2 · SRE, Engineer

The selected requests MUST be compared with the others of the same query and time. The answer MUST be the **share of requests** that have a value on any of their steps, on both sides, the
largest difference first. Pointing at a value MUST show in the picture where it stands, without another read.

*Acceptance:* Given a selection of slow requests that all have `region=us-east-1` and `version=2.31` on one inner step, when they are compared, then those two values come first, each with
its share of the selected and of the other requests.

#### SRF-042 — Who held the request
**MUST** · M-UI2 · SRE, Engineer

One trace MUST show at sight who held the request at each moment: the path of waiting, in a lane for each value of the attribute that splits the trace, or, where nothing splits it, in a row for each step in the order of the calls, before all else that ran. A sentence
above it, made by fixed rules from the numbers, MUST name who held it longest, or say that nobody stands out. The details of a step, its events and links, and the logs of the same moment MUST be
one press away; its profile too, once the source has profiles (SRF-048).

*Acceptance:* Given a request of 2.84 s in which three attempts wait 589 ms each for a connection, when it opens, then the sentence names the waiting step and its share, its lane carries the path at those
moments, and the errors that never reached the caller are named as swallowed.

#### SRF-043 — 3D trace view
**Withdrawn** · 2026-12-31. The owner chose lanes in 2D for one trace (SRF-042); 3D stays for the find page and the map.

#### SRF-044 — TraceQL metrics and service graph slice
**MUST** · M-UI2 · SRE, Engineer

Numbers over time from TraceQL (`rate()`, `quantile_over_time`, `histogram_over_time`) MUST be chartable directly, and a map MUST show who calls whom among the requests of a query, told apart by any attribute (SRF-087).

*Acceptance:* Given `{ resource.service.name = "checkout" } | quantile_over_time(duration, .99)`, when
run, then a p99 line is shown; and the map of the same query is one press away.

> **Note:** the map is counted from a sample of traces ([ADR-0101](../adr/0101-the-map-of-calls-is-counted-from-a-sample.md)), not read from the source's service graph, which has one fixed attribute and no filter.

#### SRF-045 — Trace diff
**MUST** · M-UI2 · Engineer, SRE

Two traces MUST be shown with both paths on one time scale and bands between the same steps, so that added time is seen as a band that opens. The steps MUST be listed by how much they changed. Without a second trace the page MUST
offer a usual one of the same kind.

*Acceptance:* Given two traces of the same route, of which one made three attempts, when they are compared, then the step says "three attempts instead of one", its band opens by the added time, and steps without a partner are marked as new or gone.

#### SRF-084 — Traces without their language
**MUST** · M-UI2 · Engineer, SRE, Support

Every task of the find page MUST be done by visible controls without typing a character of TraceQL: conditions on any attribute, on the duration, on failures and on a second step of the same request;
the list and the picture by any attribute; taking any of it out again. The text MUST always show the same query and be editable; what the controls can't say MUST stay as it was written, and be named so.

*Acceptance:* Given data with attributes of any names, when a user who knows no TraceQL finds the failed requests over 2 s of one region, then nothing but values was typed, and the text says the same.

#### SRF-085 — No name is built in
**MUST** · M-UI2 · Engineer, Platform

The pages of traces MUST NOT know any attribute, service or label by its name. What tells steps apart MUST be chosen from the data by one rule, MUST be named where it is used, and MUST be changeable there; a choice MUST be remembered. Fixed is only what
every step has by definition: name, kind, status, start, duration and parent.

*Acceptance:* Given traces whose steps are told apart by `hall` and have no service, when one opens, then its lanes are halls and nothing speaks of services; given steps with nothing but names, then each has a row under the step that called it.

#### SRF-086 — A large trace is honest
**MUST** · M-UI2 · Engineer, SRE

A trace of 100,000 steps MUST open and be moved within the frame targets. What isn't sent, joined or not drawn MUST be counted where it is missing. A trace too large to be read whole MUST show what was read as "at least", without naming who held it. One reader MUST NOT
hold up the others, nor one tenant the others: a tenant has one large trace read at a time, its programs included.

*Acceptance:* Given 143,210 steps, then the page says "100,000 of 143,210 steps shown" and its path is of all of them; given a trace past 256 MB, then it says "At least …" and names nobody; given a tenant that asks for many large traces at once, then another tenant's opens all the same.

#### SRF-087 — A map of calls
**MUST** · M-UI2 · SRE, Engineer, Platform

A map MUST show who calls whom among the requests of a query, from the entry on, with how often, how many fail and how long they take against a usual time. What fails or is slow MUST stand out, with a sentence on who waits for it. It MUST say from how many traces it was counted, and have at most 60 boxes.

*Acceptance:* Given a map where one of 26 fails 31 % of its calls, then it is the one that stands out and the sentence names it and who waits for it; pressing it keeps all it calls and all who wait for it.

#### SRF-088 — Traces on boards
**MUST** · M-UI2 · Engineer, SRE, Platform

Boards MUST have panels for one trace or the slowest at the moment, for the slow traces with who held each, for who held the requests over time, and for what is different about a part of them; and what the find page shows MUST be savable on a board.

*Acceptance:* Given the find page with a query, when "Add to board" is chosen, then the panel shows the same, follows the board's variables, and pressing a trace opens it.

#### SRF-091 — Lists of any size
**MUST** · M-UI1 · Engineer, SRE, Platform

The lists of metrics, labels and values MUST be alike on all query pages and hold at any size of the source: the first hundred at once, more while scrolling, and a search of everything by typing. A list that isn't whole
MUST say so in words, and MUST still offer a way on: examples, what shared boards use, a filter first, or the typed text as it stands.

*Acceptance:* Given a source with a million metrics and a label of ten million values, when the metrics page is opened, then a label with three values shows them, a value of a label of a million is found by typing it, and for the largest
label the page says that it can't be searched and the typed text can still be used.

#### SRF-093 — The query pages work alike
**MUST** · M-UI1 · Engineer, SRE, Platform

Metrics, logs and traces MUST have one way of working, on one skeleton, built of the parts of a board.

1. **A switch** in the header in place of the title leads from each page to the others and takes the time along.
2. **From top to bottom:** what is asked, in controls, with the actions; the same as text; then at the left the lists to choose from, one below the other, and at the right the chart over the results. Widths, gaps and order are the same on each page, and each kind of list has
   its colour. The lists are as wide as somebody drags them, or as their names are long at the press of a button, and that width is the same on each page and after a reload.
3. **The actions** stand in one order: *Undo*, *Clear*, *Saved*, *Save*, *Create alert*, *Share*, *Run*. What a page can't do isn't there; what can't be done now is pale and keeps its place. *Run* is pale while the query that is written is the one that shows.
4. **Each list** says in its head how many it has, and of how many where the query has narrowed it and that is known. A glass in the head opens its search. On metrics lists fold by their arrow, and all by `\`. Filters that come from a board stay in sight.
5. **Keys:** `/` the search, the arrows in the lists. A single letter or sign never acts in a text field.
6. **With little room** the lists come from the bottom at the press of a button, and all actions stay in sight.

*Acceptance:* Given each of the three pages, when somebody looks for a service, leaves another one out, groups by a label, takes the highest few and takes the last step back, then the same presses in the same places do it on each.

### 4.7 Profiles workbench

#### SRF-046 — Flame graph, diff and top table
**MUST** · M-UI2 · Engineer, SRE

The workbench MUST show the Flame graph / icicle of [05](05-visualisation-catalogue.md) §4 with a
synchronised top table (self/total, sortable, searchable), a profile-type switcher (cpu, alloc,
inuse, mutex, block…) populated from `/api/profiles/v1/types`, and a diff flame (PulsusDB
`render-diff`) of two windows or versions, red for grew and blue for shrank. Diff colours MUST also
be distinguishable without colour ([05](05-visualisation-catalogue.md) VIZ-067).

*Acceptance:* Given versions 2.30 and 2.31, when diff is chosen, then frames that grew are red and
labelled with "+", shrunk frames blue with "−"; and the type switcher lists the types PulsusDB
reports.

#### SRF-047 — Flame over time
**SHOULD** · M-UI3 · Engineer

The workbench SHOULD offer a flame landscape (x = time, y = stack depth, height = self-time) showing
when a function became hot, with per-function timeline strips as the 2D fallback.

*Acceptance:* Given a function whose self-time rose at 12:20, when the landscape is shown, then its
ridge rises at 12:20; and `T` shows the 2D strips with the same rise.

#### SRF-048 — Span to profile
**MUST** · M-UI2 · Engineer, SRE

From a slow span, the user MUST be able to open the profile samples for that span's window and
instance.

*Acceptance:* Given a 2.8 s span on pod checkout-2xq, when "profile" is chosen, then the flame graph
is restricted to that pod and window.

### 4.8 Correlate — split & stack

#### SRF-049 — Split
**MUST** · M-UI2 · SRE, Engineer

`\` MUST split any viewport into two side by side that share the time cursor and Context.

*Acceptance:* Given a metric viewport, when the user presses `\` and picks logs, then both panes show
the same window and hovering one shows the crosshair in the other.

#### SRF-050 — Stack mode: one column of truth
**MUST** · M-UI2 · SRE, IC, Engineer

Stack mode MUST align metrics, log volume, span scatter, profile timeline and change events vertically
on one shared time axis with a synced cursor. Brushing any lane MUST narrow all lanes.

*Acceptance:* Given the storyboard incident, when stack mode is opened, then five lanes share one X
axis and the deploy ◆ and alert ⚠ markers; brushing 12:20–12:25 on the span lane narrows all lanes.

#### SRF-051 — First Light onset swimlanes
**MUST** · M-UI3 · SRE, IC, Business

When the scene contains a causal path (incident, RCA result or lasso of entities), Correlate MUST offer
First Light: one lane per entity on the path showing its headline signal, sorted by detected onset
(change-point detection per lane), with the gap between onsets labelled (e.g. "+85 s") and change
events (⚙, ◆) marked. Lanes MUST be linked to the Atlas so that scrubbing lights nodes in onset order.

*Acceptance:* Given the storyboard, when First Light opens, then lanes are ordered psp-api, payments,
checkout, gateway, Journey Checkout, with gaps labelled and the ⚙ 12:19 config change marked; and
scrubbing lights those Atlas nodes in the same order.

---

### 4.9 Investigation — the incident workspace

**Purpose:** a shared, durable place where an incident is worked and later written up. Mockup:
[13-investigation](../mockups/13-investigation.svg).

**Regions**

| Region | Contents |
|---|---|
| Header | Investigation id and linked incident (e.g. INV-2041 / INC-2041), title, severity, state, IC, presence count, ● REC indicator |
| Timeline (left) | Time-ordered deploys ◆, alerts ⚠, AI findings ✦ with confidence, pins and notes by participant; "+ note" and "✦ ask AI" |
| Evidence canvas (right top) | Pinned live viewports with frozen Context |
| Hypotheses (right bottom) | Hypotheses with state (✔ supported, ✖ ruled out) and evidence count |
| Footer | Status, root cause, actions (Silence, runbook, Export) |

#### SRF-052 — Open from an alert in one click
**MUST** · M-UI4 · SRE, IC

An Investigation MUST be openable from an alert in one action, pre-populated with the alert's entity,
window and an AI first-pass ([06](06-ai-copilot.md)).

*Acceptance:* Given a firing alert in the Alert Lens, when the user chooses "Investigate", then an
Investigation opens with the entity in Context, the alert window as time, and an AI finding on the
timeline within the RCA Stage 1 budget of [09](09-performance-contract.md) (< 10 s).

#### SRF-053 — Live evidence
**MUST** · M-UI4 · SRE, IC, Engineer

Evidence MUST be pinned viewports (`P`) with frozen Context that remain live and interactive (zoom,
pivot). A pin MAY carry a frozen data snapshot so it outlives telemetry retention.

*Acceptance:* Given a pinned p99 viewport, when a participant zooms it, then it zooms with the frozen
Context intact; and given a snapshotted pin older than the telemetry TTL, it still renders.

#### SRF-054 — Presence and follow
**MUST** · M-UI4 · IC, SRE

An Investigation MUST show participant avatars and live cursors on the timeline, and MUST offer
"follow @user's camera".

*Acceptance:* Given two participants, when one follows the other, then the follower's camera tracks
the leader's within 1 s of each move.

#### SRF-055 — Hypotheses board
**MUST** · M-UI4 · IC, SRE, Engineer

AI and humans MUST be able to add hypotheses, each with supporting and refuting evidence links and a
state (open, supported, ruled out).

*Acceptance:* Given hypothesis "DB saturation", when a participant links the pg CPU 22 % viewport as
refuting and marks it ruled out, then it shows ✖ with that evidence.

#### SRF-056 — Flight recorder
**MUST** · M-UI4 · IC, SRE

Every participant's Context, camera, selections, live hypotheses, AI runs and notes MUST be recorded,
with a visible ● REC indicator. A reviewer MUST be able to scrub the investigation and see what each
responder was looking at, and the moment the eventual root cause first appeared on someone's screen
("time to first correct look"). Retention MUST follow org policy.

*Acceptance:* Given a closed investigation, when a reviewer scrubs to 12:35, then each participant's
view at 12:35 can be replayed, and the summary shows time to first correct look.

#### SRF-057 — Post-mortem export
**MUST** · M-UI4 · IC, SRE

Export MUST produce a post-mortem draft (Markdown or Docs) with the timeline, evidence images, root
cause and actions, linking to flight-recorder moments.

*Acceptance:* Given a resolved investigation, when exported to Markdown, then the file contains the
timeline, one image per evidence pin, the root cause field and the action list, with links that open
the recorder at those moments.

#### SRF-058 — Investigation integrations
**SHOULD** · M-UI4 · IC, SRE

Investigations SHOULD mirror to a Slack or Teams channel, link to a PagerDuty or JSM Operations incident,
and create Jira action items.

*Acceptance:* Given Slack configured, when a note is added, then it appears in the mirrored channel;
and an action item creates a Jira issue linked back.

### 4.10 Alerts

Alerting surfaces are normative in [07](07-alerting.md). Mockups:
[09-alert-lens](../mockups/09-alert-lens.svg),
[10-alerts-list-timeline](../mockups/10-alerts-list-timeline.svg),
[11-rule-editor-backtest](../mockups/11-rule-editor-backtest.svg),
[12-routing-simulator](../mockups/12-routing-simulator.svg).

#### SRF-059 — Alert surfaces exist
**MUST** · M-UI4 · SRE, NOC, Admin

The Alerts room MUST provide: active alerts projected onto the estate views of
[15](15-estate-navigation.md) (map, topology, infra/cluster, segments, list, timeline); the alert list
(firing, pending, silenced, grouped by entity); alert detail (state timeline plus the rule's query
rendered with its threshold); the rule editor (author on a chart with backtest); routing and contact
points; silences, also planned and repeating; and history. Alert history is Dash-derived state stored in
PostgreSQL ([ADR-0012](../adr/0012-derived-state-in-postgres.md)).

*Acceptance:* Given M-UI4, when a user navigates the Alerts room, then each listed surface is
reachable, and `Alt+1`…`Alt+7` switch the estate projections as in [15](15-estate-navigation.md) §5.

### 4.11 Home

Not a dashboard of dashboards: a personal briefing.

#### SRF-060 — Home briefing
**MUST** · M-UI4 · SRE, Engineer, Platform

Home MUST show:
- "Your entities" (owned or starred) as a compact health strip; clicking one opens its Lens;
- firing alerts for the user's teams;
- open investigations the user is in;
- recently viewed boards, waypoints and investigations;
- a prominent ⌘K search box ([15-command-palette](../mockups/15-command-palette.svg)).

*Acceptance:* Given a user who owns checkout and is in INV-2041, when they open Home, then checkout is
in the health strip, INV-2041 is listed, and the ⌘K box has focus.

#### SRF-061 — AI daily brief
**SHOULD** · M-UI4 · SRE, Engineer, Platform

Home SHOULD offer an optional AI daily brief (e.g. "Overnight: 2 alerts on checkout auto-resolved;
error budget for payments at 61 %; new log pattern on search since 02:14"), with each claim linked to
its evidence.

*Acceptance:* Given the brief enabled, when Home opens in the morning, then the brief lists overnight
events and each claim opens its evidence.

#### SRF-062 — Choose your home
**MUST** · M-UI5 · SRE, NOC, Platform, Business

A user MUST be able to set a Board or the Atlas as their home instead of the briefing.

*Acceptance:* Given a user who sets the Atlas as home, when they next log in, then the Atlas opens.

### 4.12 Admin & settings (rooms)

#### SRF-063 — Admin rooms
**MUST** · M-UI6 · Admin

Admin MUST be conventional DOM rooms covering: users and teams; roles and permissions; SSO
(OIDC/SAML/SCIM); tenants and data-source bindings to PulsusDB instances; entity schema editor;
label ⇄ attribute mappings; Lens template management; AI settings (provider, data-sharing policy,
redaction rules); audit log viewer; quotas; API tokens and service accounts; licence. Each room lands
in the milestone of the feature it administers; OIDC login and PulsusDB data-source bindings MUST be
present when authentication lands (M-UI6, D12). Enterprise requirements are in [11](11-enterprise.md).

*Acceptance:* Given M-UI6, when an Admin signs in via OIDC, then they can bind a PulsusDB instance;
and at each later milestone, every listed room whose feature has shipped is reachable from Admin.

### 4.13 NOC / Wall mode

Mockup: [24-noc-wall-3d](../mockups/24-noc-wall-3d.svg).

#### SRF-064 — Wall playlist
**MUST** · M-UI5 · NOC

Wall mode MUST be full-screen and chrome-less, auto-cycling a playlist of scenes (Atlas, Boards,
Lenses) with slow camera moves between waypoints. It MUST interrupt the playlist to focus on a new
anomaly ("attract mode").

*Acceptance:* Given a playlist of three scenes, when running, then scenes cycle with camera moves and
no chrome; and when a new anomaly is detected, the wall flies to it within 5 s.

#### SRF-065 — Kiosk tokens
**MUST** · M-UI6 · NOC, Admin

Unattended screens MUST authenticate with kiosk tokens scoped to read-only Wall mode.

*Acceptance:* Given a kiosk token, when used, then Wall mode opens and any attempt to edit, act or
leave Wall mode is refused.

#### SRF-066 — Wall readability
**MUST** · M-UI5 · NOC

Wall mode MUST be designed for 4K at viewing distance, using the Wall density of
[08](08-visual-language.md) (larger type scale, higher contrast).

*Acceptance:* Given the wall reference PC (c) at 3840 × 2160, when a scene renders, then text uses the
Wall type scale and contrast tokens of 08.

#### SRF-067 — Salience ladder
**MUST** · M-UI6 · NOC

New, un-owned problems MUST escalate visually over time: glow, then pulse, then camera auto-focus,
then a full-wall takeover banner with an optional audible cue. Acknowledgement MUST return salience to
calm.

*Acceptance:* Given an un-acknowledged new incident, when time passes, then it escalates through the
four steps at configured intervals; and after `Shift+A`, the wall returns to calm.

#### SRF-068 — Wall ↔ desk link
**MUST** · M-UI6 · NOC, SRE

The console operator's selection MUST appear on the wall (e.g. "NOC is looking at checkout"), and a
desk user MUST be able to throw a view onto the wall; both share one Context.

*Acceptance:* Given a desk user who throws the checkout Lens to the wall, then the wall shows it within
2 s with the desk's Context.

#### SRF-069 — Shift handover replay
**MUST** · M-UI6 · NOC

At shift handover the wall MUST be able to play a 60-second guided replay of the last 12 hours
(incidents, changes, recoveries) ("since you last looked").

*Acceptance:* Given 12 hours with two incidents, when replay is started, then it covers both incidents
and their recoveries in 60 s ± 5 s.

### 4.14 Journeys & customer lookup

The Business and Support entry point (see [01a](01a-audiences-and-perspectives.md) §3.5).

#### SRF-070 — Journey list
**MUST** · M-UI5 · Business, Support

The journey list MUST show for each journey: success %, volume vs baseline, impact (€ or users), SLA
attainment, and linked incident status.

*Acceptance:* Given the storyboard incident, when the list opens, then Checkout shows its reduced
success %, ~€38k/h impact, and a link to INC-2041.

#### SRF-071 — Journey map
**MUST** · M-UI5 · Business, Support, SRE

The journey map MUST be a GPU flow diagram (Sankey-like) of the journey's steps, each mapped to the
services that serve it, with drop-off between steps as edge width; a failing step MUST glow and carry
the ⊕ origin mark when RCA attributes the origin to it.

*Acceptance:* Given Checkout with a failing "pay" step, when the map opens, then the pay step glows,
the edge after it narrows by the drop-off, and ⊕ marks the origin service.

#### SRF-072 — Journey editor
**MUST** · M-UI5 · Engineer

The journey editor MUST let an engineer pick entry routes from a ranked list of top HTTP routes and
root spans, define steps and success criteria, attach a business metric, and preview against the last
7 days.

*Acceptance:* Given the editor, when an engineer defines three steps from ranked routes, then a
7-day preview shows volume and success per step before saving.

#### SRF-073 — Customer lookup
**MUST** · M-UI5 · Support, Business

Searching by customer or tenant id MUST show that customer's request volume, failures, affected
journeys and linked incidents in plain language. Lookup MUST only work on attributes an Admin has
marked as customer identifiers, and every lookup MUST be audited ([11](11-enterprise.md)).

*Acceptance:* Given `tenant.id` marked as a customer identifier, when Support searches a tenant, then
the plain-language summary appears and an audit entry records the lookup; and searching an unmarked
attribute is refused.

### 4.15 Release & rollout compare

The object is a **release** (version transition of an entity, detected from `service.version` or CI
events) or a **rollout in progress** (canary vs baseline by version label, running concurrently).

#### SRF-074 — Release detection
**MUST** · M-UI5 · Engineer, SRE

Dash MUST detect releases from `service.version` changes or CI events, and rollouts in progress from
concurrent version labels.

*Acceptance:* Given pods of checkout reporting 2.30 and 2.31 concurrently, then a rollout-in-progress
object appears; and when all report 2.31, a release object 2.30 → 2.31 exists.

#### SRF-075 — Release compare contents
**MUST** · M-UI5 · Engineer, SRE

Release compare MUST show a table of golden signals per version with deltas and significance
([01a](01a-audiences-and-perspectives.md) §3.4), a per-endpoint delta ranking, new exception types and
log patterns, a flame diff, and trace attribute compare restricted to `service.version`.

*Acceptance:* Given release 2.31, when compare opens, then each listed part is present and the
regressed endpoint ranks first.

#### SRF-076 — Release actions
**MUST** · M-UI5 · Engineer, SRE

Release compare MUST offer pause/rollback via a webhook to the CD system, with explicit confirmation,
plus annotate and open investigation. Pause/rollback MUST be audited.

*Acceptance:* Given a configured CD webhook, when the user chooses rollback, then a confirmation is
required, the webhook is called once, and an audit entry is written.

#### SRF-077 — Release verdict
**MUST** · M-UI5 · Engineer, SRE

Dash MUST post an automatic release verdict (✔ no regression / ⚠ regression in X) a configurable delay
after a deploy, defaulting to 15 minutes, and MUST post it to the team channel if one is configured.

*Acceptance:* Given a deploy at 12:00 and default settings, then at 12:15 the verdict appears on the
release and in the team channel.

## 5. Requirements summary

| ID | Title | Priority | Milestone |
|---|---|---|---|
| SRF-001 | Every surface uses the application layout | MUST | M-UI1 |
| SRF-002 | Atlas default encodings | MUST | M-UI3 |
| SRF-003 | Atlas hover, click and dive | MUST | M-UI3 |
| SRF-004 | Lasso to compare | MUST | M-UI3 |
| SRF-005 | Time scrub replays propagation | MUST | M-UI3 |
| SRF-006 | Topology stays readable at scale | MUST | M-UI3 |
| SRF-007 | Atlas scale and truncation | MUST | M-UI3 |
| SRF-008 | Lens per entity type with zero configuration | MUST | M-UI2 |
| SRF-009 | Lens first paint and refinement | MUST | M-UI2 |
| SRF-010 | Tiles adapt to signal availability | MUST | M-UI2 |
| SRF-011 | Anomaly-first ordering | MUST | M-UI2 |
| SRF-012 | Customise Lens as a team override | MUST | M-UI5 |
| SRF-013 | Multi-entity Lens | MUST | M-UI3 |
| SRF-014 | Board layout | MUST | M-UI5 |
| SRF-015 | Shared cursor and crosshair | MUST | M-UI5 |
| SRF-016 | Lazy collapsed sections | MUST | M-UI5 |
| SRF-017 | Variables | MUST | M-UI5 |
| SRF-018 | Board overview zoom | MUST | M-UI5 |
| SRF-019 | Board capacity | MUST | M-UI5 |
| SRF-020 | Edit mode | MUST | M-UI5 |
| SRF-021 | Build boards by collecting | MUST | M-UI5 |
| SRF-022 | Entity-relative viewports | MUST | M-UI5 |
| SRF-023 | Board versions and diff | MUST | M-UI5 |
| SRF-024 | Board schema, Git sync and Terraform | MUST | M-UI6 |
| SRF-025 | Legacy dashboard import | MUST | M-UI5 |
| SRF-026 | Board library | MUST | M-UI5 |
| SRF-027 | PromQL editor | MUST | M-UI1 |
| SRF-028 | Query explain | MUST | M-UI1 |
| SRF-029 | Building a query without its language | MUST | M-UI1 |
| SRF-030 | Metrics auto-vis and multiple queries | MUST | M-UI1 |
| SRF-031 | Metric browser and series table | MUST | M-UI1 |
| SRF-032 | Cardinality explorer | MUST | M-UI1 |
| SRF-033 | Log volume histogram | MUST | M-UI1 |
| SRF-034 | Patterns as the default for large results | MUST | M-UI2 |
| SRF-035 | Detected fields | MUST | M-UI2 |
| SRF-081 | One box for words, fields and queries | MUST | M-UI2 |
| SRF-082 | Metrics, labels, values and functions beside each other | MUST | M-UI1 |
| SRF-083 | Saved queries | MUST | M-UI1 |
| SRF-084 | Traces without their language | MUST | M-UI2 |
| SRF-085 | No name is built in | MUST | M-UI2 |
| SRF-086 | A large trace is honest | MUST | M-UI2 |
| SRF-087 | A map of calls | MUST | M-UI2 |
| SRF-088 | Traces on boards | MUST | M-UI2 |
| SRF-091 | Lists of any size | MUST | M-UI1 |
| SRF-092 | Deleted boards | MUST | M-UI5 |
| SRF-093 | The query pages work alike | MUST | M-UI1 |
| SRF-036 | Log stream | MUST | M-UI2 |
| SRF-037 | Line expand and links | MUST | M-UI2 |
| SRF-038 | Live tail | MUST | M-UI2 |
| SRF-039 | Log to metric | MUST | M-UI2 |
| SRF-040 | Requests by duration come first | MUST | M-UI2 |
| SRF-041 | Selection vs baseline compare | MUST | M-UI2 |
| SRF-042 | Who held the request | MUST | M-UI2 |
| SRF-043 | 3D trace view | Withdrawn | — |
| SRF-044 | TraceQL metrics and service graph slice | MUST | M-UI2 |
| SRF-045 | Trace diff | MUST | M-UI2 |
| SRF-046 | Flame graph, diff and top table | MUST | M-UI2 |
| SRF-047 | Flame over time | SHOULD | M-UI3 |
| SRF-048 | Span to profile | MUST | M-UI2 |
| SRF-049 | Split | MUST | M-UI2 |
| SRF-050 | Stack mode: one column of truth | MUST | M-UI2 |
| SRF-051 | First Light onset swimlanes | MUST | M-UI3 |
| SRF-052 | Open from an alert in one click | MUST | M-UI4 |
| SRF-053 | Live evidence | MUST | M-UI4 |
| SRF-054 | Presence and follow | MUST | M-UI4 |
| SRF-055 | Hypotheses board | MUST | M-UI4 |
| SRF-056 | Flight recorder | MUST | M-UI4 |
| SRF-057 | Post-mortem export | MUST | M-UI4 |
| SRF-058 | Investigation integrations | SHOULD | M-UI4 |
| SRF-059 | Alert surfaces exist | MUST | M-UI4 |
| SRF-060 | Home briefing | MUST | M-UI4 |
| SRF-061 | AI daily brief | SHOULD | M-UI4 |
| SRF-062 | Choose your home | MUST | M-UI5 |
| SRF-063 | Admin rooms | MUST | M-UI6 |
| SRF-064 | Wall playlist | MUST | M-UI5 |
| SRF-065 | Kiosk tokens | MUST | M-UI6 |
| SRF-066 | Wall readability | MUST | M-UI5 |
| SRF-067 | Salience ladder | MUST | M-UI6 |
| SRF-068 | Wall ↔ desk link | MUST | M-UI6 |
| SRF-069 | Shift handover replay | MUST | M-UI6 |
| SRF-070 | Journey list | MUST | M-UI5 |
| SRF-071 | Journey map | MUST | M-UI5 |
| SRF-072 | Journey editor | MUST | M-UI5 |
| SRF-073 | Customer lookup | MUST | M-UI5 |
| SRF-074 | Release detection | MUST | M-UI5 |
| SRF-075 | Release compare contents | MUST | M-UI5 |
| SRF-076 | Release actions | MUST | M-UI5 |
| SRF-077 | Release verdict | MUST | M-UI5 |
| SRF-078 | Positioned query diagnostics before run | MUST | M-UI2 |
| SRF-079 | Stable top-k over the visible range | MUST | M-UI1 |
| SRF-080 | Titles show the picked values | MUST | M-UI5 |

## 6. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-18 | Promoted from plans/ draft. ASCII wireframes replaced by region tables and SVG mockups |
| 1.0-rc2 | 2026-11-19 | Roadmap D5 ([12](12-roadmap.md) §2.1): SRF-033 moves M-UI2 → M-UI1 (delivered by #49); SRF-044 note names the native service-graph route |
| 1.1-rc | 2026-11-19 | Decisions D7–D9 (roadmap Q13): definitions (Surface, Time range picker, Time Ribbon) and a layout paragraph under Table 4-1; SRF-001 (application layout), SRF-014 (one canvas per viewport, one shared engine) and SRF-019 (200 viewports on one page) revised in place; Atlas region "Top bar" becomes "Page header"; SRF-027 errors come from the PulsusDB parser through the BFF until the browser parser lands; R15 |
| 1.2-rc | 2026-11-19 | Code review of #56: §4.3 Boards introduction describes per-viewport canvases and one shared engine (was "a single GPU scene"); SRF-027 revised to errors from PulsusDB on run, positioned where PulsusDB returns a position; the pre-run byte-offset criterion split out as new SRF-078 (M-UI2), accepted by the owner (12 D11) |
| 1.3-rc | 2026-11-20 | Decision D12 (authentication deferred): SRF-063 Admin rooms moves M-UI1 → M-UI6 (its OIDC login and data-source binding clause and acceptance follow authentication); SRF-065 Kiosk tokens moves M-UI5 → M-UI6 with ENT-015 and ENT-016; R10 updated |
| 1.4-rc | 2026-11-20 | #61 Part B: §4.3 note on the M-UI1 edit-mode regions (toolbar with Add panel, Save current time range, Discard, Save and Done; panel editor at the right); Undo and History stay M-UI5 (SRF-020) |
| 1.5-rc | 2026-11-21 | #61 Part C: §4.3 note on the M-UI1 filter bar (variable chips and `+ Filter`, URL only) and collapsible sections (no render, no query; Edit state saved, View toggles as URL overrides); the anomaly strip stays M-UI5 (SRF-016) |
| 1.6-rc | 2026-11-21 | #90: §4.3 the M-UI1 panel editor is a centred modal window with a live preview (owner decision 2026-11-21); the region table's viewport editor is a modal window |
| 1.7-rc | 2026-11-22 | #64 Part B: §4.3 note: the panel editor's Thresholds and Legend, the legend table, threshold lines and the stat chip (M-UI1) |
| 1.8-rc | 2026-11-23 | #66 Part C (owner decision Q-C2): SRF-033 note: in M-UI1 the brush updates the stream and the volume; patterns join with SRF-034 in M-UI2 |
| 1.9-rc | 2026-11-27 | #289: SRF-017 note (saved definitions, value lists, multi-select, All, defaults and the picker landed; the crossfade and Context seeding owed) |
| 1.10-rc | 2026-12-01 | #543 (owner decision 2026-12-01): new SRF-079, stable top-k over the visible range (M-UI1), [ADR-0070](../adr/0070-stable-top-k-in-the-bff.md) |
| 1.11-rc | 2026-12-01 | #549 (owner scope follow-up 2026-12-01): SRF-079 also ranks the reducing kinds (bar chart, pie, bullet, gauge, bar gauge, a range stat or table) by their reducer; acceptance for a bar chart |
| 1.12-rc | 2026-12-17 | #754 (owner, 2026-12-17): SRF-058 links a PagerDuty or JSM Operations incident; Opsgenie is end of sale |
| 1.13-rc | 2026-12-25 | #847: SRF-018 and R7 name the wheel zoom's modifier over a viewport as [03](03-interaction-model.md) §4.1 does (#324) |
| 1.14-rc | 2026-12-26 | #877: SRF-026 deleting a folder moves what it holds up |
| 1.15-rc | 2026-12-27 | #888 part B: SRF-025 as built: the screen, offered wherever a board is made |
| 1.16-rc | 2026-12-28 | #888 part A3c: new SRF-080, titles of panels and sections show the picked values |
| 1.17-rc | 2026-12-28 | #888 part A3f: SRF-017 note, the two meanings of All |

## Resolved during formalisation

| # | Issue in draft | Resolution |
|---|---|---|
| R1 | Atlas had three layouts (Topology, Hierarchy, Geography) here but six views in 15 | 15 is normative; mapped Topology → Topology, Hierarchy → City, Geography → Map |
| R2 | Atlas layer list here (Health, Traffic, Errors, Deploys, Saturation, Cost) differed from 15 §7 | 15 §7 is normative. Errors fold into Health, Deploys into Change, Saturation into Capacity |
| R3 | "Topology is the default layout" conflicted with 15 (Map for multi-region Landscape; per-Perspective defaults) and with roadmap Q4 | 15 §2 and §10 govern the default view |
| R4 | Node colour was a green → amber → red ramp; elsewhere health is the five-state scale and unknown is never green | Five-state scale from 08; no-data grey-hatched (Table 4-2) |
| R5 | Split was `⌘\` here but `\` in 03 and 15 | `\` |
| R6 | Board edit mode `E` collides with `Q`/`E` rotate in 03, and boards can hold 3D viewports | Edit mode is `Shift+E` (or the Edit button) |
| R7 | Board overview `Ctrl+wheel` collides with 03's wheel zoom (`⌘`+wheel = zoom time; `Ctrl`+wheel = the browser's page zoom) | Board zoom applies only over the board background; over a viewport the 03 meaning stands |
| R8 | Log stream said "SDF glyph atlas"; 05 says MSDF | MSDF |
| R9 | Wall mode mixed a basic playlist with the attention-managed wall, but the roadmap only puts the latter in M-UI6 | Playlist, kiosk and readability at M-UI5 (with Boards); salience ladder, wall ↔ desk and handover replay at M-UI6 |
| R10 | Home and Admin had no milestone | Home M-UI4 (needs alerts and investigations); Admin per feature, with OIDC and data-source binding at M-UI6 (D12) |
| R11 | Release verdict was "~15 min" | Configurable delay, default 15 min |
| R12 | Customer lookup and release rollback had no audit requirement in the acceptance | Both are audited actions ([11](11-enterprise.md)) |
| R13 | Diff flame used red/blue only | Added a non-colour cue (+/−) per 05 VIZ-067 |
| R14 | Alert history storage was unstated | Dash-derived; PostgreSQL per D2 / ADR-0012 |
| R15 | 1.1-rc: the top bar, the Time Ribbon on every space and "one GPU scene per board" assumed the previous shell (roadmap Q13) | SRF-001 uses the application layout of D9; SRF-014 and SRF-019 use one canvas per viewport drawn by one shared engine and GPU device (D7) |
| 1.18-rc | 2026-12-29 | SRF-032, SRF-035: notes on the server part; SRF-035 no longer names the source of the fields |
| 1.19-rc | 2026-12-29 | New SRF-081: the search box of the logs workbench, and that chips and text are one query |
| 1.20-rc | 2026-12-29 | #888 part D5: SRF-017 text variables |
| 1.21-rc | 2026-12-29 | The logs workbench as built: §4.5 regions; SRF-035 Only and Not, honest counts, ranges; SRF-081 undo, the lit change, what is offered when a query can't be answered |
| 1.22-rc | 2026-12-30 | SRF-029 rewritten: no builder behind a toggle, but controls beside the text for every task |
| 1.23-rc | 2026-12-30 | [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md): SRF-059 planned work is a silence, no maintenance windows |
| 1.24-rc | 2026-12-30 | New SRF-082: the PromQL page's four lists. SRF-031: what its numbers are about |
| 1.25-rc | 2026-12-31 | SRF-079: on the PromQL page the set and the choice are one menu |
| 1.26-rc | 2026-12-31 | SRF-082: what the PromQL page shows can be put on a board |
| 1.27-rc | 2026-12-31 | SRF-030: several queries, an earlier time and a limit on the PromQL page |
| 1.28-rc | 2026-12-31 | New SRF-083: saved queries |
| 1.29-rc | 2026-12-31 | Traces: SRF-040, 041, 042, 044, 045 rewritten after the approved pictures, SRF-043 withdrawn, new SRF-084 to SRF-088 |
| 1.30-rc | 2026-12-31 | #877 part 3: SRF-026 the room by folder and area, the search over both, and copies |
| 1.31-rc | 2026-12-31 | SRF-086: one tenant doesn't hold up the others |
| 1.32-rc | 2027-01-01 | SRF-042, SRF-085: a row for each step where nothing splits a trace |
| 1.34-rc | 2027-01-01 | New SRF-091: lists of any size |
| 1.35-rc | 2027-01-01 | New SRF-093: the query pages work alike ([ADR-0105](../adr/0105-one-frame-for-the-query-pages.md)) |
| 1.36-rc | 2027-01-01 | SRF-081: a row for each text in the lines |
| 1.37-rc | 2027-01-01 | #990: SRF-023 a page of the history with what changed in words, the changed panels in pairs, what a restore does to alert rules; new SRF-092, deleted boards |
| 1.38-rc | 2027-01-01 | #990: SRF-092 only people who may edit see the list, which says before that a link is taken and that a board would show to everybody |
| 1.39-rc | 2027-01-01 | SRF-081: the page opens with the lines of everything |
| 1.40-rc | 2027-01-01 | SRF-093: one skeleton, built of the parts of a board; lists at the left, *Create alert*, *Share* and *Run* among the actions |
| 1.41-rc | 2027-01-01 | SRF-082: three lists at the left, the functions a press away; a narrowed list says so |
| 1.42-rc | 2027-01-01 | SRF-083: trace queries too |
| 1.43-rc | 2027-01-01 | SRF-081: the texts in the lines are chips, and one row is open. SRF-093: the width of the lists |
| 1.44-rc | 2027-01-02 | SRF-030: of many series the highest, and never added up by itself |
| 1.45-rc | 2027-01-02 | SRF-030: a panel that can't show the same lines says so |
