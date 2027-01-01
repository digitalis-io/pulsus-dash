# 08 — Visual language

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.21-rc · 2027-01-01 |
| **Requirement area** | `VL` |
| **Source draft** | plans/08-visual-language.md (not tracked) |
| **Depends on** | [01a](01a-audiences-and-perspectives.md), [03](03-interaction-model.md), [05](05-visualisation-catalogue.md), [09](09-performance-contract.md), [T02](../technical/T02-vis-engine.md), [T08](../technical/T08-dom-component-kit.md) |
| **Mockups** | [mockups/README](../mockups/README.md) (tokens as used in mockups), [34-application-layout](../mockups/34-application-layout.svg), [01-landscape-map](../mockups/01-landscape-map.svg), [22-topology-3d](../mockups/22-topology-3d.svg), [16-gallery](../mockups/16-gallery.svg), [24-noc-wall-3d](../mockups/24-noc-wall-3d.svg), [19-estate-3d-landscape](../mockups/19-estate-3d-landscape.svg), [20-city-cluster-3d](../mockups/20-city-cluster-3d.svg), [21-floors-3d](../mockups/21-floors-3d.svg), [24-noc-wall-3d](../mockups/24-noc-wall-3d.svg) |

## 1. Purpose & scope

This document fixes the visual language shared by the GPU canvas and the DOM rooms: character,
colour, redundant state encoding, typography and number formatting, motion, layout and chrome,
iconography and glyphs, and the design-token pipeline. It is the source of the tokens that the
mockups use.

**Character: calm instrument, not a light show.** Think flight-deck glass cockpit meets a
well-designed strategy game: dark, precise; state colour and motion reserved for meaning. A healthy
estate should look almost monochrome; the panels of a board are lit instruments in vivid series
colours (VL-004). When something goes wrong, it should be impossible to miss
(see AUD-037 in [01a](01a-audiences-and-perspectives.md)).

**Space is 3D, signals are 2D.** The estate is a lit 3D world of plateaus and buildings (§10); signal
charts stay in the plane and precise. Both use the same tokens, and the 3D world keeps the calm-instrument
character: one light, fog, hairline grid, no decoration ([05](05-visualisation-catalogue.md) VIZ-077,
[15](15-estate-navigation.md) EST-064).

## 2. Definitions

| Term | Meaning |
|---|---|
| **Token** | A named design value (colour, space, type, motion) defined once in the token file |
| **Semantic state colour** | A colour reserved for one of the five health states |
| **Series palette** | The categorical colours for ordinary data series |
| **Deviation glow** | Additive bloom whose intensity is proportional to anomaly score |
| **Density mode** | Comfortable, Compact or Wall type and spacing scale |
| **Mark** | A GPU drawing primitive (line, area, point, cell, node, edge, glyph, text, box) |
| **Depth cue** | A 3D shading aid that carries no data and no hue: key + ambient lighting, depth fog, ground grid and contact shadows (§10) |
| **Beacon** | A vertical column of light marking the probable origin ⊕ in a 3D scene |

## 3. Colour

### 3.1 Tokens (dark theme)

