# 02 — Information architecture

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.33-rc · 2027-01-02 |
| **Requirement area** | `IA` |
| **Source draft** | plans/02-information-architecture.md (not tracked) |
| **Depends on** | [01a](01a-audiences-and-perspectives.md), [03](03-interaction-model.md), [04](04-surfaces.md), [06](06-ai-copilot.md), [07](07-alerting.md), [11](11-enterprise.md), [13](13-core-flow-storyboard.md), [15](15-estate-navigation.md), [T11](../technical/T11-postgres-schema.md) |
| **Mockups** | [35-application-shell](../mockups/35-application-shell.svg), [01-landscape-map](../mockups/01-landscape-map.svg), [22-topology-3d](../mockups/22-topology-3d.svg), [05-service-lens](../mockups/05-service-lens.svg), [09-alert-lens](../mockups/09-alert-lens.svg), [10-alerts-list-timeline](../mockups/10-alerts-list-timeline.svg), [13-investigation](../mockups/13-investigation.svg), [14-board](../mockups/14-board.svg) |

## 1. Purpose & scope

This document defines the small vocabulary of objects that every screen is composed of, the entity
model that is the backbone of the product, the navigation model (one space plus a few rooms), the
application layout, the URL and state model, and the rules by which Context propagates across views.
How each surface uses these objects is in [04](04-surfaces.md); how the user moves is in
[03](03-interaction-model.md).

## 2. Definitions: core objects

The UI is built on these objects. The **Persisted** column is normative (IA-001).

| Object | Definition | Persisted |
|---|---|---|
| **Entity** | A thing that emits telemetry: region, cluster, namespace, service, deployment, pod/instance, host, database, queue, endpoint/route. Derived from OTel resource attributes + Prometheus `job`/`instance` + service-graph edges. Has a type, identity labels, parents and neighbours. | Derived catalogue, cached in PostgreSQL; user overrides (names, owners, tiers) in PostgreSQL |
| **Context** | The sticky tuple **(entity set, time window, filters, comparison baseline)** that every view reads. The single most important piece of UI state. | In the URL; saved with Boards and Investigations |
| **Scene** | A composed view: the Atlas, a Lens, a Board, a workbench. A scene is a tree of Viewports, each with a camera and a visualisation. The Atlas and a Lens are Space scenes drawn on one GPU canvas; a Board or a workbench is a page of the application whose viewports are chart frames, one canvas each ([ADR-0014](../adr/0014-typescript-react-web-client.md) §3). | Boards and Lenses persist their scene definition |
| **Viewport** | One visualisation inside a scene (a "panel" in classic dashboard tools). Has a data binding (signal query or entity-relative template), vis type, camera/axes and overlays. | As part of its scene |
| **Lens** | An auto-generated, entity-type-specific scene: what you see when you focus a service (or a host, a pod, a DB). Templates are versioned and customisable per org/team. | Lens templates in PostgreSQL |
| **Edge Lens** | A Lens on a relationship (client → server edge): calls, failures, latency, spans, logs and changes of that interaction, in A/B mode. Opened by double-clicking an Atlas edge ([13](13-core-flow-storyboard.md) F3). | Template, like Lens |
| **Board** | A curated, hand-arranged scene (= a classic dashboard). Lives in a folder; has owners, versions and variables. | PostgreSQL |
| **Investigation** | A collaborative, time-ordered workspace for an incident: pinned evidence (snapshots of viewports with their Context), notes, AI findings, participants, status. Becomes the post-mortem. | PostgreSQL; snapshot payloads in object storage when configured, otherwise PostgreSQL |
| **Waypoint** | A saved camera position + Context ("bookmark a place in the space"). Personal or shared. | PostgreSQL |
| **Alert rule** | A condition over a query or an entity-relative template, with routing ([07](07-alerting.md)). | PostgreSQL; alert history and state in PostgreSQL |
| **Journey** | A business-level entity: a user-facing flow (Sign-in, Checkout) defined by entry routes/spans, success criteria, steps and optional business metrics (order value). Bridges altitude 5 ↔ 3 ([01a](01a-audiences-and-perspectives.md) §5.5). | PostgreSQL |
| **Perspective** | A named bundle of presentation defaults (home, layout, encodings, vocabulary, detail ceiling, …) for a role: NOC, SRE, Platform, Engineer, Business, Support, Exec ([01a](01a-audiences-and-perspectives.md) §7). | Built-ins + org overrides in PostgreSQL |
| **Incident** | A group of correlated alerts (by topology + time) with an owner, severity, probable origin and status. The unit of work for NOC and business users; links to an Investigation. | PostgreSQL |
| **Change** | Anything that changed: deploy/version transition, config, feature flag, scaling, failover, new log pattern, new error type. Feeds the Change Feed. | Ingested events, and Dash-derived change events in PostgreSQL |
| **Annotation / Event** | A point or range on the time axis: deploys, config changes, incidents, alert transitions, user notes. | PostgreSQL + ingested events |

#### IA-001 — Object vocabulary and persistence
**MUST** · M-UI1 · Admin, Platform

Every screen MUST be composed of the objects in §2, and each object MUST be persisted as stated in
the table. Dash-derived state (alert history and state, baselines, anomaly scores, derived change
events, fallback pyramids) MUST be stored in PostgreSQL and MUST NOT be written into PulsusDB
(decision D2, [ADR-0012](../adr/0012-derived-state-in-postgres.md); schema in
[T11](../technical/T11-postgres-schema.md)).

*Acceptance:* A schema review maps every persisted object in §2 to a PostgreSQL table (or, for
Investigation snapshot payloads, to object storage when configured); an end-to-end run of the
storyboard sends no write request from Dash to PulsusDB other than Dash self-telemetry and the
configured audit export.

#### IA-002 — Context is the one state every view reads
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Every view MUST read its entity set, time window, filters and comparison baseline from the current
Context, and Context MUST be saved with every Board and Investigation evidence item.

*Acceptance:* Changing any of the four Context members updates every open viewport in the scene;
re-opening a saved Board or pinned evidence item restores its saved Context exactly.

#### IA-003 — Scenes are trees of viewports
**MUST** · M-UI1 · Platform, Engineer, SRE

Every scene (Atlas, Lens, Board, workbench) MUST be composed of a tree of viewports,
each with its own data binding (signal query or entity-relative template), visualisation type,
camera/axes and overlays.