| Token | Value | Token | Value |
|---|---|---|---|
| `canvas` | `#0E1014` | `surface-1` | `#15171C` |
| `surface-2` | `#1D2026` | `hairline` | `#FFFFFF` at 8% (`#FFFFFF14`) |
| `surface-hover` | `#262A31` | `sidebar` | `#121418` |
| `control` / `-hover` / `-pressed` | `#23272E` / `#2A2F37` / `#31363F` | `field` | `#111317` |
| `border-control` | `#FFFFFF29` | `border-field` | `#6A717C` |
| `highlight` | `#FFFFFF0F` | `shadow-ambient` / `shadow-key` | `#00000066` / `#0000008C` |
| `text` | `#E9EBEF` | `text-muted` | `#9AA1AC` |
| `accent` / `focus` | `#4D9BFF` | `accent-fill` / `accent-pressed` | `#2B68D6` / `#255CC0` |
| `text-on-accent` | `#F5F8FF` | `backdrop` | `#05060899` |
| `material-bar` | `#15171CE6` | `material-menu` | `#1E2127EB` |
| `ok` | `#2FB59A` (teal-green) | `watch` | `#D9C84A` (cool yellow) |
| `degraded` | `#E8923A` (amber) | `failing` | `#E0457B` (red-magenta) |
| `unknown` | `#6B7280` + hatch (hatched grey) | `surface-float` | `#15171CF0` (geomap overlay) |
| `failing-glow` | `#E0457B26` (a failing board panel's glow; state use only) | | |
| `ok-text` / `watch-text` | `#2FB59A` / `#D9C84A` (state text) | `degraded-text` / `failing-text` | `#E8923A` / `#EA4F83` (state text) |
| `unknown-text` | `#828998` (state text) | | |
| `chart-grid` | `#FFFFFF0F` (a line chart's value guides) | `chart-axis` | `#FFFFFF24` (the plot's bottom baseline) |
| `series-1`…`series-8` | `#00B0FF` `#E9AB00` `#35BE67` `#ED8EE8` `#00CAC9` `#FF8364` `#B695FE` `#ACAB3D` | | |

#### VL-001 — Dark-first themes, both designed
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC, Admin

The default theme MUST be dark, using the canvas and layered surface tokens above. From M-UI5, a
full light theme for daytime offices and printing MUST also be provided, designed with its own token
values rather than produced by inverting the dark theme.

*Acceptance:* A fresh session renders with `canvas` `#0E1014` and surfaces `#15171C` / `#1D2026`;
switching to light renders every surface, text, state and series token from the light token set, and
no light value is the arithmetic inverse of its dark value.

#### VL-002 — Neutral series palette with stable identity colours
**MUST** · M-UI1 · Platform, Engineer, SRE

Ordinary series MUST use the eight-hue vivid `series-1`…`series-8` palette, validated for
colour-vision-deficiency (CVD) distinguishability and equal perceived lightness. A series' colour
MUST be chosen by a stable hash of its identity, except that a series carrying a log-level label
(`level`, then `detected_level`) whose value is in Table 8-1a takes that row's colour, so the levels
of a log volume chart are always distinct and the same level has the same colour in every chart.
Otherwise the same pod has the same colour on every chart, but where another series of that chart has it: no two series of one chart MUST look alike by accident while
there are at most eight (five tiles of a stat, which has the five calm colours alone), and the one that clashes takes the next free colour. A person MAY give a series another of the eight in one panel; that goes
before its level and its hash there, and every other panel keeps the series' own.

*Acceptance:* The palette validator reports all eight hues within ±3 L* of each other and pairwise
distinguishable under deuteranopia, protanopia and tritanopia simulation; the same pod series has
the same colour in two different charts and after reload, unless a person chose one of them in its panel or another series there has it; up to eight series of a chart, and up to five tiles of a stat, have as many colours; an `error` series has `series-6` in a
stacked volume chart, in the same chart with the levels reordered or reduced, and in a line chart.

**Table 8-1a — Series colours of log levels** (label value, case-insensitive).

| Level values | Token |
|---|---|
| `error`, `err`, `critical`, `crit`, `fatal`, `alert`, `emergency` | `series-6` |
| `warn`, `warning` | `series-2` |
| `info`, `informational`, `notice` | `series-1` |
| `debug` | `series-5` |
| `trace` | `series-4` |
| `unknown` (no level) | `series-3` |

> **Rationale:** five levels hashed into eight colours collide in about 80 % of cases, so a log
> volume chart would often show two levels in one colour. The level colours are series hues, not
> state colours: state colours stay reserved for health (VL-003).

The `level-critical` … `level-unknown` tokens (#66 Part B) hold the table's hues in each theme, so a
level has one colour in the log stream's gutter and in a volume chart; `critical` shares the `error`
hue and is told apart by its glyph and name (VIZ-067).

#### VL-003 — State colours are reserved for health
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

The semantic state colours (`ok`, `watch`, `degraded`, `failing`, `unknown`) MUST be used only to
encode health state ([01a](01a-audiences-and-perspectives.md) §4.2) and MUST NOT be used for ordinary
series.

*Acceptance:* A lint of every visualisation spec and DOM stylesheet finds the state tokens only on
health encodings; the series palette contains none of them.

#### VL-004 — A problem's glow outshines the rest
**MUST** · M-UI2 · NOC, SRE, Platform, Engineer, Business

Deviation MUST be shown as an additive bloom whose intensity is proportional to the anomaly score.

**Lit marks** (owner decision 2026-12-22, replacing "the only effect"). A 2D panel's marks are lit
objects with depth: a bar, tile, arc, wedge, run or marker MAY carry light and shade in its own
colour, a track MAY be a groove, a pie MAY cast a soft shadow on its panel, and a mark that shows
the value now (a dial's arc and bead, a stat's newest point) MAY glow in its own colour. The light
changes how light or deep a colour is, never its hue, so a mark still matches its legend and its
state; it never tilts or foreshortens, so lengths, angles and areas stay true (VIZ-086; the pie's style `3d`,
which a person must choose, is the one exception, T22-001); and forced
colours draw every mark flat.

**A problem always outshines the rest.** On one panel, the glow or wash that shows a non-OK state MUST
be stronger than the same light on a mark that is OK or has no state, and never weaker for a worse
state. A healthy state timeline run has no glow and is quieter than an alert's.

DOM chrome MAY use only four hue-free elevation tokens
(`elevation.1`, `elevation.card`, `elevation.2` and `elevation.3`: a 1 px top highlight, a hairline
ring for cards, and neutral shadows), and only to show stacking order (controls, then cards and
board panels, then popovers and menus, then dialogs), and `elevation.state`, which only a failing
board panel takes: a ring and a glow in its state colour (`failing-glow`) that encode health
together with the panel's state tag and its glyph (VL-007), never decoration. A gauge's value arc
carries a halo in its colour and a faint wash of it inside the arc (T22-032): in a non-OK state
stronger with severity, with its glyph; otherwise at 70 % of a watch's. The cards a user picks a kind
from (the contact point editor's integrations) MAY be lit in the kind's series hue. The depth cues of §10 (lighting, fog, ground grid, contact shadows) are shading
in 3D scenes, not effects; they MUST NOT add hue or glow. A line chart's area fill
([ADR-0036](../adr/0036-line-spec-area.md)) is shading in the series' own hue, a gradient to
transparent at `opacity.chart-area` (0.18) shared by the series shown, not glow: it adds no hue,
encodes nothing and is dropped under forced colours and reduced transparency.

*Acceptance:* Two entities with anomaly scores 0.4 and 0.8 render glows whose measured intensity
ratio is 1 : 2 (±10%), in 2D and in 3D scenes; an entity with score 0 has no deviation glow; a
dial's halo is weakest for an OK value and strongest for a failing one, and a stat tile's wash under
`background` is stronger for a problem than for an OK; under forced colours no mark has a gradient,
glow or shadow; `ci:token-lint`'s `shadow-token` rule finds no drop shadow outside the
elevation tokens; only a board panel whose stat is failing shows `elevation.state`.

#### VL-005 — Victims and origin
**MUST** · M-UI3 · NOC, SRE, Platform, Engineer

Victims MUST be rendered desaturated with a dashed ring; the probable origin MUST be rendered at full
saturation with the ⊕ glyph ([01a](01a-audiences-and-perspectives.md) AUD-006). In 3D scenes the
victim's dashed ring MUST lie on the ground around its footprint, and the origin MUST additionally
carry a vertical light beacon in its state colour rising from its top face to above the tallest
building in view, visible from any heading.

*Acceptance:* As AUD-006; the victim fill saturation is ≤ 50% of the origin's; in the 3D infra city
the origin's beacon is visible after a 360° orbit at every heading, and each victim shows a dashed
ground ring.

#### VL-006 — Ramps
**MUST** · M-UI1 · Platform, Engineer, SRE

Sequential ramps (heatmaps) MUST be perceptually uniform (viridis/magma-like) and single-hue for
density. Diverging ramps (blue ↔ red) MUST be used only for deltas. A heatmap's counts MUST be placed
on the ramp on a log scale over the three decades below the largest count, smaller counts in the lowest
step: one bucket often holds most of the counts, and on a linear scale every other would share one step.

*Acceptance:* A heatmap of density uses a single-hue uniform ramp, and a count a tenth of the largest
is three steps below it; a diff (e.g. diff flame, A/B
delta) uses the diverging ramp; no non-delta visualisation uses the diverging ramp.

## 4. Shape and redundancy (accessibility)

State is always encoded twice: colour **and** glyph/ring style.

| State | Colour token | Glyph |
|---|---|---|
| OK | `ok` | ● |
| Watch | `watch` | ◐ |
| Degraded | `degraded` | ◉ |
| Failing | `failing` | ■ |
| Unknown | `unknown` + hatch | ○ |

| Ring style | Meaning |
|---|---|
| Solid | Normal / origin |
| Dashed | Victim |
| Pulsing (1 Hz, low amplitude) | Active, un-acknowledged alert |

#### VL-007 — State is always encoded twice
**MUST** · M-UI2 · NOC, SRE, Platform, Engineer, Business, Support, IC

Every health state MUST be encoded by both its colour token and its glyph from the table above, and
ring style MUST follow the ring table; Unknown MUST be hatched.

*Acceptance:* Rendered in greyscale, every state in the Atlas, breadcrumb, board tile, alert list and
NOC wall remains identifiable by glyph or ring alone.

#### VL-008 — CVD-safe palettes and wall high contrast
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

All palettes MUST pass deuteranopia, protanopia and tritanopia simulation. Wall mode MUST use a
high-contrast variant of the palette (from M-UI6).

*Acceptance:* The palette validator passes all three simulations for the state and series palettes in
both themes; the Wall variant achieves ≥ 7:1 contrast for text and ≥ 3:1 for state marks against
`canvas`.

#### VL-009 — Accessible contrast in both themes
**MUST** · M-UI6 · NOC, SRE, Platform, Engineer, Business, Support, IC, Admin

Text and interactive elements MUST meet WCAG 2.2 AA contrast in both themes, on the canvas and in the
rooms, verified by an accessibility audit.

Field boundaries (text fields, select triggers, unchecked boxes: `border-field`) MUST be at least
3:1 from the field fill and every surface beneath, from M-UI1 (#282).

A state colour rendered as text (a glyph, name or value) MUST use its state's text variant
(`<state>-text`), at least 4.5:1 on `surface-1` and `surface-2` in both themes; marks and fills keep
the state colour, at least 3:1 there (#284).

*Acceptance:* Automated contrast checks find no text below 4.5:1 (3:1 for large text) and no UI
component boundary below 3:1 in either theme; `unit:ui-token-contrast` finds every field boundary
at least 3:1 and every state text variant at least 4.5:1 on `surface-1` and `surface-2`; the M-UI6
AA audit passes.

## 5. Typography and numbers

| Use | Font | Notes |
|---|---|---|
| UI | Inter (variable); the platform UI face on Apple systems | Tabular numerals wherever numbers align |
| Data and code (logs, queries, labels) | JetBrains Mono | — |
| Sizes | 11 / 12 / 13 / 16 / 20 / 22 px | Compact scale (22 px: the page title); Wall is ×1.6 |

| Density mode | Use |
|---|---|
| Comfortable | Business, Support, first-time users |
| Compact | Default for engineers |
| Wall | ×1.6 type scale, for NOC walls |

#### VL-010 — Fonts
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC, Admin

UI text MUST use the platform UI face on Apple systems (macOS, iPadOS, iOS) and self-hosted Inter
elsewhere, with tabular numerals wherever numbers align; data and code (logs, queries, labels) MUST
use JetBrains Mono on every platform. Inter and JetBrains Mono MUST be self-hosted with the
application; the platform face is the system's own and is never fetched
([ADR-0035](../adr/0035-platform-ui-face.md)).

*Acceptance:* Every UI string renders in Inter, or on an Apple system in the platform face
(`-apple-system` first), and every log, query and label in JetBrains Mono; numeric columns align
digit for digit; no font is fetched from a third-party host.

#### VL-011 — Canvas text matches DOM text
**MUST** · M-UI0 · NOC, SRE, Platform, Engineer, Business, Support, IC

GPU text MUST use MSDF atlases of the same fonts, so canvas text and DOM text match exactly. Canvas
text is Inter and JetBrains Mono on every platform, also where the DOM uses the platform UI face
(VL-010).

*Acceptance:* The same string at the same size rendered on the canvas and in the DOM differs by
≤ 1 px in advance width and baseline position.

#### VL-012 — Numbers for humans
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Numbers MUST be formatted for humans with SI prefixes and units (e.g. `2.84 s`, `1.2k rps`,
`€38k/h`), and times as relative with absolute on hover (e.g. `since 12:22 (40 min)`).

*Acceptance:* A value of 2 843 ms renders `2.84 s`; 1 204 requests/s renders `1.2k rps`; 38 000 €/h
renders `€38k/h`; an onset 40 minutes ago at 12:22 renders `since 12:22 (40 min)` and hovering shows
the full absolute timestamp.

#### VL-013 — Density modes
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support

Comfortable and Compact density modes MUST be available, with Compact the default for engineers.
Wall mode (×1.6 type scale) MUST be available from M-UI6.

*Acceptance:* Switching density changes type size and spacing across canvas and DOM; a new Engineer
Perspective user starts in Compact; Wall mode renders 13 px body text at 20.8 px.

## 6. Motion

| Motion | Spec |
|---|---|
| Camera transitions | ≤ 250 ms, ease-out |
| Data crossfade on refresh | 150 ms |
| Active-alert ring pulse | 1 Hz, low amplitude |
| Traffic | Edge particles |
| Loading | No spinners on data; thin progress shimmer on the viewport edge only after 300 ms |
| Semantic-zoom flight (3D) | Continuous, each leg ≤ 250 ms, ease-out ([15](15-estate-navigation.md) EST-060) |
| Floating panel open / close / content change | 200 / 150 / 150 ms crossfade, ease-out; reduced motion: instant ([T25](../technical/T25-inspector-and-pivots.md#t25-013--look-and-motion)) |
| Popover, menu, listbox | Enter 150 ms, opacity and scale 0.98 → 1 from the trigger, ease-out; exit 100 ms opacity, ease-in |
| Tooltip | 100 ms opacity in and out |
| Modal dialog | Enter 200 ms, opacity and an 8 px rise, ease-out (overlay 200 ms fade); exit 150 ms opacity |
| Control state (colour, background) | 100 ms |
| `prefers-reduced-motion` | Instant cuts; particles replaced by static dashes with thickness; estate opens in its 2D equivalent ([15](15-estate-navigation.md) EST-063) |

#### VL-014 — Purposeful motion only
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Motion MUST be limited to the kinds in the table, with the durations and rates stated there; there
MUST be no bouncing and no decorative animation.

*Acceptance:* Frame captures show camera transitions ≤ 250 ms with ease-out, refresh crossfades of
150 ms ± 1 frame, alert rings pulsing at 1 Hz, floating panels opening in 200 ms and closing or
changing content in 150 ms with ease-out, popovers entering in 150 ms and leaving in 100 ms, modal
dialogs entering in 200 ms and leaving in 150 ms, and no other animation.

#### VL-015 — No spinners on data
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Data loading MUST be shown by progressive refinement (coarse data sharpens), never by a spinner. A
thin progress shimmer on the viewport edge MAY appear, and only once a load has taken > 300 ms.

*Acceptance:* With a 1 s server delay, the viewport shows cached or coarse data, no spinner, and a
shimmer appearing 300 ms after the request and disappearing when refined.

#### VL-016 — Reduced motion
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

With reduced motion, transitions MUST be instant cuts and traffic particles MUST be replaced by
static dashes whose thickness encodes traffic. Reduced motion is the user's Motion preference
(user menu, next to the theme): **Follow system** (the default) takes `prefers-reduced-motion`,
**Full** gives motion even when the system reports `reduce` (some remote desktops, kiosks and video
walls do), and **Reduced** reduces it whatever the system says. The preference is kept per user in
the browser and applies at once, without a reload.

*Acceptance:* With `prefers-reduced-motion: reduce`, a dive shows the final pose on the next frame;
Atlas edges show static dashes whose thickness increases with request rate; popovers and dialogs
appear and disappear on the next frame without animating; no element animates except the alert
ring, which is shown as a static double ring. With the system emulated as `reduce`, Motion Full
makes a board's refresh glide and Motion Reduced makes it cut.

## 7. Layout and chrome

| Token | Value |
|---|---|
| Sidebar width | 212 px expanded; 56 px collapsed (icon rail) |
| Page header height | 56 px |
| Page content padding | 12 px top; 20 px sides and bottom |
| Page title | 22 px bold |
| Board panel gap | 12 px |
| Board panel header | 36 px |
| Time Ribbon height (Space scenes) | 40 px |
| Base grid | 4 px |
| Viewport gutter (inside dense views: Lens strips, small multiples) | 8 px |
| Corner radius | 3 / 4 / 6 / 8 / 10 px, no capsules (tags / menu items, segments, chips, checkbox / buttons, segmented track, fields, tooltips, header controls / cards, board panels, popovers, menus, Inspector / dialogs) |
| Control insets | 2 px |
| Hairline border | 1 px at 8% contrast (`hairline`) |
| Threshold dash | 4 px on, 5 px off (`chart-dash`, `chart-dash-gap`) |

#### VL-017 — Application layout dimensions
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

The application layout ([02](02-information-architecture.md) IA-016) MUST use the sizes of the table
above: a 212 px sidebar that collapses to a 56 px icon rail, a 56 px page header with a 22 px bold
title, page content padding of 12 px at the top and 20 px at the sides and bottom, and 12 px gaps
between board panels, so boards stay dense. The sidebar is opaque
`sidebar`; the page header is the translucent `material-bar` where `backdrop-filter` is supported
and no reduced transparency or forced colours apply, otherwise opaque `surface-1`; both have a 1 px
`hairline` edge; the sidebar's top block is 56 px high, so its bottom
hairline continues the page header's. A long page title truncates with an ellipsis before any header
control moves or the page scrolls sideways. The time range trigger adds the absolute window of a
relative range (for example `12:03 – 13:03 GMT`) only when the viewport is at least 1520 px wide. In
Space scenes the Time Ribbon is 40 px and, like the minimap, translucent over the canvas.

Below 480 px (a phone) the page has the whole width: neither the sidebar nor its rail is beside it. A button at the
start of the page header opens the sidebar as a modal sheet from the left, 276 px wide and at most the window less 48 px,
over the dimmed page. It is closed at every load; choosing a page, Escape, a press beside it and its own button close it.
The state and the width chosen for the sidebar of a wide window MUST NOT change by it. The header is 88 px high there, in two lines: the menu's button,
the title and the star; then the time controls and the user menu. It has these two lines too where a wider window leaves the page as
little room beside the sidebar: below 480 px, or 620 px for a range that isn't a quick one. Such a range shows its start and its length where its two ends have no
room (below 848 px), and the button's name has all of it. No control of the header may be past the window's edge or over another. A board shows one panel a row there, over the whole width, in
reading order, each section's under its title, in View and Edit mode alike; each keeps its height within what suits a phone.
That is a way of showing: the stored layout MUST NOT change by it, and moving and resizing panels is not offered.

*Acceptance:* At 1440×900 the expanded sidebar is 212 px wide and 56 px when collapsed, the page
header is 56 px high with the sidebar's top block ending on the same line, the content padding is
12 px at the top and 20 px at the sides and bottom, the title is 22 px bold and board panels are
12 px apart; with the 212 px sidebar, a board with a long title shows it
truncated with an ellipsis and the page does not scroll sideways; the absolute window shows at
1520 px and not at 1519 px; in a Space scene the Ribbon is 40 px high and canvas content is visible
through it. At 390 px and 360 px every page starts with the menu closed and is no wider than the screen, no control of the
header lies over another, the focus stays in the open sheet and returns to its button, and a reload or a change of the window's
width moves nothing in between.

#### VL-018 — Floating, dockable panels
**MUST** · M-UI2 · SRE, Platform, Engineer

The Inspector, AI dock and query editor MUST be floating panels that users can dock and arrange, like
an IDE; the arrangement MUST persist per user.

*Acceptance:* Docking the Inspector left and floating the query editor persists after reload.

#### VL-019 — Layout grid
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC, Admin

Layout MUST use the 4 px base grid, 8 px viewport gutters inside dense views, 12 px gaps between
board panels (VL-017), the radius scale of §7 (3, 4, 6, 8 and 10 px, no capsules; 6 px in canvas),
2 px insets inside controls and 1 px hairline borders at 8% contrast, in canvas and DOM alike.

*Acceptance:* A layout audit of the Atlas, a Board and each room finds every position and size a
multiple of 4 px (control insets 2 px), gutters of 8 px inside dense views and 12 px between board
panels, radii from the §7 scale (no capsule) and borders of 1 px `hairline`.

#### VL-029 — Quiet scroll bars
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC, Admin

Every area that scrolls MUST have the same scroll bar: 9 px wide, without arrow buttons and on a clear
track, with a rounded 3 px thumb (`border-field`) that shows only while the pointer is over the area
or the focus is in it, and 5 px of `text-muted` while the pointer is on the thumb. The bar's room MUST
be kept while the thumb is hidden, so nothing moves as it comes and goes; the page keeps it on a short
page too. In a list of rows, the last rows SHOULD fade while there are more below, and MUST NOT when the
list is at its end. Under increased contrast the thumb MUST always show; touch devices and forced colours
MUST keep the system's own bar, and engines that cannot draw this one use their thin bar in the
same colours. A list that scrolls by itself ([T26-065](../technical/T26-log-panel.md)) draws the same thumb. A short
list within one that has a bar MAY have none, if its last rows fade while there are more: two bars side by side say less than one.

*Acceptance:* With scroll bars that take room, the table beside a chart has the same column widths at rest
and under the pointer, its thumb is drawn only under the pointer or with the focus in it, and its last rows
fade until it is scrolled to its end; no style sheet but the shared one styles a scroll bar.

#### VL-030 — A colour for each kind of thing in a query
**MUST** · M-UI1 · Engineer, SRE

A metric, a label, a value and a function MUST each have one colour on the PromQL page: in its list, in what is chosen there and in
the query's text (`query-metric`, `query-label`, `query-value`, `query-function`). The type of a metric MUST show as a shape in a colour of its own: a counter has the metric's, a gauge
and a histogram `query-gauge` and `query-histogram`. A chosen row MUST be filled with the colour of its kind under `query-on`. Colour is never alone: lists have titles, chosen
rows a mark, icons a name.

*Acceptance:* In both themes each of the four colours reaches 4.5:1 as text on `surface-1`, `surface-2`, `code-surface` and the head of its list, and `query-on` 4.5:1 on
each of the six; icons reach 3:1. With forced colours cards have a border and chosen rows the system's highlight.

## 8. Iconography and glyphs

The icon set is single-weight line. The glyph language is fixed across the product:

| Glyph | Meaning |
|---|---|
| ◆ | Deploy |
| ⚙ | Config change |
| ⚑ | Feature flag |
| ⚠ | Alert |
| ⊕ | Probable origin |
| ✚ | Investigation |
| ✦ | AI |
| ⟶ | Pivot |

State glyphs are in §4.

#### VL-020 — Fixed glyph language
**MUST** · M-UI1 · NOC, SRE, Platform, Engineer, Business, Support, IC

Each glyph in the table MUST mean only its listed meaning everywhere in the product, and icons MUST
come from one single-weight line set.

*Acceptance:* A review of every surface finds each glyph used only for its listed meaning and no icon
from another set.

## 9. Design-system deliverables

#### VL-021 — One token source for canvas and DOM
**MUST** · M-UI0 · Platform, Engineer

Colour, space, type and motion tokens MUST be defined once in a single token file, from which the
CSS custom properties and TS constants of the web application and the Rust constants of the chart
engine are generated ([ADR-0014](../adr/0014-typescript-react-web-client.md) §6).

*Acceptance:* Changing `accent` in the token file and rebuilding changes the focus colour on the
canvas and in every room; a CI check fails if a hard-coded colour appears outside the generated
outputs.

#### VL-022 — Component and mark libraries share the tokens
**MUST** · M-UI1 · Platform, Engineer

The DOM rooms MUST use one component library ([T08](../technical/T08-dom-component-kit.md)), and the
GPU renderer MUST use a mark library (line, area, point, cell, node, edge, glyph, text;
[T02](../technical/T02-vis-engine.md)); both MUST consume only the generated tokens.

*Acceptance:* Every room is built from the component kit and every visualisation from the mark
library, and neither defines a colour, size or duration outside the token outputs.

## 10. 3D scenes

The 3D world is drawn with a deliberately small set of depth cues, so that it reads as a precise
instrument, not a game skin. Mockups: [19-estate-3d-landscape](../mockups/19-estate-3d-landscape.svg),
[20-city-cluster-3d](../mockups/20-city-cluster-3d.svg), [24-noc-wall-3d](../mockups/24-noc-wall-3d.svg).

| Token | Value (dark theme) |
|---|---|
| `ground` | `canvas` (`#0B0D10`) |
| `ground-grid` | `hairline` (`#FFFFFF14`) |
| `fog` | `canvas`, linear from 55 % to 100 % of the far plane, maximum 70 % |
| `light-key` | One directional light, elevation 55°, azimuth 45° left of the camera heading |
| `light-ambient` | 45 % of key intensity |
| `face-top` / `face-side-lit` / `face-side-shade` | 100 % / 80 % / 62 % of the mark's colour luminance |
| `entity-neutral` | `#3A4048` (healthy building or plateau face) |
| `contact-shadow` | `#000000` at 35 %, radius 0.25 × footprint |

#### VL-023 — One key light and ambient
**MUST** · M-UI3 · NOC, SRE, Platform, Engineer

3D scenes MUST be lit by one directional key light plus ambient, with the light direction fixed
relative to the camera heading (`light-key`) so that the lit side is always on the same side of the
screen. Top faces MUST be the lightest and side faces darker per the `face-*` tokens. Shading MUST
change luminance only, never hue, so a state colour stays identifiable on every face.

*Acceptance:* Given a building of each state, when rendered, then top, lit-side and shaded-side
luminances are 100 % / 80 % / 62 % (±3 %) of the token, the hue angle of every face is within 2° of
the token, and every face passes the VL-008 CVD simulation against its neighbours.

#### VL-024 — Depth fog toward the horizon
**MUST** · M-UI3 · NOC, SRE, Platform, Engineer

3D scenes MUST blend distant geometry toward `canvas` with the `fog` token, so that depth reads and
the horizon dissolves. Fog MUST NOT apply to the focused, selected or origin entity, to beacons, to
labels, or to any entity in a non-OK state beyond the point where its state mark keeps ≥ 3:1 contrast
against `canvas`.

*Acceptance:* At the far plane a healthy building is blended 70 % toward `canvas`; a failing
building at the same distance keeps ≥ 3:1 contrast; the origin beacon and all labels are unfogged.

#### VL-025 — Ground plane and hairline grid
**MUST** · M-UI3 · NOC, SRE, Platform, Engineer

3D estate scenes MUST draw a ground plane in `ground` with a grid of `ground-grid` hairlines whose
spacing follows the current level (coarser at L0, finer at L3) and which fades with distance under the
fog.

*Acceptance:* The grid lines are 1 px `hairline` at every level; their world spacing changes when the
altitude ladder changes rung; no grid line is drawn beyond the fog's 70 % point.

#### VL-026 — Contact shadows only
**MUST** · M-UI3 · NOC, SRE, Platform, Engineer

Each 3D mark standing on a surface MUST have a soft contact shadow (`contact-shadow`) directly
beneath it. Cast shadows, ambient-occlusion halos and reflections MUST NOT be drawn.

*Acceptance:* A frame capture shows a shadow of radius 0.25 × footprint under every building and none
projected onto neighbouring buildings.

#### VL-027 — 3D restraint
**MUST** · M-UI3 · NOC, SRE, Platform, Engineer, Business

3D scenes MUST NOT use skyboxes, textures (including on imported models), reflections, lens flare,
depth of field, film grain or decorative particles; traffic particles on edges are data and allowed.
Healthy entities MUST be drawn in `entity-neutral` grey, so that a healthy estate is near-monochrome
and state colour appears only where state is not OK. The deviation glow (VL-004), beacon (VL-005)
and traffic particles are the only luminous elements.

*Acceptance:* A lint of the scene spec rejects any texture, skybox or post-effect other than the
deviation glow; a frame capture of a healthy estate contains no pixel whose hue matches a non-OK
state token outside labels and glyphs.

#### VL-028 — 3D shares the 2D tokens
**MUST** · M-UI3 · Platform, Engineer

3D scenes and 3D signal views MUST take every colour, type and motion value from the same generated
tokens as 2D (VL-021), including the 3D tokens above, in both themes; the light theme MUST define its
own 3D token values.

*Acceptance:* Changing `failing` in the token file changes building faces, beacons and 2D state marks
alike; the light theme renders the 3D world with its own `ground`, `fog` and `entity-neutral` values.

## 11. Requirements summary

| ID | Title | Priority | Milestone |
|---|---|---|---|
| VL-001 | Dark-first themes, both designed | MUST | M-UI1 |
| VL-002 | Neutral series palette with stable identity colours | MUST | M-UI1 |
| VL-003 | State colours are reserved for health | MUST | M-UI1 |
| VL-004 | A problem's glow outshines the rest | MUST | M-UI2 |
| VL-005 | Victims and origin | MUST | M-UI3 |
| VL-006 | Ramps | MUST | M-UI1 |
| VL-007 | State is always encoded twice | MUST | M-UI2 |
| VL-008 | CVD-safe palettes and wall high contrast | MUST | M-UI1 |
| VL-009 | Accessible contrast in both themes | MUST | M-UI6 |
| VL-010 | Fonts | MUST | M-UI1 |
| VL-011 | Canvas text matches DOM text | MUST | M-UI0 |
| VL-012 | Numbers for humans | MUST | M-UI1 |
| VL-013 | Density modes | MUST | M-UI1 |
| VL-014 | Purposeful motion only | MUST | M-UI1 |
| VL-015 | No spinners on data | MUST | M-UI1 |
| VL-016 | Reduced motion | MUST | M-UI1 |
| VL-017 | Application layout dimensions | MUST | M-UI1 |
| VL-018 | Floating, dockable panels | MUST | M-UI2 |
| VL-019 | Layout grid | MUST | M-UI1 |
| VL-020 | Fixed glyph language | MUST | M-UI1 |
| VL-021 | One token source for canvas and DOM | MUST | M-UI0 |
| VL-022 | Component and mark libraries share the tokens | MUST | M-UI1 |
| VL-023 | One key light and ambient | MUST | M-UI3 |
| VL-024 | Depth fog toward the horizon | MUST | M-UI3 |
| VL-025 | Ground plane and hairline grid | MUST | M-UI3 |
| VL-026 | Contact shadows only | MUST | M-UI3 |
| VL-027 | 3D restraint | MUST | M-UI3 |
| VL-028 | 3D shares the 2D tokens | MUST | M-UI3 |
| VL-029 | Quiet scroll bars | MUST | M-UI1 |
| VL-030 | A colour for each kind of thing in a query | MUST | M-UI1 |

## 12. Resolved during formalisation

1. **Five states, four glyphs.** The draft listed four state glyphs (● ◐ ◉ ○) for five states, and
   [01a](01a-audiences-and-perspectives.md) showed both Degraded and Failing as ●, so the two were
   distinguishable by colour only, which breaks "state is always encoded twice". Resolved: OK ●,
   Watch ◐, Degraded ◉, Failing ■, Unknown ○ hatched. The mockup conventions should adopt ■.
2. **Pulsing ring vs `prefers-reduced-motion`.** The alert pulse is kept in normal motion and
   replaced by a static double ring under reduced motion.
3. **Hex values.** The draft named state colours only by hue; the hex values used in the mockup
   conventions are adopted as the normative dark-theme tokens.
4. **Type sizes.** The 11/12/13/16/20 px scale from the mockup conventions is adopted; Wall applies
   ×1.6.
5. **Accessibility level.** The draft required CVD simulation but no contrast level; the roadmap's
   M-UI6 "a11y AA audit" is formalised as WCAG 2.2 AA (VL-009), and the Wall variant as ≥ 7:1 text
   contrast.
6. **Fonts hosting.** Self-hosting is required (VL-010) to support air-gapped deployments
   ([11](11-enterprise.md)).
7. **Light theme values.** The draft requires a designed light theme but gives no values; the
   light token set is to be delivered with the token file (VL-021) and is open design work.
8. **3D-first estate (1.0-rc2).** The owner's brief is a GPU-rendered 3D estate. The 3D visual
   language (§10, VL-023 to VL-028) adds lighting, fog, a ground grid and contact shadows as
   hue-free depth cues; VL-004 now states that these are not "effects". VL-005 adds the origin
   beacon and the victim ground ring. The draft's "SSAO-lite" is not adopted (VL-026).
9. **Hybrid principle (1.0-rc2).** Space is 3D, signals are 2D, both from one token source (§1,
   VL-028).
10. **Application layout (1.1-rc, D9).** The 32 px top bar and the 40 px Time Ribbon on every page were
    sized for chrome floating over one full-screen canvas. Under the conventional layout of
    [ADR-0014](../adr/0014-typescript-react-web-client.md) §10 the sidebar and header are opaque and
    sized for legibility (VL-017, revised in place); translucency stays only for the Ribbon and
    minimap over Space scenes.
11. **Visual refresh (1.6-rc, owner request 2026-11-27, #282).** A Mac-like finish: §3.1's chrome
    tokens, hue-free elevation for DOM chrome only (VL-004), translucent materials for the header and
    floating surfaces with opaque fallbacks (VL-017), the radius scale and control insets (VL-019),
    the platform UI face on Apple systems (VL-010, [ADR-0035](../adr/0035-platform-ui-face.md)),
    canvas text staying Inter (VL-011), popover and dialog motion (VL-014, VL-016), and field
    boundaries at 3:1 (VL-009). State-colour text below 4.5:1 on the surfaces predated the refresh;
    resolution 13 closes it.
12. **Second direction (1.7-rc, owner, 2026-11-27, #282 Part 2).** The owner asked for small radii
    and dense spacing, with boldness from depth: radii 3/4/6/8/10 px with no capsules (VL-019), a
    212 px sidebar, 12/20/20 px content padding, 12 px panel gaps and a 22 px bold title (VL-017),
    the card elevation and, for a failing board panel only, the state elevation's ring and glow
    (VL-004). Tags and chips are tinted with their token colour at a token opacity; their labels stay
    `text`, because state-coloured text on a tint falls below 4.5:1 (VL-009).
13. **State text (1.9-rc, #284).** Light `watch` and `unknown`, dark `unknown` and `failing`, and
    light `ok` and `degraded` on `surface-2` fell below 4.5:1 as text, and the surfaces cannot move
    far enough. Each state gains a text variant (`<state>-text`), tuned in lightness only at the
    state's hue, used wherever a state colour renders as text; marks and fills keep the state
    colours (VL-009).
14. **Lit panels (1.13-rc, owner decision 2026-12-22).** The owner found the flat, desaturated panels
    dull and asked for one look on every panel: vivid series colours (VL-002, 2026-12-21), and lit
    marks with depth. VL-004 no longer forbids every effect but the deviation glow; it keeps what the
    rule was for: colour keeps its meaning, a problem is always the brightest thing on its panel, and
    no 2D mark is tilted or foreshortened. The 3D scenes keep their restraint (VL-027).

## 13. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-18 | Promoted from plans/ draft |
| 1.0-rc2 | 2026-11-18 | 3D-first estate per owner brief: §1 hybrid principle; definitions; VL-004 and VL-005 edited in place; motion table rows; new §10 3D scenes (VL-023 to VL-028); later sections renumbered §11–§13 |
| 1.1-rc | 2026-11-19 | Decisions D7–D9 (roadmap Q13): §7 layout tokens for the sidebar, page header, content padding and board panel gap; VL-017 revised in place (application layout dimensions); VL-019 adds the 16 px board panel gap; VL-021 generates CSS, TS and Rust token outputs; resolution 10 |
| 1.2-rc | 2026-11-20 | #57, owner-approved shell (2026-11-19): VL-017 adds the 56 px sidebar top block aligned with the header, title truncation before any header control moves, and the time trigger's absolute window from 1520 px |
| 1.3-rc | 2026-11-20 | #58, owner decision 2026-11-20: VL-002 gives log-level series the fixed colours of the new Table 8-1a (error `series-6`, warn `series-2`, info `series-1`, debug `series-5`, trace `series-4`; key hash for everything else); acceptance extended |
| 1.4-rc | 2026-11-23 | #66 Part B: Table 8-1a adds `unknown` → `series-3`; the `level-*` tokens hold the table's hues (Q2) |
| 1.5-rc | 2026-11-25 | #164 ([T25](../technical/T25-inspector-and-pivots.md)): §6 motion row for floating panels (open / close / content change 200 / 150 / 150 ms, ease-out; reduced motion instant); VL-014's acceptance adds floating panels |
| 1.6-rc | 2026-11-27 | #282 Part 1, resolution 11: §3.1 to the refreshed chrome tokens; VL-001 acceptance `#0E1014` / `#15171C` / `#1D2026`; VL-004 allows the three elevation tokens in DOM chrome; VL-009 field boundaries ≥ 3:1; VL-010 platform UI face on Apple systems; VL-011 canvas text Inter everywhere; §6 and VL-014 popover, tooltip, dialog and control motion; VL-016 popovers and dialogs; VL-017 `material-bar` header, opaque `sidebar`; §7 and VL-019 radius scale and 2 px control insets |
| 1.7-rc | 2026-11-27 | #282 Part 2a, resolution 12: §3.1 adds `failing-glow`; VL-004 four hue-free elevation tokens (1, card, 2, 3) and `elevation.state` for a failing board panel only; VL-017 212 px sidebar, 12/20/20 px content padding, 12 px panel gaps, 22 px bold title, "boards stay dense", acceptance to match; VL-019 radii 3/4/6/8/10 px, no capsules, 12 px panel gaps; §5 sizes add 22; §7 table |
| 1.8-rc | 2026-11-27 | #282 Part 2b ([ADR-0036](../adr/0036-line-spec-area.md)): §3.1 `chart-grid` and `chart-axis`; VL-004 note: a line chart's area fill is shading in the series hue, not glow; §7 threshold dash 4/5 |
| 1.9-rc | 2026-11-28 | #284, resolution 13: §3.1 adds the state text tokens; VL-009 state text at 4.5:1 on `surface-1` and `surface-2` through `<state>-text` |
| 1.10-rc | 2026-11-30 | VL-016: the Motion preference (Follow system, Full, Reduced) decides reduced motion over `prefers-reduced-motion`; acceptance adds the refresh glide under Full and Reduced |
| 1.11-rc | 2026-12-03 | VL-004: a non-OK gauge's value arc carries a halo (and a faint wash inside the arc) in its state colour, stronger with severity, a health encoding with its glyph (T22-032) |
| 1.12-rc | 2026-12-21 | VL-002, owner request 2026-12-21: the series palette is vivid instead of desaturated, in both themes; the hues keep their order and the log-level mapping, stay within ±3 L* and are better separated than before; the `level-*` tokens follow |
| 1.13-rc | 2026-12-22 | Owner decision 2026-12-22, resolution 14: VL-004 (retitled) allows lit marks with depth in 2D panels, a problem's glow always the strongest; VL-006 places heatmap counts on a log scale over three decades; §1 follows |
| 1.14-rc | 2026-12-27 | Owner decision 2026-12-27: VL-004 names the pie's chosen style `3d` as the one tilted mark in a 2D panel (T22-001) |
| 1.15-rc | 2026-12-28 | #888: VL-002 a person may give a series another series colour, in one panel only |
| 1.16-rc | 2026-12-28 | #888, owner decision 2026-12-28: VL-002 no two series of one chart look alike by accident while there are at most eight |
| 1.17-rc | 2026-12-29 | #883: VL-017 below 480 px the sidebar is a sheet over the page, and the header has two lines |
| 1.18-rc | 2026-12-29 | #883: VL-017 a board on a phone is one panel a row |
| 1.19-rc | 2026-12-30 | VL-029 a short list within one that has a scroll bar may have none; tooltips are a plain surface (T08 §4.2) |
| 1.20-rc | 2026-12-30 | New VL-030: metric, label, value and function each have one colour in the lists and the text of the PromQL page |
| 1.21-rc | 2027-01-01 | VL-017 the page header has two lines wherever the page has no more room beside the sidebar |