*Acceptance:* Inspecting any scene lists its viewports with these four properties; a viewport moved
between scenes keeps them.

#### IA-004 — Lens templates
**MUST** · M-UI2 · SRE, Engineer, Platform, Admin

Focusing an entity MUST open the Lens generated from the template for its entity type. Lens
templates MUST be versioned and customisable per organisation and per team.

*Acceptance:* Focusing a service, a host, a pod and a database each opens a different template;
a team-level edit to the service template creates a new version used by that team only, and the
previous version can be restored.

#### IA-005 — Edge Lens
**MUST** · M-UI3 · SRE, Engineer

Double-clicking an Atlas edge MUST open an Edge Lens for that client → server relationship, showing
its calls, failures, latency, spans, logs and changes in A/B mode.

*Acceptance:* On the storyboard replay, double-clicking the payments → `psp-api` edge opens an Edge
Lens with the six listed elements, comparing the current window with the baseline.

#### IA-006 — Boards
**MUST** · M-UI5 · Platform, Engineer, NOC, Business

A Board MUST live in a folder and MUST have owners, a version history and variables. Folders MUST nest, up
to five levels.

*Acceptance:* Creating a Board in a folder, editing it twice and opening its history shows three
versions with author and time, each restorable; its variables appear in the Board header.

#### IA-007 — Investigations
**MUST** · M-UI4 · IC, SRE, Engineer, Platform

An Investigation MUST hold, in time order: pinned evidence (snapshots of viewports with their
Context), notes, AI findings, participants and status, and MUST be exportable as the post-mortem.

*Acceptance:* In INV-2041, pinning a viewport, adding a note and accepting an AI finding produce
three time-ordered items; re-opening the evidence restores its Context; "Export post-mortem"
produces a document containing all items.

#### IA-008 — Waypoints
**MUST** · M-UI3 · SRE, Platform, Engineer, NOC

A Waypoint MUST save a camera position and Context, and MUST be either personal or shared.

*Acceptance:* Saving a waypoint and later recalling it restores the same camera and Context; a shared
waypoint appears for other members of the team, a personal one does not.

#### IA-009 — Incident and investigation identifiers
**MUST** · M-UI4 · NOC, SRE, IC, Business, Support

An Incident MUST be identified as `INC-n`, and its Investigation MUST share the number as `INV-n`.

*Acceptance:* Opening an investigation from incident INC-2041 shows INV-2041, and `INV-2041` in the
command palette opens that investigation.

### 2.1 Entity model

```
Organisation
 └─ Tenant (PulsusDB `X-Scope-OrgID`; `X-Pulsus-Database` optionally selects an alternate ClickHouse database)
     └─ Environment (prod, staging…)            ← resource attr deployment.environment
         └─ Region / Zone                        ← cloud.region / cloud.availability_zone
             └─ Cluster                          ← k8s.cluster.name
                 └─ Namespace                    ← k8s.namespace.name
                     └─ Service                  ← service.name (+ service.namespace)
                         ├─ Workload / Deployment← k8s.deployment.name, service.version
                         │   └─ Instance / Pod   ← k8s.pod.name / service.instance.id
                         │       └─ Container / Process
                         └─ Operation / Route    ← span name, http.route
 Host / Node (cross-cuts: pods run on nodes)      ← host.name, k8s.node.name
 Journeys (business flows) ─ span over services ← entry routes / spans + success rules
 Customers / tenants (optional) ← enduser.id / tenant.id attributes (configurable, PII-governed)
 Dependencies (DBs, queues, external APIs)        ← peer.service, db.system, messaging.system
 Edges: service → service (rpc | messaging)       ← PulsusDB /api/traces/v1/service_graph
```

The infrastructure ladder and the crossing between application and infrastructure floors are in
[15](15-estate-navigation.md).

#### IA-010 — Entities are derived from telemetry
**MUST** · M-UI2 · SRE, Platform, Engineer, Admin

The entity catalogue MUST be derived from OTel resource attributes, Prometheus `job`/`instance` and
PulsusDB service-graph edges, using the default mapping above. Users MUST be able to override
display names, owners and tiers, stored in PostgreSQL.

*Acceptance:* On a seeded tenant with OTel-instrumented Kubernetes workloads and no entity
configuration, the catalogue contains the environment, region, cluster, namespace, service,
deployment, pod and route levels and the service → service edges; renaming a service and setting its
owner persists across reload.

#### IA-011 — Configurable entity schema
**MUST** · M-UI2 · Platform, Admin

An organisation MUST be able to define its entity schema (which attributes form which levels),
including hierarchies without Kubernetes. The OTel-semconv defaults above MUST ship out of the box.

*Acceptance:* An admin defines a schema of Environment → DC → Host → Process from custom attributes;
the catalogue and breadcrumb follow it, and a new tenant with no schema gets the default above.

#### IA-012 — Every signal row maps to an entity
**MUST** · M-UI2 · SRE, Engineer, Platform

Every metric series, log line, span and profile MUST map to an entity through its resource
attributes, so that focusing an entity shows its logs, traces and profiles with zero configuration.

*Acceptance:* On the seeded tenant, focusing `checkout` shows its logs, spans and profiles without
any per-service configuration; a row whose attributes match no entity is listed under "unmapped" in
the Coverage layer ([15](15-estate-navigation.md)).

#### IA-013 — Entities outside the user's scope
**MUST** · M-UI6 · Admin, NOC, SRE

Entities a user cannot see under RBAC MUST be rendered either as anonymous shapes or not at all,
according to the tenant's policy ([11](11-enterprise.md)), and MUST NOT reveal their name, labels or
telemetry.

*Acceptance:* With the policy set to "anonymous", a user without access to `payments` sees an
unlabelled shape in its place, with no tooltip content; with "hidden", the node and its edges are
absent.

## 3. Navigation model

Navigation is a space plus a few rooms, not a tree of pages.

```
                         ┌───────────────────────────────────────────────┐
                         │                 THE SPACE                      │
   ⌘K Command palette    │                                                │
   (go anywhere)  ─────► │   Atlas  ──zoom──►  Lens  ──zoom──►  Detail    │
                         │  (estate)         (entity)        (span/frame) │
                         │      ▲  pivot ◄──────────────►  Workbenches     │
                         │      │          Metrics · Logs · Traces · Prof │
                         └──────┼────────────────────────────────────────┘
                                │ pin / share
          ┌─────────────────────┼──────────────────────────────┐
          │              ROOMS (DOM-heavy, form-ish)            │
          │  Boards library · Investigations · Alerts · Admin   │
          └─────────────────────────────────────────────────────┘
```

[mockup](../mockups/01-landscape-map.svg)

#### IA-014 — The Space: camera transitions, never page loads
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Moving between any two views (sidebar destinations, Boards, workbenches, rooms and Space scenes) MUST
be client-side routing in the single-page application, never a document load, and the view left
MUST stay cached so that "back" shows its previous data at once. The Space (Atlas and Lenses, from
their milestones) MUST be GPU-rendered, and movement between its scenes MUST be an animated camera
transition of ≤ 250 ms (PRF-007 in [09](09-performance-contract.md)), with the previous scene
resident.

*Acceptance:* Opening a board from the Boards list, then Query → PromQL, then pressing the browser's
back button triggers no document navigation, and the board shows its previous data in the first frame
with no new query. Once the Space exists, diving from the Atlas into a Lens and pressing `Esc`
triggers no document navigation and each transition completes in ≤ 250 ms.

#### IA-015 — Rooms are conventional, accessible DOM
**MUST** · M-UI1 · Admin, Platform, Engineer, SRE

Rooms (Boards library, Investigations, Alerts, Admin) MUST be accessible DOM UIs that are fast and
fully keyboard-operable; they are not spatial.

*Acceptance:* Every control in every room is reachable and operable by keyboard alone, and the rooms
pass the WCAG 2.2 AA automated checks of [08](08-visual-language.md).

### 3.1 Application layout

The application uses a conventional layout (decision D9,
[ADR-0014](../adr/0014-typescript-react-web-client.md) §10): a left navigation sidebar, a page
header, and the page content. Mockup: [35-application-shell](../mockups/35-application-shell.svg),
the shell the owner approved on 2026-11-19 (callouts: ① org and tenant switcher, ② sidebar groups,
③ breadcrumb, title and star toggle, ④ time range picker and refresh control, ⑤ user menu, ⑥ page
content padding). [34-application-layout](../mockups/34-application-layout.svg) still shows the
board panel gap.

```
┌──────────────┬───────────────────────────────────────────────────────────────────────────────┐
│ ◉ Demo Org   │ Boards / Service overview ☆        ⌘K  ⚠ 3  ✦ AI │ ◷ Last 1 hour ▾ │ ⟳ │ ● 30s ▾ │ AA │ ← page header
│   Tenant: ▾  ├───────────────────────────────────────────────────────────────────────────────┤
│ ▦ Boards     │                                                                               │
│ ⛬ Service map│      page content: a board grid, a workbench, a room, or a Space scene        │
│ Query        │      (Space scenes add a minimap and the Time Ribbon at the bottom)           │
│   PromQL     │                                                                               │
│   LogQL      │                                                                               │
│ Starred ★ …  │                                                                               │
│ Recent …     │                                                                               │
│ ⚙ Admin      │                                                                               │
│ « Collapse   │                                                                               │
└──────────────┴───────────────────────────────────────────────────────────────────────────────┘
  ↑ left navigation sidebar (collapses to an icon rail); ⌘K, ⚠ and ✦ appear once they exist
```

| Element | Behaviour | Requirement |
|---|---|---|
| Left navigation sidebar | Top: product mark and the org and tenant switcher; groups Boards (a tree of folders and boards), the Service map, an entry of its own without a heading, Query (PromQL, LogQL, TraceQL; Profiles when they can be used), Starred, Recent, Alerts and Investigations when they exist; footer: Admin and the collapse control; collapsible to an icon rail | IA-021 |
| Page header, left | Breadcrumb of ancestors, page title (truncates first), star toggle on boards; on the query pages a switch between metrics, logs and traces in place of the title (SRF-093); in the Space, the depth-gauge breadcrumb | IA-016, IA-017 |
| Page header, right | ⌘K entry, alert count, AI dock toggle, time range picker, refresh control, user menu | IA-016 |
| Breadcrumb | Depth gauge; each crumb is a dropdown of siblings | IA-017 |
| ⚠ n | Firing alerts relevant to the current Context; click → Alert drawer | IA-018 |
| ✦ AI | Copilot dock ([06](06-ai-copilot.md)) | IA-019 |
| Time range picker and refresh | The Context time window (relative or absolute, with time zone); refresh now, an auto-refresh interval or LIVE | IA-020 |
| User menu (avatar) | Preferences (theme, density, time zone), the Perspective switcher once Perspectives exist, sign-out | IA-016 |
| Minimap | Space scenes with a camera extent: Landscape with viewport rectangle ([15](15-estate-navigation.md)) | IA-016 |
| Time Ribbon | Space scenes only: overview strip of anomaly density and events with the active window as a brush ([03](03-interaction-model.md) §6) | IA-028 |

#### IA-016 — Application layout
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Every page MUST use one application layout (§3.1): the left navigation sidebar (IA-021); a page header
across the content column with, on the left, the breadcrumb of the page's ancestors, the page title
and, on a board, a star toggle (the depth-gauge breadcrumb in the Space, IA-017) and, on the right in
this order, the command palette entry once the palette exists, the alert count (IA-018) and AI dock
toggle (IA-019) once they exist, the time range picker and refresh control (IA-020), and the user
menu; and the page content below the header, with a minimap in Space scenes that have a camera
extent. No other persistent chrome MAY be shown. Sizes are in [08](08-visual-language.md) VL-017.
On a board the breadcrumb MUST show the folders the board is in, after Personal if it is there, each a link to that folder on the
Boards page; any of them MAY fold into a menu, and they MUST before
the board's name, its star or this button lack room; on a phone only the last shows. Beside the
star a button MUST say where the board is and offer to move it or make a copy.

*Acceptance:* At 1440×900 on every page of the milestone, the sidebar is at the left edge, the page
header spans the content column with the breadcrumb, title and (on a board) star toggle on the left
and the time range picker, refresh control and user menu at the right edge in that order, the sizes
match VL-017, a long title truncates instead of moving a header control, and no other persistent
chrome is shown.

#### IA-017 — Breadcrumb is a depth gauge
**MUST** · M-UI2 · SRE, Platform, Engineer, NOC

The breadcrumb MUST show where the camera is in the entity hierarchy, updating as the camera moves,
and each crumb MUST be a dropdown of that level's siblings so the user can jump laterally without
zooming out. Where both ladders apply it MUST show both ([15](15-estate-navigation.md)).

*Acceptance:* With the camera on `checkout`, the breadcrumb reads `prod › eu-west-1 › k8s-core ›
checkout`; opening the `checkout` crumb lists sibling services, and choosing one flies there without
passing through the cluster level.

#### IA-018 — Context-relevant alert count
**MUST** · M-UI4 · SRE, NOC, Engineer, Platform

The chrome MUST show two distinct alert indicators. The **global** `⚠ n` counts un-acked incidents for
the user's teams ([ALR-042](07-alerting.md#alr-042--global-incident-counter)). The **Context badge** on
the page header counts firing alerts relevant to the current Context (its entity set and their
dependencies), not all alerts in the tenant. Clicking the Context badge MUST open the Alert drawer.

*Acceptance:* With 3 firing alerts on `checkout` and its dependencies and 20 elsewhere, focusing
`checkout` shows a Context badge of 3; clicking it opens the drawer listing those 3. The global
`⚠ n` is unaffected by focus.

#### IA-019 — AI dock in the chrome
**MUST** · M-UI4 · SRE, Engineer, Platform, IC, Business

The ✦ AI control MUST open and close the copilot dock ([06](06-ai-copilot.md)) from every Space
scene and every room.

*Acceptance:* ✦ toggles the dock in the Atlas, a Lens, a Board and each room, keeping the dock's
conversation.

#### IA-020 — Time range in the page header
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Every page whose content depends on time MUST show the Context time window in a time range picker in
the page header, beside a refresh control. The picker MUST offer relative ranges (at least the last
5 min, 15 min, 1 h, 6 h, 24 h and 7 d) and absolute ranges, and MUST show the time zone. The refresh
control MUST offer refresh now, an auto-refresh interval (off by default) and LIVE
([03](03-interaction-model.md) INT-028). Brushing any time chart (INT-025) and the window keys (INT-032)
MUST change the same Context window, and the picker MUST show the result. From 1280 px wide the
picker MUST also show the 15 min, 1 h, 6 h, 24 h and 7 d presets inline before its trigger (#282
Part 2a), the current one selected and none for any other range; the dialog is unchanged. For a range
that isn't a quick range, the trigger MUST also show the range's length in days, hours, minutes and
seconds ("1h 17m 35s"); a board's "Showing …" line MUST always show it. In Space
scenes the Time Ribbon (IA-028) controls the same window. The picker's dialog MUST let the viewer
choose the time zone for the session: the browser's, UTC, or the board's (#294; the URL key `tz`). A
board MAY save an auto-refresh interval and a time zone, which it opens with (from a link without a
time, or a board link); the viewer's change of either stays theirs for the session and is never
saved (board spec v13, [T24](../technical/T24-geo-schematic-and-widget-panels.md) §5.0).

*Note (refresh churn, 2026-12-01):* an auto-refresh tick never cancels or supersedes a request in
flight: a panel whose request is still running at a tick keeps its window until the answer lands
and shows, and refreshes at the next tick, while every other panel refreshes on schedule. Each data
and variable request is bounded by a client timeout (60 s), after which it shows a timeout error and
runs again at the next tick. Refresh now always fetches everything again
([T07](../technical/T07-scene-query-planner.md) T07-012 v1).

*Acceptance:* On a board and in Query → PromQL, choosing "Last 6 hours" in the header picker
re-queries every visible chart and updates the URL; brushing 10 minutes on any chart sets the picker
to that absolute range; choosing a 30 s auto-refresh re-queries every visible panel every 30 s, and
"Off" stops it; at 1280 px the inline "1h" preset sets the last hour and is shown selected, and at
1279 px the presets are hidden; a board saved with refresh 1 m and zone UTC opens refreshing every
minute and showing UTC times.

#### IA-021 — Left navigation sidebar
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC, Admin

The application MUST have a left navigation sidebar. Its top block (56 px, aligned with the page
header) shows the product mark and the org and current tenant; with two or more tenant bindings it
is a menu of the user's bindings that switches tenant and keeps the time Context, and with one it is
static text. Below it, the sidebar lists the rooms and workbenches that exist at the milestone and
that the user's role may open, in groups: Boards, with every
folder and board as a tree under it that opens and closes from its row, in the areas Shared and Personal (IA-029); the Service map (SRF-087), an entry of its own with no heading; Query with PromQL, LogQL
and TraceQL (Profiles when they exist); Starred, the user's starred boards; Recent, the last five boards the user opened,
newest first; and Alerts, with History first, then Rules, Routing and Contact points, and
Investigations when they exist. Starred and Recent are stored per user
by the server, so they are the same after reload, in every browser and under every tenant. Recent
follows navigation order within one app instance (stamps are monotonic per app); across browsers or
app instances the order is best effort and subject to clock skew; ties on an equal timestamp are
broken by the later write; clamped views use the server transaction start time (`now()`), best
effort. Its footer holds Admin, for administrators
only, the collapse control and, once a data-source health call exists, a data-source status line.
The current page MUST be marked, a board by its row in the tree, and going to a board MUST open the
folders around it. Boards and folders MUST be movable by dragging and by a dialog, and findable by any part of their name, in closed folders
too. The entries below the tree MUST stay in reach however many boards it has. The tree's height MUST be adjustable at the line under it, by pointer and keyboard: what is
below it then scrolls in what is left, and the footer stays in view. Both parts MUST keep a usable least height in every window; the height is kept as chosen, per user in the browser, and one action goes back to the usual one. The sidebar MUST collapse to an icon rail, from which
the tree opens beside it, ready to filter, and its state MUST persist per user. On a phone it is a sheet that the page header opens (VL-017). Its width MUST be adjustable at its edge by pointer and keyboard, and one control MUST switch between
that width and one that shows the names of all listed boards and folders whole, up to 640 px or half of the window. Every sidebar destination MUST also be reachable from the command palette and by
its `g` chord (`g b` Boards, `g m` PromQL, `g l` LogQL; the full set is in
[03](03-interaction-model.md) §4.2).

*Acceptance:* A fresh session at 1440×900 shows the expanded sidebar with the org and tenant block,
Boards, Service map, Query → PromQL, LogQL and TraceQL, Starred and Recent (each with its empty text when empty), and,
for an administrator only, Admin; with two tenant bindings, choosing the other tenant opens its
Boards with the same time range, and with one binding the block is not a control; starring a board
adds it to Starred and opening it adds it to the front of Recent; a board starred and opened in one
browser appears in Starred and Recent in a fresh browser profile of the same user; the current page
is marked; collapsing the sidebar to the icon rail persists after reload; each destination opens
from the sidebar, from `⌘K` and by its `g` chord.

#### IA-028 — Time Ribbon in Space scenes
**MUST** · M-UI3 · NOC, SRE, Platform, Engineer, Business, Support, IC

Space scenes (the Atlas and Lenses) MUST show the Time Ribbon docked at the bottom of the scene: a GPU
chart with an overview of anomaly density and alert events across a long range, and the active
window as a brush ([03](03-interaction-model.md) §6). It controls the same Context window as the page
header's time range picker (IA-020).

*Acceptance:* In the Atlas and in a Lens the Ribbon is present; its overview strip shows anomaly
density and alert glyphs beyond the active window; dragging the brush changes the Context time, and
the header picker shows the new range.

#### IA-029 — Shared and Personal boards
**MUST** · M-UI5 · Engineer, SRE, Platform, Admin

Boards and their folders MUST be in one of two areas: **Shared**, for everyone in the organisation, and
**Personal**, one for each user. A board or folder in a Personal area MUST be visible to its owner only: to anyone else every
route, list, search, count and error MUST answer as if it never existed. This holds for what is built later
too: board export and the command palette show visible boards only, Git sync and reports shared ones only.
Alert rules MUST treat a personal board as missing, for its owner too ([07](07-alerting.md) ALR-101).

A board MUST be movable between the areas, with its link, versions and stars. A move that takes a board, an alert
rule's link or its folder from others MUST ask first, with their numbers and without naming what the
mover may not see. Of the history of a board in Shared everyone MUST see what was written and done in Shared, also after the board was in somebody's Personal area and came back. What was written in a
Personal area MUST stay its author's, but for the version that was live when the board came to Shared, which everyone sees without its note and without what it changed. A board deleted in a Personal area MUST stay in that area when its folder
goes to Shared. Nothing is private in the one area that all share before sign-in, nor will it be later ([T11](../technical/T11-postgres-schema.md) T11-031).

The sidebar's tree MUST show both areas as its first level, told apart by glyph and colour, and one of their rows or its
stand-in MUST stay in sight for each while the tree scrolls. In a list that holds boards of both, a personal board MUST have a mark that is read as "Personal".
A move between the areas MUST offer Undo. A move MUST NOT show a private board to others before a press that says who will see how many
boards, and the server MUST refuse one that names another number than it counts.

While people don't sign in ([11](11-enterprise.md)) all share one Personal area, and the product MUST say that it is not private. When
sign-in is turned on, that area MUST become a folder in Shared that everyone sees, with nothing lost and no link broken.
An administrator MUST NOT open another person's Personal area; they MAY see how many boards it holds and, once that person is disabled, move it to Shared as
one folder or delete it. The audit log is outside this rule: administrators read there what is done in Personal areas ([11](11-enterprise.md) ENT-018), and the product MUST say so where it says that only you can open something.

*Acceptance:* Given a board in one user's Personal area, when a second user opens its link, searches its title
or saves to its uid, then each answer equals the one for a uid that never existed; when the owner moves it to
Shared, the second user finds it, and their star of before is back.

> **Note (2026-12-31):** saved queries (SRF-083) follow these areas, but for two things. They have no folders: when sign-in is turned on, those of the one Personal area become
> Shared as they are, and those of a disabled person stay with that person, uncounted. And a request that shares one says so itself, so the server doesn't ask again.

## 4. URL & state model

Every view is deep-linkable and reproducible. The URL encodes Context + scene + camera.

| Pattern | Opens |
|---|---|
| `/t/{tenant}/space/{scene}?e={entityRef,...}&from=…&to=…&cmp=-7d&f={filters}&cam={compact camera}&persp={perspective}` | A Space scene (Atlas, Lens, Edge Lens) with Context and camera |
| `/t/{tenant}/query/{language}?q={queries}&from=…&to=…&f={filters}` | A Query workbench, `language` = `promql` \| `logql` (later that of profiles), with its queries and Context |
| `/t/{tenant}/query/traceql`, `…/traceql/trace/{id}`, `…/traceql/compare`, `…/traceql/map` | The four pages of traces: find, one trace, two, the map of calls. One route; an address below it that is none of them is not found. Their keys: [T09](../technical/T09-query-editors.md) T09-023 |
| `/t/{tenant}/boards` | The Boards list |
| `/t/{tenant}/deleted-boards?q=…` | The deleted boards, for who may edit ([04](04-surfaces.md) SRF-092) |
| `/t/{tenant}/admin/audit?actor=…&token=…&change=…&kind=…&resource={kind}:{id}&subject={id}&entry={entryId}&from=…&to=…` | The audit log with its filters and the entry that is open, for administrators ([11](11-enterprise.md) ENT-018) |
| `/t/{tenant}/board/{boardUid}?e={entityRef,...}&var-x=…&f={filters}&collapse={sectionId}&expand={sectionId}&from=…&to=…&vp={focusedViewport}&map={mapView}&geo={mapArea}&panel={panelId}&alert={ruleUid}.{instance}.{at}` | A Board with the entity set, variables, filters, View-mode section state, time, focused viewport, map views and map area; with `panel` and `alert`, that alert marked on that panel (ALR-105) |
| `/t/{tenant}/inv/{investigationId}#evidence-{n}` | An Investigation, scrolled to evidence item n |
| `/t/{tenant}/incident/{incidentId}` | The Alert Lens (RCA card) for the incident |
| `/t/{tenant}/alerts/{view}?…` | The Alerts room, `view` = `map` \| `topology` \| `city` \| `infra` \| `segments` \| `list` \| `timeline` |
| `/t/{tenant}/alerts/rules?link=…&board=…&q=…`, `/t/{tenant}/alerts/rules/new`, `/t/{tenant}/alerts/rules/{ruleUid}` | The rule list with its link filter, a new standalone rule, and one rule ([07](07-alerting.md) ALR-099, ALR-102) |
| `/t/{tenant}/alerts/history?state=…&severity=…&rule={ruleUid}&label={name=value}&q=…` | The alert history with its filters ([07](07-alerting.md) ALR-105); `label` repeats, `name!=value` excludes |
| `/t/{tenant}/alerts/history/{ruleUid}/{instance}/{at}` | One alert of the history; `at` is a time inside it, ms. Without a range the page takes the alert's own |
| `/t/{tenant}/alerts/routing?rule={ruleUid}&route={routeId}` | The notification policy's routes, with a rule in Try it and a route focused ([07](07-alerting.md) ALR-071, ALR-072); a route's id holds no label |
| `/t/{tenant}/alerts/contact-points?q=…`, `/t/{tenant}/alerts/contact-points/new`, `/t/{tenant}/alerts/contact-points/{uid}` | The contact point list with its search, a new contact point, and one contact point ([07](07-alerting.md) ALR-060); no setting or secret is ever in the URL |
| `/t/{tenant}/board/{boardUid}?…&alert={ruleUid}` | A board with the linked rule's editor drawer open on its panel ([07](07-alerting.md) ALR-095) |

`persp` is present only when the sender pinned a Perspective ([01a](01a-audiences-and-perspectives.md)
AUD-048).

On the board pattern, `f` is repeated, one `label=value` equality filter per parameter (at most 20);
`var-<name>` carries one value, and is repeated for a variable the board defines that takes several
(in order; #289): for such a variable a bare `$__all` is All, any other value starting with `$`
loses one `$` when read, and a literal starting with `$` is written with one more (`$$__all` is the
literal `$__all`); the address is over the variable's saved default. `collapse` and `expand` are repeated View-mode overrides of a
section's saved collapsed state. `map` is repeated, one map view per scope (`*` for the synced maps,
else a panel id; `‹scope›_‹lat›_‹lon›_‹zoom›`); `geo` is at most one map area
(`‹scope›_‹w›_‹s›_‹e›_‹n›`), a filter like `f` written by the maps that have the bounds filter on
([T24](../technical/T24-geo-schematic-and-widget-panels.md#t24-096--view-state-and-history) T24-096,
T24-098). The board link's path and search stay within 4 096 bytes; when a write would exceed it,
`map` entries are dropped first (T24 §4.18).

An `entityRef` is a canonical `EntityId`, a lower-case UUID
([T12-010](../technical/T12-entity-catalogue.md#t12-010--stable-identity-64-bit-wire-id)); `e` is one
comma-separated list of at most 16.

#### IA-022 — Deep links reproduce the view
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Every Space scene, Board, Investigation, Incident and Alerts-room view MUST have a URL of the
patterns above that, when opened by another user with the same access, reproduces the same Context,
scene, focused viewport and camera.

*Acceptance:* For each pattern, copying the link and opening it in a fresh session renders the same
entities, window, filters, baseline, scene, focus and camera pose (position, zoom, 3D angle).

#### IA-023 — Shared links pin absolute time
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, IC

"Copy link" MUST convert relative time (e.g. `now-1h`) to absolute by default, and MUST offer an
option to keep it relative.

*Acceptance:* With the window "last 1 h" at 13:03, "Copy link" yields `from`/`to` of 12:03–13:03 as
absolute timestamps; with "keep relative" selected, the link carries `now-1h`.

#### IA-024 — Compact camera encoding
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer

The camera MUST be encoded compactly in the `cam` parameter (base64 of a small struct) so that a
shared link opens exactly the same view, zoom and 3D angle.

*Acceptance:* The `cam` value is ≤ 64 characters for every camera mode, and decoding it restores the
pose to within one pixel of the original at the same viewport size.

#### IA-025 — Browser history is camera history
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer

Browser back/forward MUST step through camera history, and `Alt+←` / `Alt+→` MUST do the same while
focus is inside the canvas ([03](03-interaction-model.md)).

*Acceptance:* After three committed camera moves, browser back three times returns through each pose
in reverse; `Alt+←` in the canvas does the same.

## 5. Context propagation rules

| Action | Entity set | Time | Filters | Baseline |
|---|---|---|---|---|
| Zoom into child entity | narrows to child | kept | kept (if applicable) | kept |
| Pivot to another signal | kept | kept | translated (label ⇄ attribute names) | kept |
| Brush a time range on any chart | kept | **set to brush** (with undo) | kept | kept |
| Click a span / log line | narrows to its instance | **keeps window**, adds a *focus instant* marker | adds `trace_id` | kept |
| Open a Board | Board's variables: the address, over the saved default, over the first listed value (#289; seeding from Context where names match is owed) | kept unless the Board pins time | Board's | kept |
| Pin to Investigation | snapshot of all four | snapshot | snapshot | snapshot |

#### IA-026 — Context propagation
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Each action in the table above MUST change the four Context members exactly as the table states. A
time change from a brush MUST be undoable ([03](03-interaction-model.md) §9).

*Acceptance:* For each row, a scripted test performs the action and asserts each Context member's
resulting value; brushing then `⌘Z` restores the previous window.

*Pivot row (#164, [T25](../technical/T25-inspector-and-pivots.md#t25-010--pivot-context)):* per T25-010. Entity set and baseline travel as
`ContextSearch` members from the issues that add them: the entity set `e=` (canonical `EntityId`s) from
#223 ([T24](../technical/T24-geo-schematic-and-widget-panels.md) part B2 I6) and the baseline from T25's I6. Until then
the Context line names them as not carried; the acceptance is C1 now and C3–C4 at delivery
(`unit:pivot-context`).

*Entity set (#181, [T24](../technical/T24-geo-schematic-and-widget-panels.md#t24-031--entity-filter)):*
`ContextSearch` gains `e`, the entity set: `e=` holds 0–16 canonical `EntityId`s (T12-010), a comma
list. The Change feed in `context` mode filters by it (any-of, T24-031). An entry that is not a canonical id leaves the feed
unfiltered with "Entity filter unavailable for this context"; it is never guessed from a name
(`unit:change-entity`).

*Map area (#184 step 2, [T24](../technical/T24-geo-schematic-and-widget-panels.md#t24-098--map-area)):*
the map area is a filter, like `f=` (this table is unchanged): a map with "bounds as filter" writes
`geo=` on each committed move, and the other board panels keep only the returned series inside it,
with the rest counted on the coverage meter. It applies only while its writer has the option on; the
filter bar shows it as a chip with a remove button, and pivots name it as not carried
([T25-010](../technical/T25-inspector-and-pivots.md#t25-010--pivot-context); `unit:geo-writers`,
`unit:pivot-context`).

#### IA-027 — Label ⇄ attribute translation
**MUST** · M-UI2 · SRE, Engineer, Platform, Admin

Filters MUST be translated between signal vocabularies on pivot using a per-tenant mapping table
(e.g. OTel `service.name` ⇄ PulsusDB metrics `job` in `namespace/name` form, with other resource
attributes only on `target_info` ⇄ PulsusDB log stream label `service_name`). The table MUST be pre-seeded from the
OTLP translation rules PulsusDB implements, and MUST be editable per tenant.

*Acceptance:* A filter `service.name=checkout` on traces pivots to metrics as `job=~".*/checkout"`
(or the tenant's mapped form) and to logs as `service_name="checkout"`; adding a custom mapping
changes the translation on the next pivot.

*Staging (#164, [T25](../technical/T25-inspector-and-pivots.md#t25-010--pivot-context)):* interim built-in seed (I1); I5 (M-UI2) adds the
tenant table, with the acceptance unchanged.

## 6. Requirements summary

| ID | Title | Priority | Milestone |
|---|---|---|---|
| IA-001 | Object vocabulary and persistence | MUST | M-UI1 |
| IA-002 | Context is the one state every view reads | MUST | M-UI1 |
| IA-003 | Scenes are trees of viewports | MUST | M-UI1 |
| IA-004 | Lens templates | MUST | M-UI2 |
| IA-005 | Edge Lens | MUST | M-UI3 |
| IA-006 | Boards | MUST | M-UI5 |
| IA-007 | Investigations | MUST | M-UI4 |
| IA-008 | Waypoints | MUST | M-UI3 |
| IA-009 | Incident and investigation identifiers | MUST | M-UI4 |
| IA-010 | Entities are derived from telemetry | MUST | M-UI2 |
| IA-011 | Configurable entity schema | MUST | M-UI2 |
| IA-012 | Every signal row maps to an entity | MUST | M-UI2 |
| IA-013 | Entities outside the user's scope | MUST | M-UI6 |
| IA-014 | The Space: camera transitions, never page loads | MUST | M-UI1 |
| IA-015 | Rooms are conventional, accessible DOM | MUST | M-UI1 |
| IA-016 | Application layout | MUST | M-UI1 |
| IA-017 | Breadcrumb is a depth gauge | MUST | M-UI2 |
| IA-018 | Context-relevant alert count | MUST | M-UI4 |
| IA-019 | AI dock in the chrome | MUST | M-UI4 |
| IA-020 | Time range in the page header | MUST | M-UI1 |
| IA-021 | Left navigation sidebar | MUST | M-UI1 |
| IA-022 | Deep links reproduce the view | MUST | M-UI1 |
| IA-023 | Shared links pin absolute time | MUST | M-UI1 |
| IA-024 | Compact camera encoding | MUST | M-UI1 |
| IA-025 | Browser history is camera history | MUST | M-UI1 |
| IA-026 | Context propagation | MUST | M-UI1 |
| IA-027 | Label ⇄ attribute translation | MUST | M-UI2 |
| IA-028 | Time Ribbon in Space scenes | MUST | M-UI3 |
| IA-029 | Shared and Personal boards | MUST | M-UI5 |

## 7. Resolved during formalisation

1. **Where derived state lives.** The draft said Change is "ingested events + derived" without a
   store. Under D2, derived change events, alert history and state, baselines and anomaly scores are
   in PostgreSQL and never written to PulsusDB (IA-001).
2. **Entity catalogue cache.** The draft said "derived (cached catalogue)" without a location. It is
   cached in PostgreSQL (detailed in [T12](../technical/T12-entity-catalogue.md)).
3. **Investigation snapshot payloads.** The draft put them in "object store". Object storage is
   optional ([ADR-0009](../adr/0009-optional-object-storage.md), Proposed); without it, payloads are
   stored in PostgreSQL.
4. **Pinned Perspective in links.** [01a](01a-audiences-and-perspectives.md) lets a sender pin a
   Perspective, but the draft URL had no parameter for it. Added `persp`.
5. **Lens and workbench routes.** The draft had no distinct route for Lens, Edge Lens or workbench;
   they are Space scenes under `/space/{scene}`. Since 1.1-rc (D9) workbenches are Query pages under
   `/query/{language}` (1.22-rc); Lens and Edge Lens stay under `/space/{scene}`.
6. **Alerts-room view names.** The URL `list` view is the Explorer with alert columns
   (`Alt+6` in [03](03-interaction-model.md)); `timeline` is `Alt+7`, which exists in the Alerts room.
7. **Minimap scope.** The chrome sketch shows a minimap always; a minimap is meaningless on a single
   chart workbench, so IA-016 requires it only in scenes with a camera extent (Atlas, estate views).
8. **`job` translation example.** The draft example's `job` format is `namespace/name`; the
   acceptance criterion uses a regex match on the name part, or the tenant's mapped form.
9. **Application layout (1.1-rc, D9).** The 32 px top bar with a logo menu, the bottom Time Ribbon on
   every scene and "no left sidebar" are replaced by the conventional layout of
   [ADR-0014](../adr/0014-typescript-react-web-client.md) §10: IA-016, IA-020 and IA-021 are revised in
   place (same IDs), the Ribbon survives in Space scenes as IA-028, and IA-014 now separates
   client-side page navigation (M-UI1) from camera transitions in the Space.

## 8. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-18 | Promoted from plans/ draft |
| 1.1-rc | 2026-11-19 | Decisions D7–D9 (roadmap Q13): §4 adds the Explore and Boards-list routes; §3.1 becomes the application layout with mockup 34; IA-016 (application layout), IA-020 (time range in the page header) and IA-021 (left navigation sidebar) revised in place; IA-028 Time Ribbon in Space scenes added (M-UI3); IA-003, IA-014 and the Scene definition no longer make Boards and workbenches GPU scenes; IA-018 Context badge sits in the page header; review r3: third-party product names replaced by generic wording |
| 1.2-rc | 2026-11-20 | #57, owner-approved shell (2026-11-19, mockup 35): §3.1 cites mockup 35 and its table and diagram show the tenant switcher, the Starred and Recent groups, the breadcrumb and star toggle; IA-021 revised in place (org and tenant switcher, Starred, Recent, Admin and the collapse control in the footer, a data-source status line once a health call exists); IA-016 header left is breadcrumb, title and star toggle, and the command palette entry appears once the palette exists; acceptance criteria extended to match |
| 1.3-rc | 2026-11-21 | #61 Part C: IA-021 revised in place: Recent is the last five boards the user opened, and Starred and Recent are stored per user by the server (the same after reload, in every browser and under every tenant), with the ordering guarantee of decision D-RECENT-window; its acceptance adds a fresh browser profile. §4 board pattern adds `f`, `collapse` and `expand`, with a note on their form and the 4 096-byte link budget |
| 1.4-rc | 2026-11-25 | #164 ([T25](../technical/T25-inspector-and-pivots.md)): IA-026 pivot row note (per T25-010; entity set and baseline travel as `ContextSearch` members from the T12 entity-set issue and I6, named as not carried until then; acceptance C1 now, C3–C4 at delivery); IA-027 staging note (interim built-in seed in I1, the tenant table in I5, acceptance unchanged) |
| 1.5-rc | 2026-11-25 | #181 ([T24](../technical/T24-geo-schematic-and-widget-panels.md) part B2): §4 the board pattern gains `e={entityRef,...}`, and an `entityRef` is a canonical `EntityId` (T12-010), at most 16; IA-026 entity-set note (`ContextSearch.e`; the Change feed filters by it; a non-canonical entry is never guessed); the pivot row note's entity set comes from #223 |
| 1.6-rc | 2026-11-25 | #184 ([T24](../technical/T24-geo-schematic-and-widget-panels.md) part E step 2): §4 the board pattern gains `map={mapView}` (repeated, one per scope) and `geo={mapArea}` (at most one), with their forms and the eviction order over the 4 096-byte budget; IA-026 map-area note (a filter like `f=`, effective only while its writer has the option on; the table is unchanged) |
| 1.7-rc | 2026-11-27 | #282 Part 2a: IA-020 adds the inline presets (15 min, 1 h, 6 h, 24 h, 7 d) from 1280 px wide; the dialog is unchanged |
| 1.8-rc | 2026-11-27 | #289: §4 the board pattern's `var-<name>` repeats for a multi-value defined variable, `$__all` is All, the `$$` escape, the address over the saved default; §5 "Open a Board" gives the order |
| 1.9-rc | 2026-11-29 | #294: IA-020 the session time zone in the picker's dialog (browser, UTC or the board's; `tz`) and a board's saved refresh and zone, applied on open, never saved by a viewer's change |
| 1.10-rc | 2026-11-30 | Alerts on charts and standalone rules ([07](07-alerting.md) §4): §4 adds the rule list, new-rule and rule URLs, and the board's `alert` parameter that opens a linked rule's editor drawer |
| 1.11-rc | 2026-12-01 | Refresh churn: IA-020 note (an auto-refresh tick never cancels a panel's request in flight: that panel refreshes at the next tick; a 60 s client timeout bounds a stall; Refresh now fetches everything) |
| 1.12-rc | 2026-12-22 | #763: §4 adds the contact point list, new-contact-point and contact point URLs |
| 1.13-rc | 2026-12-22 | #764: §4 adds the Routing URL |
| 1.14-rc | 2026-12-22 | #792: §4 adds the alert history URL; IA-021 names the entries under Alerts, History first (owner) |
| 1.15-rc | 2026-12-26 | #877: IA-006 folders nest, up to five levels |
| 1.16-rc | 2026-12-26 | #879: IA-029 the areas Shared and Personal; IA-021 names them |
| 1.17-rc | 2026-12-26 | #877: IA-021 Boards is a tree of folders and boards |
| 1.18-rc | 2026-12-26 | #879 part B: IA-029 the areas in the sidebar, the mark of a personal board, Undo of a move |
| 1.19-rc | 2026-12-27 | IA-021 the sidebar's width: the edge, and whole names |
| 1.20-rc | 2026-12-28 | #60 part E: IA-029 the day sign-in is turned on, and the boards of somebody who left |
| 1.21-rc | 2026-12-28 | #877 part 2: IA-021 boards and folders can be dragged and filtered; IA-029 nothing private is shared without a press |
| 1.22-rc | 2026-12-28 | The sidebar's section Explore is Query, with PromQL and LogQL in place of Metrics and Logs (owner): IA-021, §3.1, and §4 their addresses, the first ones kept as redirects. Code, message ids, API and gate names keep `explore`, and "Explore" in the technical designs is this section |
| 1.23-rc | 2026-12-29 | #883: IA-021 on a phone the sidebar is a sheet |
| 1.24-rc | 2026-12-31 | IA-029 note: saved queries follow the areas |
| 1.25-rc | 2026-12-31 | §4 the addresses of the four pages of traces; §3.1 their items in the menu, once they can be used |
| 1.26-rc | 2026-12-31 | #877 parts 3 and 4: IA-016 the folders in a board's breadcrumb, and the button to move or copy it; IA-021 the tree opens beside the collapsed sidebar |
| 1.27-rc | 2026-12-31 | §3.1 TraceQL is in the menu |
| 1.28-rc | 2027-01-01 | §3.1 the switch between the query pages in the header |
| 1.29-rc | 2027-01-01 | #990: IA-029 what of a board's history is private: what was written in a person's Personal area, and no more; before, the history began at the move to Shared |
| 1.30-rc | 2027-01-01 | #990: IA-022 the address of the deleted boards |
| 1.31-rc | 2027-01-01 | #992: §4 the address of the audit log |
| 1.32-rc | 2027-01-02 | IA-021, §3.1: the Service map leaves Query for an entry of its own between Boards and Query (owner); the height of the boards can be changed |
| 1.33-rc | 2027-01-02 | IA-029 the audit log is outside the rule, and the product says so (ADR-0106) |
