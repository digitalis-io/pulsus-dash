# Client application

The web client in `client/`: TypeScript, React and Vite
([ADR-0014](../../designs/adr/0014-typescript-react-web-client.md)), routing on React Router in
data mode ([ADR-0017](../../designs/adr/0017-react-router.md)), accessible components from React Aria
Components, server state in TanStack Query. This page covers the application shell of milestone
M-UI1 (roadmap step 1, issue #57): layout, routes, the time Context, themes and tokens, and the
checks that guard them, and the board list and board page (roadmap step 5, issue #61; how to use
them is in [Boards](../user/boards.md)). Charts (roadmap step 2, issue #58) are in
[Charts](charts.md); the Explore metrics data and rules (issue #63) and the Query › LogQL page
(issue #66 Part C: `src/state/logsParams.ts`, `src/explore/useLogqlModules.ts`, `stepWidth.ts`,
`useLogsVolume.ts`, `logsRun.ts`, `src/explore/logs/`, and `LogsMetricCard`
and `logs/` of `src/pages/explore/`) in [The log page](log-page.md) and [Query](explore.md#logs-page); the log buffer,
pager and virtualised log list `src/logs/` (issue #66 Part B) in [Log stream](logs.md). Build and CI
are in [Build, test and CI](../development/build-and-ci.md); dependencies in
[JavaScript supply chain](supply-chain.md). The geomap's data layer (issue #231: location
resolution, the bundled basemap and gazetteer, their validation and loading, `src/vis/geo/`) is in
[Geomap data](geomap.md). A line's and stat's field defaults and overrides (issue #421, board spec
v31: `src/vis/fields.ts`, `src/vis/regexVm.ts`, `src/boards/fields.ts`, `src/boards/panelFields.ts`)
are in [Field configuration](fields.md). A line's tooltip mode and sort (issue #583, board spec v32,
T27-016: `src/vis/tooltip.ts`, `sortedRows` and `singleRow` in `src/charts/chartText.ts`, `nearestRow`
in `src/engine/canvas2d/pick.ts`) are in [Charts](charts.md#tooltip-mode-and-sort-t27-016). Alerts › Rules (its filters: issue #529), the standalone rule
editor and Explore's Create alert (issue #528 Part A: `src/alerts/`, `src/pages/alerts/`) are in
[Alerts](alerts.md).

## Run

```sh
make engine-wasm     # once, from the repository root: the chart engine (engine web image)
cd client
npm ci
npm run dev          # http://localhost:5173, stub API, no backend needed
npm run build && npm run preview   # the production build on http://localhost:4173, production headers
```

`make client-dev` (from the repository root) builds the engine and starts the dev server in one
step. The GPU chart engine is the default renderer
([ADR-0031](../../designs/adr/0031-gpu-engine-default-renderer.md),
[Chart engine](engine.md#choosing-an-engine)), so every build and dev server includes it: without
`client/src/engine/wasm/gen/`, `npm run build` (`vite build`) and `npm run dev` (`vite`) exit
non-zero with

```text
the chart engine is not built (src/engine/wasm/gen/ is missing): run make engine-wasm first
```

(`gen-probe/` and `make engine-wasm-probe` with `VITE_ENGINE_PROBE=1`). There is no opt-out; only
the unit tests (`npm test`, through `vitest.config.ts`) run without the engine; setting `VITEST` does not change that. Rebuild it with `make engine-wasm` after
changing `engine/`.

`npm run preview` serves an `/asset-manifest.json` it computes from the `dist/` it serves (every
file's SHA-384 and size, as the BFF's manifest without the compressed variants,
`config/previewManifest.ts`), so the engine's integrity check runs and the engine loads there too.
That manifest is computed by the server it describes, so the preview is for this machine only: with
`--host`, or `preview.host` set to anything but `localhost`, `::1` or an address in 127.0.0.0/8, it
refuses to start with "the preview server computes its own asset manifest and is for this machine
only: …; serve the client through the BFF (make build) instead". The BFF's signed manifest
([ADR-0016](../../designs/adr/0016-asset-integrity-verified-by-bff.md)) is the only deployment
path. The dev server serves no manifest and fetches the wasm without an integrity check.

In production the BFF serves the client: `make build` embeds an `http`-mode build in the binary
([Serving the client](../server/README.md#serving-the-client)). To develop against a running BFF,
start it with `serve --api-only` (or a full build) and run `VITE_API_MODE=http npm run dev` with
`PULSUS_DASH_DEV_BFF` pointing at it; About then shows the server version.

| Variable              | Read by                                          | Values                                                  | Default                 |
| --------------------- | ------------------------------------------------ | ------------------------------------------------------- | ----------------------- |
| `VITE_API_MODE`       | the client at build and dev time (`createApi()`) | `stub` (in-repo seeded data) or `http` (the BFF client) | `stub`                  |
| `PULSUS_DASH_DEV_BFF` | `vite.config.ts` (dev server only)               | base URL the dev server proxies `/api` and `/auth` to   | `http://localhost:8080` |
| `VITE_GIT_SHA`        | the About dialog                                 | commit SHA (CI sets it); shown as 12 characters         | `dev`                   |
| `VITE_ENGINE`         | the client at build and dev time (`select.ts`)   | `canvas2d` forces Canvas 2D (the engine is still built in); any other value, or none, the engine; the URL's `?engine=` beats it | unset (the engine) |

The proxy target is never logged. In `http` mode the client is `HttpApi` (below).

## Layout (D9, IA-016, IA-021, VL-017)

The shell follows the owner-approved layout of [mockup 35](../../designs/mockups/35-application-shell.svg).
Sizes come from the tokens, at a 1440 × 900 reference:

| Element | Behaviour |
|---|---|
| Skip link | First tab stop, "Skip to main content"; moves focus to `<main id="main">` |
| Sidebar, 212 px (56 px collapsed) | Full height. Top block 56 px, its bottom hairline continuing the header's: product mark (link to Boards) and the org and tenant block. With two or more tenant bindings the tenant name is a menu button (`Switch tenant, current: <name>`) listing the bindings; choosing one opens that tenant's Boards with the current time range (push). With one binding the block is static text. Collapsed: the mark, and a 32 px org-initial menu button named "`<initial>`, switch tenant, current: `<name>`", so its name starts with the letter it shows (with a blank org name it is "Switch tenant, current: `<name>`"), when there are two or more bindings |
| Sidebar navigation (`nav` "Main") | Boards, with its [tree of folders and boards](boards.md#the-tree-in-the-menu-877), which opens beside the collapsed sidebar; the Service map, without a heading; Query with PromQL, LogQL and TraceQL; Starred (the user's starred boards, from the BFF, in title order, empty text "No starred boards", "Could not load starred boards" on failure); Recent (the last five boards the user opened, from the BFF, newest first, empty text "No recent boards", "Could not load recent boards" on failure). Both are per user, the same in every browser and tenant (IA-021), and refetch on every return to the tab. Collapsed: icon links with tooltips; Starred and Recent hidden. The current page is marked with `aria-current="page"` (on a board page the board’s row in the tree, or Boards while that row does not show). Links carry the current `from`, `to` and `refresh`, and preload their page on hover and focus |
| Sidebar footer | Admin (administrators only); the data-source line "Data source: `<tenant slug>` · `<state>`" for the current tenant (expanded sidebar only, IA-021; nothing when the tenant has no data-source state): the result of the data-source check, "Connected", "Unreachable", "Not authorised" or "Error", and "Not checked" while it is pending or when it fails (`useQuery` key `['datasource', tenant]`, reused for 60 s, no retry); and "Collapse sidebar" / "Expand sidebar" (`aria-expanded`). There is no keyboard shortcut for the toggle: `[` is the window-step key (INT-032). The state persists in `localStorage` |
| Page header, 56 px | Left: a breadcrumb (`Boards` and the board's folders, links, on a board, `Query` text on the query pages, `Traces`, a link, on one trace and on two, none on the service map, which is an entry of its own, and elsewhere), the page title `<h1>` (22 px bold; truncates with an ellipsis, full title in `title`), and on a board the "Star board" toggle. Right, in this order: the time range group (the 15m, 1h, 6h, 24h and 7d presets from 1280 px wide, then the trigger), refresh split control, user menu. On a phone it has two lines, 88 px: the menu's button, the title and the star; then the time controls and the user menu. So it has where the page has less than 480 px beside the sidebar, or 620 px with a range that isn't a quick one (`data-header` on the column, set by `AppShell`, `useStep`); below 848 px such a range shows its start and length. No command palette entry until the palette exists |
| Page body | Scrolls; 12 px padding above, 20 px at the sides and below (#282 Part 2a) |

**On a phone** (below 480 px, `usePhone`; #883) the page has the whole width, and the sidebar is a sheet (`PhoneMenu`): "Open menu" in
the header opens the modal dialog "Menu" with the same `Sidebar` in it, always whole. Its "Close menu" button, Escape, a press beside
it and choosing a page close it; an address that the page only replaces (its time, its variables) does not. The focus returns to the
button. It is closed at every load, and neither reads nor writes the stored state and width. The sidebar beside the page is hidden, not
unmounted, when a window gets narrow, and a sheet with a dialog over it stays when a phone is turned, so nothing typed is lost.
Phone rules in style sheets use `@media (width < 480px)`. The board list, the rules and the contact points show fewer columns there.

The grid is `var(--size-sidebar) minmax(0, 1fr)`, so the content column shrinks instead of
overflowing; the title is the element that gives way.

**Header controls.** The time range trigger shows the range ("Last 1 hour", an absolute range, or
"`<from>` to `<to>`") and, for a relative range at a viewport of at least 1520 px, the absolute
window in mono ("12:03 – 13:03 GMT"). The refresh control is a group "Refresh" of "Refresh now" and
an interval menu button named "Auto-refresh interval: `<label>`" that shows the interval (`Off`,
`10s`, `30s`, `1m`, `5m`, `15m`) and a live dot when it is not off; choosing an interval replaces
the history entry. The user menu's avatar shows the initials; the button's name is
"`<initials>`, user menu: `<name>`", so it starts with what is visible (WCAG 2.5.3, label in name).
The menu it opens is labelled by the button, so it has the same name. If the name has no initials,
both are named "User menu: `<name>`". The menu shows name, email and role, then the theme section (Dark, Light, System), "About Pulsus Dash" (version, build, the line
"Server version `<version>`" when the session has a server, and the licence) and, with sign-in on
(`session.canSignOut`), "Change password…", "Sign out" and "Sign out everywhere". A sign-out with unsaved changes on the page asks
first. Once the server has confirmed it the page is left for a new document ([Sign-in](sign-in.md#signing-out)); if it fails,
the page stays as it was and an alert ("Could not sign
out. You are still signed in.") offers Retry (focused) and Dismiss (focus returns to the user menu).

**Pages.** Boards lists the organisation's boards in a table with New board, Rename and Delete; a
board shows its panels in View or Edit mode and records itself in Recent; an unknown board shows
"Board not found" and "Back to boards" (both: [Boards](#boards) below). Query › PromQL
and Logs show the Context summary and an empty state. Admin shows the "Data sources" and "Identity"
cards. The Not found page has no shell. A page for another role says which one it needs (`pages/Needs.tsx`). The Context summary reads "Showing `<window>`
(`<zone>`)" in mono and uses the same `useTimeContext()` as the header, so both always show the same
window (IA-002).

## Routes (ADR-0017)

`src/app/router.tsx` builds code-based route objects (`createRoutes(deps)`) for
`createBrowserRouter` (tests: `createMemoryRouter`). Dependencies (API, query client, clock, time
zone) are passed by closure.

| Path                                                                          | Loader / component                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                                                                           | Loads the session, then `replace()`s to `/t/<defaultTenant>/boards?from=now-1h&to=now&refresh=off`                                                                                                                            |
| `/t/:tenant`                                                                  | `AppShell`. Loader: the session; a tenant the user has no binding for → 404 (standalone Not found); a non-canonical search → `replace()` to the canonical one                                                                 |
| `/t/:tenant` (index)                                                          | `replace()` to `/t/:tenant/boards`, keeping the (canonical) search                                                                                                                                                            |
| `/t/:tenant/boards`, `board/:uid`, `query/promql`, `query/logql`, `admin` | Lazy pages; `TimeRangeDialog` is lazy too                                                                                                                                                                                     |
| `/t/:tenant/board/:uid/history/*` | Lazy `HistoryPages`: [the history of a board](boards.md#the-history-of-a-board-990-srf-023) |
| `/t/:tenant/query/promql` (loader)                                         | A non-canonical `q`, `vis` or `rate` → `replace()` to the canonical search ([Query](explore.md#url-keys-ia-022))                                                                                                            |
| `/t/:tenant/query/logql` (loader)                                            | A non-canonical `q`, `dir` or `wrap` → `replace()` to the canonical search ([Query: the LogQL page](explore.md#url-keys)) |
| `/t/:tenant/dev/gallery`                                                      | Lazy `GalleryPage`, the chart gallery ([Charts](charts.md#the-chart-gallery)). Development and stub builds only (`import.meta.env.DEV` or `VITE_API_MODE` ≠ `http`); no sidebar entry, no breadcrumb, no `routeModules` entry |
| `/t/:tenant/dev/logql-editor?q=…`                                             | Lazy `LogQLEditorBenchPage`, the LogQL editor harness of the editor benches ([Query](explore.md#the-logql-editor-harness-devlogql-editor)). The same condition as the gallery |
| `/t/:tenant/dev/log-stream`                                                   | Lazy `LogStreamBenchPage`, the log stream harness of `e2e:log-stream` and `bench:log-scroll` ([Log stream](logs.md#the-harness-and-its-gates)). The same condition as the gallery |
| `/t/:tenant/*`                                                                | Not found inside the shell                                                                                                                                                                                                    |
| `*`                                                                           | Standalone Not found                                                                                                                                                                                                          |

- **`replace()`, not `redirect()`:** loader redirects use `REPLACE`, so normalising a URL adds no
  history entry. In-app writers emit canonical URLs, so they never redirect after a push.
- **Session:** `sessionQuery` has `retry: false`, so a failed session shows the error page at once
  ("Pulsus Dash could not load your session" with **Retry**, the first focusable control). Retry drops
  the cached session and revalidates; on success the shell renders and focus moves to `main`.
  Other queries use the query client defaults (`retry: 1`, `staleTime` 30 s, no refetch on focus),
  except Starred and Recent (`refetchOnWindowFocus: 'always'`, below).
- **Preloading:** `src/app/routeModules.ts` holds the page importers; `preloadRoute(id)` starts one
  (sidebar and board links call it on pointer enter and focus), and the route's `lazy` reports a
  failed load.
- **Query keys:** `['session']`, `['boards', tenant]`, `['board', tenant, uid]`,
  `['starred', tenant]`, `['recent', tenant]`,
  `['data', 'panel', tenant, id, text, vars, kind, step, fromMs, toMs]` (a board panel's run,
  [Boards: panel runtime](boards.md#the-key)). Starred and Recent are the
  same under every tenant, so they are invalidated by the prefixes `['starred']` and `['recent']`;
  after a create, rename, save or delete, `invalidateBoardLists(queryClient)`
  (`src/boards/queries.ts`) invalidates `['boards']`, `['starred']` and `['recent']`, since all three
  show titles;
  `['data', 'explore', tenant, q, …]` (the Explore run, [Query: PromQL](explore.md#the-run-hook-and-d-run)),
  `['data', 'logs', 'volume', tenant, q, fromMs, toMs, stepMs]` (the Logs page's volume,
  [Query: the LogQL page](explore.md#logs-page)).
  **Rule: every `['data', …]` key includes the resolved window** (`fromMs`, `toMs`). The board
  panel key replaces #61's `['panel', …]`, so the shell's refresh reaches panels too.
  `refreshNow()` (`src/state/useTimeContext.ts`, plan #64 §3.9) ticks the clock, then compares the
  window resolved at the new anchor with the current one. **Moved** (a relative range): every
  `['data']` key changes, the observers fetch the new keys, and the old keys' requests abort as
  their observers leave; nothing is cancelled or invalidated, so no old key restarts. **Not moved**
  (an absolute range, or `now/d` to a fixed end): it cancels `['data']`, then invalidates it, so a
  request in flight, a first fetch included, is aborted and the active queries run again
  (`invalidateQueries` alone refetches with `cancelRefetch`, which reuses a first fetch); inactive
  ones are marked and fetch when next observed (#101). `useAutoRefresh` calls the same function.
  In the not-moved case it first calls `clock.refreshed()`, which moves the **refresh epoch**
  (`Clock.epoch()`, `TimeContext.refreshEpoch`, #66 Part C): a run held outside TanStack Query (the
  Logs page's pager) keys on it, so it reruns under a fixed window too.

## Time Context (IA-020, IA-022, IA-023, INT-032, T03-014, T03-017, T08-005)

**Expressions** (`src/state/timeExpr.ts`), no whitespace anywhere:

| Form                                     | Meaning                                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `now`                                    | the clock anchor                                                                                                |
| `now/d`                                  | the start of the current day in the browser zone (`@internationalized/date`, DST aware)                         |
| `now-<n><unit>`                          | `n` = 1…99 999 without a leading zero; units `s`, `m`, `h`, `d`, `w` are fixed durations (a day is always 24 h) |
| `YYYY-MM-DDTHH:mm[:ss[.sss]](Z\|±HH:MM)` | an instant, year 1970…9999; printed back as UTC (`2026-11-19T12:03:00.000Z`)                                    |

Errors are `empty`, `syntax`, `badNumber`, `outOfRange` and `unknownUnit` (the message names the
unit: Unknown unit “x”: use s, m, h, d or w).

**URL search** (`src/state/contextSearch.ts`) is the only reader and writer of `from`, `to` and
`refresh`; ESLint bans `useSearchParams` and `createSearchParams` outside `src/state/`. Reading
applies, in order:

1. the first value of each key counts; missing or duplicated keys are reported;
2. `from` and `to`: spaces are read as `+` (a literal `+` in a query string decodes as a space),
   parsed and re-printed; an invalid value falls back to the default (`now-1h`, `now`);
3. `refresh`: one of `off`, `10s`, `30s`, `1m`, `5m`, `15m`, else `off`;
4. if `from` resolves at or after `to`, both fall back to the default;
5. other keys are kept, sorted by key.

Writing emits `from`, `to`, `refresh`, then the other keys, with `URLSearchParams` encoding (`:`
becomes `%3A`, `+` becomes `%2B`). The canonical form of `/t/demo/boards` is
`?from=now-1h&to=now&refresh=off`.

**Clock and window.** Relative expressions resolve against the clock anchor, which moves only when
`from` or `to` changes, on Refresh now and on each auto-refresh tick. Between ticks the header, the
page summary and Copy link all resolve `now` to the same instant.

**Changing the range** (all pushes, so Back restores the previous range):

| Input                     | Effect                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Quick ranges (5 m … 30 d) | `now-<x>` … `now`, closes the dialog                                                                                                                                      |
| From / To fields, Apply   | validates both; From at or after To gives "To must be later than From"; the first invalid field gets focus and `aria-invalid` with the error linked by `aria-describedby` |
| Calendar                  | a whole-day range in the Context's zone: From = start of the first day, To = start of the day after the last (so 47 h across the March change, 25 h across October)         |
| `[` / `]`                 | step the window back or forward by its width                                                                                                                              |
| `-` / `=`                 | zoom out (twice as wide, around the centre) / in (half as wide)                                                                                                           |

**The time zone** (#294). The Context resolves and shows times in one zone: the URL's `tz` when it
names a zone the browser knows (`state/zoneParam.ts`: `zoneParam`, `isZoneName`), else the
browser's. `AppShell` provides it (`UrlTimeZone`, a `TimeZoneContext` provider over the shell), so
the header, the window keys, the Context summary and every page use it. The time range dialog's
"Time zone" select (under the calendar) offers "Browser: `<zone>`", UTC, and the URL's zone when it
is another; choosing one sets or removes `tz` (`useTimeContext().setZone`, a push), keeping every
other key in key order (`withZoneParam`). `tz` is not a Context key: it rides in `rest`, so every
Context write keeps it, and a link elsewhere without it returns to the browser's zone. A board
opens with its saved zone ([boards](boards.md#the-boards-time-on-first-open-ia-002)).

**The live edge** (`state/clampToNow.ts`): a move that would push the window's end later and past
now (`]`, `-`, and a chart's brush, wheel or drag commit, the `chartWindow` action) is shifted back
to end at now, keeping its width, so a zoom out at the live edge widens into the past and `]` at
the edge does nothing. A relative range that ended at `now` stays relative (`now-1h` zoomed out
gives `now-2h` … `now`) when a whole unit names its width. Zooming in and stepping back are never
clamped.

The window keys use `KeyboardEvent.code` without modifiers and are ignored inside fields, dialogs,
menus, list boxes and grids. The exclusions apply to every element on the event's
`composedPath()`, falling back to `e.target` when the path is empty. So a key typed in an editor in
a shadow root (whose events reach `window` with the host as their target) is excluded, as is a key
from a shadow root whose host sits inside a dialog, menu, list box or grid. For light-DOM events
the path is the target and its ancestors, so the result is the same as before. Steps and zooms
produce absolute times; a window narrower than 1 s or
wider than 3 650 days is not applied.

**Auto-refresh** calls Refresh now at the chosen interval, skips ticks while the page is hidden, and
stops when the interval is off or the shell unmounts.

**Copy link** puts the view URL on the clipboard with relative times pinned to the clock anchor, or
kept relative with "Keep relative". If the clipboard refuses, "Could not copy the link" is
announced and a read-only "Share link" field with the URL appears, focused and selected.

## Themes and state colours (VL-001, T02-004)

The theme preference (`dark`, `light`, `system`) is kept in `localStorage['pulsus-dash.theme']`
(dark when missing or invalid) and applied as `html[data-theme]`; `system` follows
`prefers-color-scheme`. `src/theme/stateEncoding.ts` (with its CSS-free half
`src/theme/stateColours.ts`, which chart and worker code import; the glyphs and labels of both are in
`src/theme/stateSigns.ts`) is the only TypeScript path to the
state colours: each state has a class, a glyph (ok ●, watch ◐, degraded ◉, failing ■, unknown ○) and a
label, so state is never shown by colour alone. No page uses it yet.

The chrome's look (the colour and scale tokens, elevation, the materials and their fallbacks, the
kit's shapes, focus and motion, the platform UI face on Apple systems and the `shadow-token` lint)
is described in [Visual design](visual-design.md) (#282).

## Tokens and token-lint

`design/tokens.toml` is the one source of colours (dark and light, designed separately), spacing,
sizes, radius, borders, type and motion. `npm run tokens` generates `src/styles/tokens.css` (custom
properties; reduced motion sets durations to `0ms`), `src/styles/tokens.ts` (`colour`, `space`,
`size`, `radius`, `border`, `font`, `motion`, and the ordered chart arrays `seriesPalette` and
`sequentialRamp`) and `src/styles/measures.ts` (`space`, `size` and `motion` alone, for the modules of the
initial JS: [why](code-splitting.md#the-colours)). All are committed; CI regenerates and compares. The chart tokens (#58) are
`ramp-1`…`ramp-9` (the sequential heatmap ramp, one hue per theme) and `brush` in both themes,
`size.chart` (240), `chart-stat` (120), `chart-tick` (4), `chart-line` (1.5), `chart-brush-min` (4)
and `font.size.display` (32). The query syntax tokens (#63) are `syn-keyword`, `syn-func`,
`syn-string`, `syn-number` and `syn-label` in both themes, each at least 4.5:1 on `surface-1` and
`surface-2`; the editor's highlight style and theme use only tokens ([Explore: editor
chunk](explore.md#editor-chunk)). The log tokens (#66 Part B) are `level-critical` … `level-unknown` in
both themes (the hues of VL-002 Table 8-1a, never a state colour) and `size.log-row` (24),
`log-sentinel` (40) and `log-level-bar` (3) ([Log stream](logs.md#tokens)). `series-N` and `ramp-N` must be numbered contiguously from 1; the
generator fails naming the first missing key.
Components use CSS modules with `var(--…)` and, where a React Aria prop needs a number (popover
offset, tooltip delay), the `tokens.ts` values; ESLint bans inline `style` and literal numbers in
those props.

`npm run token-lint` uses parsers, not regular expressions over source text:

- CSS (`postcss`): every declaration value and at-rule parameter is parsed with
  `postcss-value-parser`, and every node is visited, including `var()` fallbacks, nested `var()` and
  `calc()`.
- TypeScript (ESLint with `eslint/tokens-plugin.ts`): every string literal, and every template
  literal with each `${…}` read as `1`.

| Rule                    | Reported                                                                                                                                                | Allowed                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `colour-literal`        | hex colours, colour functions (`rgb()`, `hsl()`, `oklch()`, `color-mix()` …), CSS named colours                                                         | `transparent`, `currentcolor`, `inherit`, `initial`, `unset`          |
| `size-literal`          | non-zero `px`, `rem`, `em`, `pt`, `pc`, `in`, `cm`, `mm`, `q`, `ch`, `ex` (CSS, and TypeScript under `src/{app,shell,kit,pages,theme}/`)                | `0`; `%`, `fr`, viewport units; unitless numbers; media-query lengths |
| `duration-literal`      | non-zero `ms` and `s` (same scope)                                                                                                                      | `0s`, `0ms`                                                           |
| `state-token`           | `--ok`, `--watch`, `--degraded`, `--failing`, `--unknown` as `var()` arguments or values; `colour.<theme>.<state>` and any computed `colour.<theme>[…]` | only in `src/theme/stateEncoding.module.css`, `stateEncoding.ts` and `stateColours.ts` |
| `computed-token-name`   | a template literal building a custom property name (`` `--${x}` ``)                                                                                     | —                                                                     |
| `suppressed-token-rule` | a comment that disables a `tokens/` rule                                                                                                                | — (there are no inline exceptions)                                    |

The generated token files and tests are not linted.

## Accessible names (WCAG 2.5.3, IA-015, T08-007)

**Rule.** A control's accessible name contains the words of its visible text, in order. Letters and
initials count as text (the collapsed tenant badge's `D`, the avatar's `AA`); icons and symbols
(`★`, `‹`, `›`, SVG icons) do not. Where only a letter or initials show, the name starts with them:
the avatar button is "`<initials>`, user menu: `<name>`" and the collapsed tenant badge
"`<initial>`, switch tenant, current: `<name>`". A menu that `MenuTrigger` labels by its trigger
(`aria-labelledby`) takes the trigger's name too.

**Checks.** `seriousViolations` in `e2e/a11y-rooms.spec.ts` runs in every a11y-rooms state, on
chromium, firefox and webkit, and adds two checks to the axe run:

- It fails with `label-content-name-mismatch: did not run` if axe's label-in-name rule is absent
  from every result list (a future axe upgrade that drops, renames or untags it).
- It runs `scanLabelInName` (`src/test/labelInName.ts`) in the page. For every button, link and
  widget role whose name can come from its content (`menuitem*`, `tab`, `option`, `checkbox`,
  `switch`, `radio`, `treeitem`) that has an `aria-label` or `aria-labelledby` and is not hidden,
  it takes the name from axe-core's own computation (`axe.commons.text.accessibleText`, which
  follows `aria-labelledby` targets and their own `aria-label`) and the visible text from the text
  nodes (skipping SVG, hidden and React Aria's visually-hidden content; `aria-hidden` text counts).
  Both are folded to lower-case letter and digit words (diacritics removed); the visible words must
  appear contiguously in the name's. Unlike axe's rule it does not skip one-letter, `aa` or `abc`
  text. Each mismatch is an entry `label-in-name: <tag> "<visible>" not in "<name>"`; with no axe
  on the page it returns `label-in-name: axe-core not loaded`.

The scan needs axe-core on `globalThis.axe` (`AxeBuilder` injects it; the unit tests in
`src/test/labelInName.test.ts` set it) and is self-contained, so `page.evaluate` can serialise it.
The self-test `e2e:a11y-rooms label in name` › `label in name: the checks catch a mismatch` adds
three mismatched buttons to a page and expects axe's rule and the three scan entries; the same
describe checks the collapsed sidebar and its open tenant menu.

**Fixing a mismatch:** put the visible text in the message, first when it is a letter or initials
(`'{initial}, switch tenant, current: {name}'`), and add a unit assertion for the name.

Designs: [IA-015, IA-021](../../designs/product/02-information-architecture.md),
[T08-007, T08-027](../../designs/technical/T08-dom-component-kit.md).

## Keyboard coverage

`e2e/keyboard.spec.ts` drives the app by keyboard only (loops L1–L37) through
`e2e/keyboardCoverage.ts`; its steps are in `e2e/keyboardScript.ts` (focus by Tab, operate, menus,
text, `drain`, `shellAfter`), the board loops L23–L31, L34 and L35 in `e2e/keyboardBoards.ts` (`boardSteps(s)`,
one function per step) and the Explore loops L32 (metrics) and L33 (logs) in
`e2e/keyboardExplore.ts`. The loops run as nine
independent tests, the parts (#130, #411), each in its own browser context from the same preamble (the
clipboard stub and the fixed clock), in parallel and in any CI shard:

| Part | Tags | Loops |
|---|---|---|
| K1 shell and chart frames | `@kbd @kbd-a` | L1–L19, L21, L20, L22 (`shellLoops`, with `chrome()` for L20) |
| K2 panel editor | `@kbd @kbd-a` | L27, without the Style and Overrides sections |
| K8 panel editor Style section, board list | `@kbd @kbd-a` | L27's Style section (#411, `e2e/keyboardStyle.ts`) on b-3's line panel Edge p99: drains of the section alone from a fresh editor and from the states that show more controls (bars, Connect below, a right axis), then each Scale and Gradient option and trigger name, then each Tooltip Mode and Sort option (#583), scripted; then the Overrides section (#565): drained empty and with an override of every property, its card menu and matchers scripted; then L23 |
| K3 log panels, Inspector and b-1 view tools 1 | `@kbd @kbd-b` | L34 (the board log panels, #67), L35 (the Inspector on b-1, #192), L24 on b-1's Request rate and Error ratio (their tools and their full screen and menu drains) |
| K6 b-1 view tools 2 | `@kbd @kbd-b` | L37 (#877): folders three deep, the row menus and the way back; L24 on b-1's Errors and Request latency, and the b-1 View drain; then L27's legend colours (#888): the table that a small preview's Legend table opens, and every swatch of a line chart of twelve series, in the editor and on the board |
| K4 b-3 and b-2 view tools, PromQL | `@kbd @kbd-c` | L24 on b-3 and b-2; L32, with every field in the rows of a query's functions and what it opens (`promqlLoop`) |
| K7 toolbar, edit layout | `@kbd @kbd-c` | L25, L26 |
| K5 guard, sections, variables, filters, LogQL | `@kbd` | L28–L31, L33 (`logqlLoop`) |
| K9 silences, alerts | `@kbd @kbd-a` | L36 (`e2e/keyboardSilences.ts`): an alert is silenced and the silence ended, one for every week is planned with the calendar; then every control of the list, the page and the dialog. Then L20b–L20e (`alertLoops`): the Rules room and the rule editor (#528), the contact points, the routing and the history. The dialog is one state wherever it was opened, and what is done to a silence is one control whatever its reason (`keyboardCoverage.ts`) |

A part that passes writes what it collected, operated and visited to
`test-results/keyboard-coverage/<project>-K<n>.json` (`PartCoverage` in `e2e/keyboardParts.ts`;
nothing is written when the part fails). The coverage rule holds over the union of a project's nine
files: a control collected by one part may be operated by another. The check runs at the end of a
full `npm run e2e` (the reporter) and, on CI, over the five shards' files in the `e2e-report` job
(`scripts/keyboard-coverage.ts`; see
[Build, test and CI](../development/build-and-ci.md#keyboard-coverage-and-e2e-completeness)). ESLint
bans `.press(`, `.click(`, `.fill(`, `.type(` and `page.mouse` in the spec, the script and the board
loops. After every keystroke the harness collects each interactive control (links, buttons,
fields, menu items, options; a grid counts as one control) from the accessibility snapshot, keyed by
state: the route pattern plus the open overlay (with an overlay open, only the overlay is read;
with none open, only `#root`, or `body` on a page without it: React Aria portals every overlay
outside `#root`, so a dialog's controls are never collected under `+ none`). A state and what is
read under it come from one stable read (`stableRead` in `e2e/keyboardParts.ts`): the harness
reads the state and the snapshot (or the focused control), then the state again, and keeps the read
only when both states agree, else waits two animation frames and reads again, three times in all.
Without it, a dialog that opened during a read put its controls under the state before it (#130).
When no read holds still, a collect after a keystroke collects nothing (the next keystroke collects
again), while a drain's work list and an operating keystroke throw `keyboard: state changed during
read ×3 (<state>)`, so the part fails loudly. The state is one page round trip (`look` in
`e2e/keyboardPrint.ts`: the h1 text and the topmost overlay in one `evaluate`; `routeOf` maps the URL
path and the h1 to the route pattern without touching the page).

**Known pages.** Most keys only move the focus. `look` also returns a **print** of the page: a hash
of every element, attribute, text and value and of whether each control is shown, less the
attributes that say where the focus and the pointer are. Pages with the same state and print have the same controls,
so the accessibility snapshot is taken once for each and its keys stand for the page when it comes
again. `KEYBOARD_VERIFY=1` takes every snapshot anyway and fails the part when a known page
has other controls: run a part with it after changing the print.

**The way to a control.** From the start of a page to a control in its body the script takes the skip link, then Tab or
Shift+Tab, whichever has fewer stops, round the end; when that doesn't get there it goes the other
way. L1 goes through the sidebar and the header stop by stop. A segmented control that is entered from behind may
have its last option as its tab stop: the arrow keys go on from there, as in a drain.

Before Enter, Space, the arrow keys, Home, End, PageUp, PageDown, a typed text, and Escape in an
overlay, it records the focused control as operated; Tab never counts. A grid, and a tree, is one control
whatever it holds: `e2e:board-tree` and `unit:board-tree-keys` test a row's own keys, menu and link. The menu,
its tree included, isn't operated on the pages of one alert, one rule, one contact point, the history and
routing: no part goes through their chrome, and it is the same `Sidebar` as on the pages that are operated. The test fails if any
collected control was never operated by any part, or if a required state (every route, Not found,
Signed out, the session error, the chart gallery `/t/:tenant/dev/gallery`, and the Rules room and the new-rule editor; `REQUIRED_STATES` in
`e2e/keyboardParts.ts`) was never visited by any part, and prints the missing keys. L20 operates the header and sidebar on the gallery too (the time dialog's Keep
relative and Copy link exist only on pages with a view URL pattern, so not there); L22 operates the
six chart crosshair sliders (End, ←, Home, →, ↓, Escape) and checks the crosshair time, the tooltip
and the value text. L23–L31 cover the board list and its dialogs, the board in View and Edit mode,
the panel tools, Share, the layout buttons, the panel editor dialog and its selects, the guard and
the conflict dialog; L35 opens the Inspector from b-1's stat by keyboard and operates every control
of the sheet (the copies, the pivots, the staged actions, Collapse and Expand, Edit query, Close
and the Esc ladder), since a drain cannot re-open it; each loop asserts its behaviours, then `drain(name, enter)` re-enters one state
per round (a `goto` plus a keyboard replay) and operates the first control of that state's region
(`main`, or the open overlay) not yet operated (Enter for links, buttons, menu items and options;
Space for checkboxes and radios; End then Escape for sliders; End for text fields; ArrowDown then
Escape for a combobox, the metric picker), until none is left. A control is reached with Tab;
a radio that is not its group's tab stop (a segmented control's other option, #198 Part 3a) is
reached by Tab to its group, then the arrow keys. A control out of the tab order beside its row's button (the
swatch of a legend row, #888) is reached by Tab to the row, then by the arrow that the row's description names
("Left arrow: colour"), as a person learns it: a row that doesn't say it, or whose arrow goes elsewhere, leaves the
control out of reach and fails the part. That arrow only moves the focus (`press(key, { moves: true })`), so the row
is still operated by a key of its own. When
an operation opens a dialog, menu or list box, that overlay is drained next (two levels deep),
entered by the round's replay plus that operation; when a fresh entry lacks the control, the
replay adds the operations before it in that round, since a control's name can hold a value they
set (the rule editor's `B Condition query` once query A is removed, #735). An
action that adds sidebar or table links (create, rename) is followed in the same page session by
`shellAfter`, which operates each new link. Two names are normalised: the time range trigger is one control whatever range
it shows, and the calendar grid one control whatever month. Panel copies are bounded by identity
(plan #64): when a Duplicate is operated, the panels it adds (new `data-panel` ids) are recorded as
copies one level below the panel it acted on (the focused control's, or the one whose menu is
open). A first copy is collected and operated like any panel; the controls of a copy of a copy are
not collected, so the traversal ends there. A page load (a fresh stub board) forgets the copies. A
control is never skipped for its name. `drain` can be narrowed to one part of the page (a copy's
panel) at its top level, and to one part of an overlay (`within`: the editor's Style section) at
every level, so a list box that closes back to the editor drains the section again, not the whole
dialog. A region can belong
to one part (`DRAIN_OWNED` in `e2e/keyboardParts.ts`; today `[data-style-section]` and `[data-overrides-section]`, owned by K8):
every other part's drains pass over its controls (`drainElsewhere(part)`, given to `script`), and
a Tab or Shift+Tab that lands inside it is not followed by a collect (given to `keyboardHarness`:
the focus moved, nothing else did). They are still collected on the other keystrokes, so the union
rule still needs the owner to operate them. K2 drains the
editor in several states (the renamed panel, its copy, the list boxes); with the Style section's
about 60 controls in each, it ran past its 30-minute timeout. React Aria's screen-reader-only buttons
are not counted: an empty button with `tabindex="-1"` whose parent is React Aria's VisuallyHidden
wrapper (inline `clip-path: inset(50%)`), that is the popover "Dismiss" buttons and the calendar's
second "Next"; Escape and the visible buttons are their keyboard equivalents. Any other control, including a visible empty icon button
with `tabindex="-1"`, is counted (the self-test checks this).

**Adding a control:** run the keyboard script (a full `npm run e2e`, or
`npx playwright test --grep @kbd --project=chromium` then
`npm run e2e:keyboard-coverage -- test-results chromium`); if it lists the new control as
uncovered, add the key presses that operate it to the loop for its page (or to `chrome()` in L20 if
it is in the sidebar or header), with an assertion of what it does. `e2e/coverage.spec.ts` checks
the harness itself.

**Adding a loop:** add it to the part whose pages it covers (a board loop as a new function of
`boardSteps`, called from that part's body in `keyboard.spec.ts`). Each part must pass alone
(`--grep "K3 "`): a loop starts from its own `goto`, not from the state an earlier loop left. If a
shard's test step then exceeds 15 minutes, rebalance as
[E2E shards](../development/build-and-ci.md#e2e-shards) says.

**Drain skips.** Before the split, one test ran the loops in the order K1, K3, K6, K4, K7, K2, K5
(`SINGLE_TEST_ORDER` in `e2e/keyboardParts.ts`, where K8, split from K2 by #411, follows K2), and a
drain skipped what an earlier loop had already operated. K3 and K6 are the halves of the former K3; the lists' comments that name K3 mean
either half. A part alone lacks those earlier loops, so its drains would try to operate
controls they cannot reach from their own entry (for example a board's `Share` button from
K5's edit-sections drain). `DRAIN_SKIP[part]` lists the keys (`state › role "name"`) that part's
drains treat as done: `keyboardSession` passes them to `keyboardHarness(page, done)`, and
`pendingHere` (through `drainPending`) leaves them out. They only leave the drains' work list:
they never enter the part's `operated`, so the union rule still needs some part to operate them.
The checker fails a key that no part before it in `SINGLE_TEST_ORDER` operated
(`keyboard-skip-unbacked`) or that the part no longer collects (`keyboard-skip-unused`). Each
entry carries a comment naming the part(s) that operate it. The lists today (all keys on
`/t/:tenant/board/:uid`):

| Part | Keys | What they are | Operated by |
|---|---|---|---|
| K1, K3, K8 | 0 | | |
| K6 | 67 | from the redundant-drain rule when K6 was split from K3: b-1's board controls, panel menus, full screen buttons and Edit panel controls that K3 operates (every key K6 operated that K3 also operated, in one run on each engine: 99); then the clean-up removed 55 that K6 no longer collected on any engine, and `Full screen: Errors (copy)` was taken out again because its dialog's Filter lines is operated only by K6's drain. Without them K6 took 26 minutes on Firefox. #888 added the 24 colours of the three series' colour dialogs, which the swatches of the Legend table open | K3 |
| K4 | 5 | the board log panels' `radio "Oldest first"` options (on the board, its `#2` copy, full screen and the panel editor) and `Full screen: Edge errors (copy)`: drain failures after #67's L34, which runs in K3. A radio group has one tab stop, so a drain cannot reach its second option (K4's four b-1 link skips were for L25–L26 and became unused when those loops moved to K7) | K3 |
| K7 | 103 | the b-1 `link "Open in Query: Request rate"` and `radio "Oldest first"` (drain failures), and 68 from the redundant-drain rule: board controls and Edit panel, Share, variable and discard dialog controls that K3 or K4 operate. The rule gave 140; one clean-up removed 70 that K7 no longer collected on any engine, mostly controls inside dialogs whose openers are now skipped, and a later one removed the Edit panel's `Auto Visualisation` and `Query`, unbacked after #67. #888 added 34 by the redundant-drain rule, when the legend's swatches took K7 past its timeout: the editor's swatches, the 24 colours of the three series' colour dialogs, the board's `Display`, and options of Unit, Sort by and Visualisation. K7 still operates the swatches on the board, and since the board list moved to K8 the board's `Done` | K1, K3, K4, K6 |
| K2 | 191 | `Add panel`, `Share`, `Full screen: Edge p99` (drain failures), `radio "Oldest first"` (a drain failure after #67); 74 from the coverage-gap rule: 26 board controls (panel menus, legend buttons, Edit board, Save, Done…) and 48 in the Edit panel dialog, its selects and menus, the variable dialogs and the discard guard. The Edit panel's `Auto Visualisation`, the `Auto` option and `Query` were removed after #67 (unbacked); K2 operates them itself. #411 added 9 more by the redundant-drain rule: b-3's Edit-mode `Add widget`, `Tags`, `Display`, `Move or resize: Edge p99`, the log panel's `Filter lines`, `Wrap lines`, `Newest first`, `Previous error` and `Next error`, which K2's renamed-panel drains operated after K3 or K7 had, when K2 ran past its timeout. #888 added the legend's swatches: three on the board and three in the editor, and the 96 colours of the twelve bucket series, whose swatches it still operates, scripted before the renamed panel's drains (a drain enters the state twice for each) | K3, K4, K6, K7 |
| K5 | 78 | `Share` and `radio "Oldest first"` (drain failures; the radio after #67); 71 from the coverage-gap rule (found on webkit): 49 board controls and 22 in the Edit panel, Add filter, Share board, variable and discard dialogs. The Request latency crosshair and, after #67, the Edit panel `Auto Visualisation` were removed when the split left it unbacked (K7 does not operate it), so K5 now operates it itself. #888 added the three swatches of the board's legend, which K7 operates | K1–K4, K7 |

A list grows only by these rules, the first two applied on Chromium first. `earlier(P)` is the union of the
`operated` files of the parts before P in `SINGLE_TEST_ORDER`, from one full run of the same
project.

| Rule | Trigger | Add to `DRAIN_SKIP[P]` |
|---|---|---|
| Drain failure | P alone fails `drain <n> › <k1> › … : cannot reach <x>` (or `still pending`) | the first of k1, …, x whose full key (the state at the drain's entry, ` › `, the key) is in `earlier(P)` |
| Coverage gap | the merged check reports `keyboard-uncovered` keys that only P collected | every key of P's `operated` that is in `earlier(P)` and not yet in the list |
| Redundant drain (K7 and K6, #130 plan 7; K2, #411) | K7, split from K4, spent its time draining keys K1, K3 or K4 already operate; K6, split from K3, did the same with K3's | every key in `operated(K7) ∩ earlier(K7)` in every (engine, run) pair of the part files used (runs 11 and 12; firefox's run 12 had no K7 file), then the clean-up once. The same rule applies to a new part made by the timeout fallback, from the part files of a run after the part exists |

Each addition carries a comment naming the backing part(s). After it, run P alone and the merged
check of all nine parts, remove every entry that `keyboard-skip-unused` or `keyboard-skip-unbacked`
reports, and repeat. If a drain failure has no qualifying key, or a coverage-gap round adds no key
while keys stay uncovered, the part has a real gap: operate the control in a loop instead.

**Engine-specific skips.** Run the clean-up on all three engines. A key that is `skip-unused` on
every engine is removed. A key that is `skip-unused` on some engines only stays in `DRAIN_SKIP` and
is also listed in `DRAIN_SKIP_ONLY[P]` with the engines where P does collect it (for example
`{ K5: { '<key>': ['chromium', 'webkit'] } }`). `drainSkip(part, project)` is the part's skip list
on one engine: on an engine not listed the key is no skip at all, so the part's drains operate it if
it ever appears there, and the checker neither expects it collected nor needs it backed. On a listed
engine both skip rules apply as usual. So every engine's merged check can pass with no skip that
hides a control on any engine.

Why this is no weaker than the single test: there, L27's drains skipped all of `earlier(K2)`, so a
K2 that skips a subset of it explores at most what L27 explored, plus K2's own steps. Explicit
steps (`s.on`, `s.menuItem`) ignore the list.

## API clients

`src/api/` defines `Api` (session, boards, panel data, Starred and Recent, sign-out, and the
PromQL queries, data-source check and `/prom/*` reads of #62) and one
`ApiError(kind, message, {fields?, detail?})`. Its kinds come in three families:

- common: `notFound`, `unauthorised`, `network`, `notImplemented` and `unknown`;
- boards (#61): `conflict` and `invalid`. An `invalid` error carries `fields`
  (`{pointer, messageKey}`), and a stale etag is a `BoardConflictError` carrying the `current`
  board;
- queries (#62): `queryInvalid`, `tooBroad`, `timeout`, `unavailable`, `busy`, `badResponse` and `partNotLoaded` (the browser
  couldn't load the code that reads the answer).
  `detail` carries the BFF's `queryId`, the error `position` (a byte offset into the query,
  T09-009) and its `hint`.

A `queryInvalid` carries `fields` too, with the server's reason by its key, such as `traces.two_steps`.

`fields` is `[]` and `detail` is `{}` when there is nothing to carry.
`createApi()` returns `HttpApi` when `VITE_API_MODE` is `http`, else `StubApi`. It tests the build-time
constant itself, as the `ApiContext` default does, so the http build holds no `StubApi`
([code splitting](code-splitting.md#the-production-build-holds-no-stub-api), #752).

| Method | Result |
|---|---|
| `getSession()` | `{user, org, tenants, defaultTenant, server, canSignOut}` |
| `listBoards(tenant)` | `{items, truncated}`; an item is `{uid, title, version, updatedAt, updatedBy}` |
| `getBoard(tenant, uid)` | `Board`: the item plus `etag` and `spec` (generated `BoardSpec`) |
| `boardHistory()` | The history of boards, loaded with its page ([Boards](boards.md#the-history-of-a-board-990-srf-023)) |
| `createBoard(tenant, spec)`, `saveBoard(tenant, uid, etag, spec, message?)`, `deleteBoard(tenant, uid, etag)` | `Board`, `{board, changed}`, nothing |
| `listStarred(tenant)` | `BoardRef[]` (`{uid, title}`), in the server's order (title, then uid) |
| `setStarred(tenant, uid, starred)` | nothing; star of an unknown or deleted board → `notFound`; unstar is idempotent |
| `listRecent(tenant)` | `BoardRef[]`: the `RECENT_LIMIT` (5) most recently opened, newest first |
| `recordView(tenant, uid, at, signal)` | nothing; `at` is the navigation time (integer ms since the epoch), the greater of the stored and the new time wins; unknown → `notFound`; an abort is rethrown |
| `signOut()` | as before |
| `queryRange(tenant, req, signal)`, `queryInstant(tenant, req, signal)` | the PromQL range and instant results of #62 (below) |
| `queryLogs(tenant, req, signal)` | `LogsResult` (#65): a log page `{kind: 'streams', fromMs, toMs, stepMs, frame, cursor, completeness}` or a metric result `{kind: 'series', …RangeFrame}` (no `planned`); `req` is `{query, fromMs, toMs, widthPx, limit?, direction?, cursor?, timeoutMs?}` |
| `queryVolume(tenant, req, signal)` | `RangeFrame` (no `planned`) with one series per level, labelled `{level}`; `req` is `{query, fromMs, toMs, widthPx, timeoutMs?}` |
| `checkDataSource(tenant, signal)` | `{state, checkedAtMs?}` (T06-025) |
| `promLabels`, `promLabelValues`, `promSeries`, `promMetadata` | the `/prom/*` reads of #62, used by the editor's completion ([Query](explore.md)) |
| `logLabels(tenant, req, signal)`, `logLabelValues(tenant, name, req, signal)` | `PromValues` (`{values, completeness}`): the log label names and the values of one label, used by the LogQL editor's completion (#66, [LogQL](explore.md#logql-langlogql)); `req` is `LogMatchRequest` `{fromMs, toMs, query?, limit?}`, `query` one stream selector as written, `limit` 1..10 000 (the BFF's default 1 000) |

Boards belong to the organisation: `tenant` is checked against the session's tenants (unknown →
`notFound`) and otherwise only selects the data source of the queries. Each tenant
may carry `dataSource: {state: 'notChecked'}` from the bootstrap. `server` is `{version, commit}` from the BFF, or `null` in
stub mode; `canSignOut` is false and `permissions` absent while sign-in is off.

### HttpApi

`HttpApi` is `openapi-fetch` 0.17.0 over `paths` from `src/api/gen/schema.d.ts`, which is generated
from `api/openapi.yaml` (ADR-0014 §1, ADR-0015); requests go to the page's origin.

| Method | Request | Mapping |
|---|---|---|
| `getSession` | `GET /api/dash/v1/bootstrap` | `principal` → `user`, `org.name`, tenants with `dataSource.state` `notChecked`, `default_tenant`, `server`, `can_sign_out` → `canSignOut` |
| `listBoards` | `GET /api/dash/v1/boards` | `updated_at` → `updatedAt`, `updated_by.name` → `updatedBy`, `truncated` |
| `getBoard` | `GET /api/dash/v1/boards/{uid}` | 404 → `notFound` |
| `getBoardTree` | `GET /api/dash/v1/board-tree` | `{folders, boards, truncated}` |
| `createFolder`, `updateFolder`, `deleteFolder` | `POST /api/dash/v1/folders`, `PATCH` and `DELETE …/folders/{uid}` | the folder, or the counts of what a delete moved; 400 → `invalid`, a name clash with its title in `detail.hint`; 409 for a taken title → the same `invalid` |
| `moveBoard` | `PUT /api/dash/v1/boards/{uid}/folder` `{folder}` | 204 |
| `createBoard` | `POST /api/dash/v1/boards` `{spec}`, `folder` unless the top level | 201 → `Board`; 400 → `invalid` with the envelope's `fields` |
| `saveBoard` | `PUT /api/dash/v1/boards/{uid}` `{spec}`, `If-Match: "<etag>"` | 200 → `{board, changed}`; 409 → `BoardConflictError(current)`; 400 → `invalid`; 404 → `notFound` |
| `deleteBoard` | `DELETE /api/dash/v1/boards/{uid}`, `If-Match: "<etag>"` | 204; 409 → `BoardConflictError`; 404 → `notFound` |
| `listStarred` | `GET /api/dash/v1/me/starred-boards` | 200 → `items` |
| `setStarred` | `PUT` (star) or `DELETE` (unstar) `/api/dash/v1/me/starred-boards/{uid}` | 204; 404 → `notFound` |
| `listRecent` | `GET /api/dash/v1/me/recent-boards?limit=5` | 200 → `items` |
| `recordView` | `PUT /api/dash/v1/me/recent-boards/{uid}?at=<ms>`, with the signal | 204; 404 → `notFound` |
| `signOut` | none | resolves; never offered, because `canSignOut` is false |
| `queryRange` | `POST /api/dash/v1/query/promql/range?tenant=…` `{query, from, to, width_px}` (`step_ms`, `range_ms`, `vars`, `rate` and `timeout_ms` only when given; boards and Explore always send `step_ms`) | decoded by `data/decode.ts` into `{startMs, endMs, stepMs, series, completeness}`; errors below |
| `queryInstant` | `POST …/query/promql/instant?tenant=…` `{query, at}` (`step_ms`, `range_ms`, `vars`, `filters` and `timeout_ms` only when given; boards and Explore send `step_ms` and `range_ms`, the window's `to − from`) | a `series` (vector or matrix), `scalar` or `string` result; errors below |
| `queryLogs` | `POST …/query/logql/range?tenant=…` `{query, from, to, width_px}`, plus `limit`, `direction`, `cursor` and `timeout_ms` only when given, with the signal | decoded by `decodeLogs`; errors below (a 400 on `/cursor`, `/limit` or `/direction` is `unknown`) |
| `queryVolume` | `POST …/query/logql/volume?tenant=…` `{query, from, to, width_px}` (`timeout_ms` only when given) | decoded by `decodeVolume`; errors below |
| `checkDataSource` | `GET /api/dash/v1/datasource/check?tenant=…` | `{state, checkedAtMs?}` (`not_checked` → `notChecked`); errors below |
| `logLabels` | `GET /api/dash/v1/logs/labels?tenant=…&from=…&to=…`, plus `query` only when it is a non-empty string and `limit` only when given, with the signal | decoded by `decodeValues`; errors below (no `planned`: completion bodies carry none), so a scope the server's reserved-selector screen refuses (400 `virtual_unsupported`) is `queryInvalid`, as on the `/prom/*` reads |
| `logLabelValues` | `GET /api/dash/v1/logs/label/{name}/values?…` (the same query; openapi-fetch percent-encodes `name`) | as `logLabels` |

Errors: an `AbortError` from `fetch` is re-thrown unchanged; any other `fetch` rejection becomes
`ApiError('network')`; any other status without its success body becomes `ApiError('unknown')`
with the error envelope's `message`. A failed session shows the session error page with Retry.
The query and check methods map the BFF's answers
([PulsusDB routes](../server/pulsusdb.md#errors-t06-52)) further:

| Response | `ApiError` |
|---|---|
| 400 `virtual_unsupported` (a reserved selector) | `queryInvalid`, `detail.hint` |
| 400 with `fields[0].pointer` `/query` (PulsusDB rejected the query) | `queryInvalid`, `fields` with the server's keys, `detail.position` (from `hint.position.offset`) and `detail.queryId` when present |
| other 400, 413 | `unknown` with the envelope's message |
| 422 | `tooBroad`, `detail.hint` (`action: narrow`) |
| 429 | `busy` |
| 502, 503 | `unavailable`, `detail.hint` (`reason`) |
| 504 | `timeout` |
| 200 that the decoder refuses | `badResponse`, the message naming the JSON pointer of the bad element |
| 200 whose decoder couldn't be loaded | `partNotLoaded`: a reload of the page helps ([code splitting](code-splitting.md)) |

A connection reset in the middle of a range body (the BFF's abort after a failure) is a `network`
error, never a partial result.

### Decoding frames (`data/decode.ts`)

`decodeRange` and `decodeInstant` are the single seam between the wire and the charts
(ADR-0014 §5, T04-010; Arrow replaces the wire behind them with #68). They validate every field
of the JSON frames: `key` matches `^[0-9a-f]{16}$`, label values are strings, `timestamps` are
integers and strictly increasing, `values` has the same length and each value is a number,
`"NaN"`, `"+Inf"`, `"-Inf"` or `null` (absent, decoded as NaN: a gap). Optional completeness fields
become `null`. Anything else throws `DecodeError` with the JSON pointer of the first bad element,
for example `/frames/0/values/3`. The output is fresh `Float64Array`s in `SeriesFrame`
(`data/frames.ts`).

`decodeLogs` and `decodeVolume` are in a chunk of their own, `api/http/logs.ts`
([when it loads](code-splitting.md#the-decoder-of-log-answers)); every other decoder is in the first
load. `decodeLogs` decodes the log range body (plan #65 Part B §3.5). Both kinds require `planned`, the
LogQL plan the server sent, decoded by `decodeLogqlPlanned` (`query`, `expanded`, `bytes`, `stepMs`;
T06-029, #116). A `kind: 'series'` body is a LogQL metric result: `planned` and the grid, frames
and completeness of `decodeRangeFrame`. `decodeRange` is `decodeRangeFrame` plus the required
PromQL `planned`, and `decodeVolume` the LogQL `planned` plus level frames. A `kind: 'streams'` body
becomes a columnar `LogFrame` (`data/logFrame.ts`):

| Column | Type | Content |
|---|---|---|
| `tsNs` | `BigInt64Array` | ns since the epoch, exact: a double cannot hold a nanosecond epoch (`BigInt(Number('1767229100000000300'))` is not `1767229100000000300n`) |
| `streamIndex` | `Uint32Array` | an index into `streams` (`{key, labels}`, in the BFF's key order) |
| `lines` | `string[]` | the line |
| `levels` | `Uint8Array` | an index into `LOG_LEVELS` (`unknown`, `trace`, `debug`, `info`, `warn`, `error`, `critical`: the T04 level codes) |
| `metadata`, `parsed` | `(Record<string, string> \| null)[]` | the row's structured metadata and parsed fields, `null` if none |

Rows are in request direction (`frame.direction`), merged across streams by ts in direction, then
stream index, then entry index; this rebuilds the BFF's page order. The checks: `direction` is
`backward` or `forward`; `start`, `end` and `step` are integers; every `key` matches the key
pattern and every label, metadata and parsed value is a string; `ts_ns` is a decimal string without
a leading zero, at most 2⁶³ − 1, and inside the window `start·10⁶ < ts ≤ end·10⁶`; a stream's
entries do not go back against the direction; `level` is one of `LOG_LEVELS`; `cursor` is absent
(`null`: no further page) or a non-empty string. `decodeVolume` is `decodeRangeFrame` plus one rule: every
frame's labels are exactly `{level: <LogLevel>}` (else a `DecodeError` at `/frames/<i>/labels`).

### StubApi

`StubApi` serves `queryRange` as three series `stub_metric{series="0|1|2"}` on the grid of
`promGrid` (`data/step.ts`, the mirror of the BFF's PromQL step rule, tested against the same
`wire/fixtures/json/promql-step.json`), with values `synthLineValue(62, j, t, 100, 40)` and an empty
completeness; a range too long for the width rejects `queryInvalid`. A range query whose planned
text matches `/_bucket\b/` answers twelve cumulative buckets `stub_bucket{le}` (`le` 0.005 … +Inf,
bucket `k` = `(k + 1) × synthLineValue(62, 0, t, 100, 40) / 12`, non-decreasing in `le`), and a
query containing `topk(1000` answers `completeness.truncated: true` with the warning "results
truncated due to limit" (plan #64 §3.10, A.3). `queryInstant` answers a scalar
(`synthLineValue(62, 0, atMs, 100, 40)` at `atMs`) when the planned `valueType` is `scalar`, else
the same three series as a vector at `atMs`; `checkDataSource` resolves
`{state: 'ok', checkedAtMs: 0}`.

`queryLogs` serves a synthetic page whose entries all lie in the window `(fromMs, toMs]`:
`min(limit ?? 1000, 30)` entries 1 s apart, from `toMs` down (backward) or from `fromMs + 1 s` up
(forward), stopping at the window's edge, so a short window gets fewer (`(F, F + 1]` backward has
one entry at `to`, forward none). Entry `i` is `stub line <i>` in stream `i % 3`,
`{service_name: 'stub', pod: 'stub-<j>', level: info|warn|error}`; only streams with an entry are
listed; `cursor` is `null`. `queryVolume` returns three frames, `{level: error}`, `{level: warn}` and
`{level: info}`, on the `logGrid` grid (the log routes' step rule, `wire/fixtures/json/log-step.json`) with counts `Math.round(|synthLineValue(65, j, t, 20, 10)|)`.
Both reject `queryInvalid` for a range too long for the width.

`logLabels` returns the labels of those streams, `level`, `pod` and `service_name`, and
`logLabelValues(name)` their values (`level`: `error`, `info`, `warn`; `pod`: `stub-0`, `stub-1`,
`stub-2`; `service_name`: `stub`; any other label none), with an empty completeness
(`STUB_LOG_LABELS`, `STUB_LOG_LABEL_VALUES` in `stubData.ts`). The stub plans no completion scope,
as the server plans none; an unknown tenant is `notFound`.

`StubApi` resolves on the next microtask, rejects with `AbortError` when the signal is aborted,
returns copies, and serves the seed in `stubData.ts`: user Ada Admin (administrator), org Demo Org,
tenants Demo and Sandbox (both "not checked"), `server: null`, `canSignOut: true`, and three
organisation boards (`b-1` Service overview with three panels and a section, `b-2` empty, `b-3` with
a long title and three panels), the same in both tenants. Boards are kept in memory for the page's
lifetime and behave as the boards API does: version and etag start at `1` and grow by one per
changed save; a save of the same canonical spec is `changed: false`; a stale etag is a
`BoardConflictError`; an invalid spec is `invalid` with the fields of `checkBoardSpec`; new uids are
`b-<n>`; the list is most recently updated first. Board panels query through `queryRange` and
`queryInstant`, as against the BFF (plan #64; `Api.panelData` and `stubPanels.ts` are gone).
The `pulsus-dash.stub.folders` hook gives the boards folders (`{folders, boards: {uid: folder}}`), and
`pulsus-dash.stub.failTree` fails that many reads of the tree (`stub/folders.ts`).
`b-1` saves the time range `now-6h` to `now`; `b-3`'s queries reference the variables `region` and
`env`.

`StubApi` serves `queryRange` as three series `stub_metric{series="0|1|2"}` on the grid of
`promGrid` (`data/step.ts`, the mirror of the BFF's PromQL step rule, tested against the same
`wire/fixtures/json/promql-step.json`), with values `synthLineValue(62, j, t, 100, 40)` and an empty
completeness; a range too long for the width rejects `queryInvalid`. `queryInstant` returns the same
three series as a vector at `atMs`; `checkDataSource` resolves `{state: 'ok', checkedAtMs: 0}`.

Starred and Recent mirror the BFF's per-user lists, one for every tenant, in `localStorage`:

| Key                        | Value                                                                                                                                                                      | Absent or invalid                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `pulsus-dash.stub.starred` | JSON array of uids, in starring order; listed by title (case-folded), then uid                                                                                             | absent → `["b-1"]`; not a string array → `[]`  |
| `pulsus-dash.stub.recent`  | JSON array of `{"uid", "at"}`, newest first, at most 200; a view keeps the greater `at` (no clamp), an equal `at` puts the later write first; listed in stored order, five | absent, or any element of another shape → `[]` |

Both lists drop uids that are no longer boards (a deleted board stays stored, as the server's join
drops it). The Part B keys `pulsus-dash.stub.starred.<tenant>` and `pulsus-dash.recent.<tenant>`
are no longer read.

Test hooks, each a positive integer n in `localStorage` that makes the next n calls fail and counts
down:

| Key                              | Effect                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `pulsus-dash.stub.failSession`   | `getSession` rejects `network`                                                                                                     |
| `pulsus-dash.stub.failSignOut`   | `signOut` rejects `network` (keyboard L21)                                                                                         |
| `pulsus-dash.stub.failSave`      | `saveBoard` rejects `network`                                                                                                      |
| `pulsus-dash.stub.conflictSave`  | `saveBoard` moves the head on by one version (same spec, as if someone else saved) and rejects `BoardConflictError` (keyboard L28) |
| `pulsus-dash.stub.failStar`      | `setStarred` rejects `network` and changes nothing (`e2e:a11y-rooms` state `b-1 star failed`)                                      |
| `pulsus-dash.stub.failQuery`     | A JSON object `{ "query": text, "times": n }`, not a number: the next n `queryRange` and `queryInstant` calls for exactly that query text reject `network` ("stub: query failed") after the delay below, before planning; another text and the range store's prefetches never do (#90, #768, plan #64; `panel-editor-dialog.spec.ts` E11, E13, E15; `e2e:a11y-rooms` state `b-1 view, panel error`) |

`pulsus-dash.stub.queryDelayMs` (#90, plan #64 §3.10), a positive integer n, makes every
`queryRange` and `queryInstant` call wait n ms before it is planned; it is read on every call and
never consumed, and an abort of the call's signal clears the timer and rejects with `AbortError`.
Every call also leaves a `stub:query` performance mark with `detail` `{ kind: 'range' | 'instant',
query }` (`query` is the raw request text), which the frame-timing e2e specs read to see when a
request started. The mark of a prefetch (`priority: 'low'`: the range store's flanks and ladder,
sent once no query has run for 1 s) also holds `prefetch: true`, so a check that an input made no
request leaves it out (#768). The two keys replace #90's `panelDelayMs` and `failPanelData`.

## Boards

The [Boards page](boards.md#the-boards-page-877) is `src/pages/boards/` (`BoardsPage.tsx`, `BoardsBrowser.tsx`, `BoardDialogs.tsx`); the board page is
`src/pages/board/`; the logic they share is `src/boards/`:

| Module             | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.ts`          | `checkBoardSpec(value)`: the server's validator (`server/internal/spec`) ported to parsed JSON, same message keys, pointers and order, at most 50 errors; `canonicalJson` (keys sorted); `nextId(spec, prefix)`, with `nextPanelId` (`p-<n+1>`) and `nextSectionId` (`s-<n+1>`). The six fixture cases that only exist as raw JSON text (not JSON, trailing data, empty body, duplicate key, `6.5` and `1e2` as integers) are the server's alone                                                                                                                                                                                                                                      |
| `layout.ts`        | `COLS` 12, `ROW` 40, `GAP` 16; `GRID_LIMITS` (the server's: x + w ≤ 12, y ≤ 9 999, h ≤ 100); `fits`, `firstFree(panels, w, h)` (first free slot in row-then-column order, or `null`), `applyOp(panels, id, op)` (one cell of move or resize; blocked when it leaves the grid or overlaps), `cellPx(width)`                                                                                                                                                                                                                                                                                                                                                                            |
| `editorState.ts`   | The page reducer: the head (`Board`), the draft spec, the mode, the selected panel, the save status (including `discardFailed`) and field errors, the conflict and remote heads, the live-region text. Dirty = the draft's canonical JSON differs from the head's. No edit is taken while saving; a later read of the board replaces the draft only when it is clean. Section actions: `addSection` (at most 50), `updateSection`, `removeSection`, `toggleSection` (Edit only: saved with the board), and `addPanel {grid}` into a section (which expands it). `isCollapsed(mode, section, overrides)`: View follows the URL overrides, else the saved state; Edit follows the draft |
| `variables.ts`     | `boardVariables(spec)`: the `$name` / `${name}` references in the queries, top panels first, then each section's, distinct; `$__…` macros and names over 64 characters are not variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `queries.ts`       | `RECENT_LIMIT` (5) and `invalidateBoardLists(queryClient)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `prefs.ts`         | `BoardPrefs` (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `boardKeys.ts`     | `Shift+E` (toggle Edit, not while typing or in a dialog or menu) and `⌘S` / `Ctrl+S` (save in Edit mode, from any target)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `fieldMessages.ts` | `message_key` → the catalogue text `field.<key>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

**Board grid** (`BoardGrid.tsx`, #111). One grid serves View and Edit mode: `react-grid-layout`
2.3.0 with the 12-column, 40 px, 12 px grid (`margin` 12, `size.board-gap`; `containerPadding` 0, `rowHeight` 40,
`maxRows` 10 099), so any layout the server accepts renders and panels do not move when the mode
changes. Items are placed with transforms and sizes in CSSOM (T08-023), by React's `style`
property. The `mode` prop changes props only: drag (from the panel header's `[data-drag-handle]`)
and resize (the `se` handle) are enabled, and the handle rendered, in Edit mode only, when no save
is in flight. View mode orders the panels `(y, x)` in the DOM; Edit mode keeps the draft's order, so
a keyboard move does not move the focused panel in the DOM (entering Edit mode reorders the items,
which moves them and keeps them mounted). There is no compaction and `preventCollision` is set, so
panels never push each other and gaps stay. A pointer drop is taken only if the moved panel fits and
overlaps nothing; otherwise the grid is reset and the refusal announced. react-draggable fills a
`<style>` element through `innerHTML` when a drag starts, which Trusted Types blocks; in Edit mode
`BoardGrid` creates an empty marker element with that id first (an inert `<meta>`, since even an
empty `<style>` is an inline style under the CSP), and `Board.module.css` holds the same selection
rules.

**Chunks.** The board page is the lazy chunk of `src/pages/board/BoardPage.tsx`; the grid, with
`react-grid-layout` and its stylesheet, is the separate lazy chunk of `src/pages/board/BoardGrid.tsx`.
The board route requests it when it mounts, alongside the board's read. One Suspense boundary holds
every grid of the board (the top panels and each section's), so they appear together: until the
chunk arrives the board shows an empty, `aria-busy` container, and no grid is placed above another
that has not yet loaded (a panel below the fold never sees the viewport and never queries, T07-012). Both are listed in `bundle-budgets.json` and checked against
the 125 KB brotli `lazyChunk` budget (sizes in [JavaScript supply chain](supply-chain.md#react-grid-layout);
after #111 the board chunk is 16 788 bytes and the grid 18 112).

**Panel editor** (`PanelEditor.tsx`, #90; IA-015, T08-017). The editor is the kit's `ModalDialog`
with `size="workspace"` (owner decision 2026-12-01; the widget editor, `WidgetEditor.tsx`, uses it
too): a window that fills the viewport less `--size-dialog-workspace-inset` (24 px) a side, 16 px
(`--size-dialog-workspace-inset-sm`) under 720 px wide, at most `--size-dialog-workspace-width`
(1600 px) wide, with no drag handle or resize affordance, over the kit's `--backdrop`. The title
and the foot stay put and the body fills the rest. The page renders it while Edit mode has a
selected panel (`key` = the panel id, so a switch remounts it); Done, Escape and a backdrop click
dispatch `select(null)`, and the draft is never reverted.

Its body is a workspace (`[data-editor-workspace]`), then Remove panel, a mirror of the page's save
status (`role="status"`, "Save status": the board behind is `aria-hidden` while the modal is open)
and Done. The workspace's DOM order, which is also its Tab order, is: `PanelPreview`, the **Preview
height** splitter, Query language and the queries (`[data-editor-queries]`), the **Column width**
splitter, then Title, Visualisation and its options (`[data-editor-options]`).

- **1200 px wide and up:** two columns. The left column (`--editor-main-share`, 62 % by default)
  holds the preview, at `--editor-preview-share` of the column's height (40 % by default, at least
  `--size-editor-preview-min`, 280 px), over the queries; the right column holds the options. The
  queries and the options scroll on their own.
- **Under 1200 px:** one scrolling column. The preview is sticky at its top at 35 % of the
  workspace's height, and the splitters are hidden.
- **Splitters** (`EditorSplit.tsx`): APG window splitters (`role="separator"`, focusable, value in
  per cent). A pointer drag moves them; the arrow keys step 2 % (Shift: 10 %); Home and End go to
  the bounds (preview 15–80 %, left column 40–75 %). The splits are kept in `sessionStorage`
  (`pulsus-dash.editor.splits`), or in module memory when storage fails, so the next editor in
  the session opens with them. The page writes them as custom properties on the workspace
  (`style.setProperty`, no inline style attribute).
- **Query editors:** at least 3 lines tall, they grow with their text up to 40 % of the left
  column (of the workspace when narrow) and then scroll; long lines soft-wrap (the `wrap` prop of
  `QueryEditorHost`, CodeMirror's `lineWrapping`), so there is no horizontal scrollbar. The host
  sets `--query-editor-max-height: none`, which the editor theme reads inside its shadow root, so
  the host, not CodeMirror's scroller, caps and scrolls. The host is `resize: vertical`; once
  dragged, its own height holds and the cap no longer applies. An expression ref stays a one-line
  field.

Focus return: when `selected` goes from an id to null in Edit mode, `BoardEditor` calls
`focusAfterEditor(document, id)` one animation frame later (after the overlay's own restore),
which focuses the panel's `[data-panel-menu]` button, else the toolbar's `[data-board-add]` Add
panel.

**Render scope** (#111; PRF-005, T05 §4.3). The panels stay mounted across View and Edit mode,
and a mode change renders none of them:
- **One grid.** `BoardGrid` is the same component, with the same per-panel keys under the same
  parent, in both modes (above), so entering or leaving Edit mode changes its props, not the
  component tree.
- **The mode is not a panel prop.** `BoardEditor` provides it through `BoardModeContext`
  (`boardMode.ts`). In `PanelFrame` only two small components read it: `PanelHeader` (the
  `data-drag-handle` attribute) and `PanelLayoutTool` (Move or resize). A mode change renders those,
  not the panel's body, menus or chart frame.
- **Memoised panels.** `PanelFrame` is `memo(forwardRef(…))`. `BoardEditor` passes stable `onEdit`,
  `onKeyOp`, `onDuplicate` and `onRemove` callbacks (`useCallback` over the reducer's `dispatch`).
  The reducer keeps the object of every panel an action does not touch.

So entering Edit mode (Edit board, Shift+E, or Edit panel from a View-mode Panel menu) unmounts and
mounts no panel and renders none, and opening, editing in and closing the panel editor render only
the edited panel (its `selected`, `panel` and `runText` props change). Opening the editor from the
Panel menu and the toolbar's Edit board dispatch inside `startTransition`, so React renders the
dialog and the Edit chrome in slices that yield to the browser; what is committed is the same.
Since #752 the editor is an on-demand chunk: on a cold open the transition renders its loading
shell, and the editor itself, when its chunk arrives, is rendered in a second transition
(`LazyDialog`), so it too renders in slices ([code splitting](code-splitting.md)).
Shift+E, Add panel and a board link's Edit state stay synchronous. A refused pointer drop resets the
grid (a new `react-grid-layout` instance), which mounts its panels again.

`BoardRenders.test.tsx` counts each panel's renders, mounts and unmounts through its
`PanelFullScreen` (a `useEffect` cleanup spy). It fails if:
- entering Edit mode, by Edit board or from View mode, unmounts or mounts a panel, or renders one
  more than once;
- opening the editor from View mode renders another panel;
- opening, typing in or closing the editor in Edit mode renders another panel;
- leaving Edit mode unmounts or mounts a panel.

The scenario's long tasks are measured by `bench:rooms-long-tasks`
([Build, test and CI](../development/build-and-ci.md)).

`PanelPreview` (`PanelFrame.tsx`) renders the editor's run through the board panel's own path,
`usePanelRun` → `panelView` → `PanelBody` → `ChartFrame` ([Boards: panel runtime](boards.md)). The
dialog's run and the panel behind share one TanStack key (the same run text, and the panel's body
width from the board's width store), so the preview adds no request. For PromQL the Query field is
`PanelQueryField` (the PromQL editor, the picker and Run query); a query runs on Run, the Run keys
or leaving the field, not on typing (plan #64 §4.4). What a change shows:

| Change | In the change's commit | Then |
|---|---|---|
| Title | the preview title and the chart spec; no request | drawn in the next frame |
| Visualisation | the same result drawn with the new vis (or a message); never a request | drawn in the next frame, also after a Logs message |
| Query typed | the draft only; "Press Shift+Enter or Run query to update the preview." | nothing runs |
| Query run, key already fresh in this window epoch | the cached result; no request | drawn in the next frame, also after an error |
| Same, not cached | one request, shared with the panel behind; `Loading` | the chart, or the error view (no retry) |
| Run again before a result | the newest key, or the same key cancelled and rerun | only the newest result renders |
| Language → LogQL | the text kept and run as LogQL ([LogQL panels](boards.md#logql-panels-67)); no PromQL request | the LogQL field mounts a frame after the change |

**Chart readiness** (`ChartFrame.tsx`, #90; [ADR-0019](../../designs/adr/0019-chart-frame-drawn-event-and-frame-id.md)).
`ChartFrame` takes `pending` (shown over the frame) and `sizeMemo`. `pending` stays until the
engine's `drawn` event reports a complete draw at the size last applied; it shows again on every
resize (a zero size included, since setting the canvas size clears it), on a DPR change, on a new
engine frame (a switch to or from Stat), on a kind change of a kept frame (the engine clears its
canvas) and on unmount. Changes from the observer, the DPR callback and the engine's frame callback
are committed with `flushSync`, so they show before that frame's paint. A new `fill` frame is
sized at once from `sizeMemo.current` (the host's last non-empty observed size) and an equal
observed size is then skipped, so a re-created frame draws in its first animation frame. Every
`PanelBody` caller holds its own memo above `ChartFrame`: the board panel (`PanelFrame`), full
screen (`PanelFullScreen`, kept across close and reopen) and the preview. The preview measures an
always-mounted host element (`[data-preview-host]`) with its own observer, so its memo is current
while a message shows, on a fresh dialog too. `PanelChart` passes the panel's `Loading` as
`pending`, so no panel ever paints a blank canvas. Explore and the gallery pass neither prop and
keep their behaviour. Each frame has a diagnostic id (`f1`, `f2`, …): the host's `data-frame-id`,
`FrameInit.id`, and `detail.frame` of the engine's `chart-draw` measures; it is for tests and
traces only.

**Saving.** Save checks the draft with `checkBoardSpec` first (field errors open the editor on the
first panel they point into), then calls `saveBoard` with the head's etag. A 409 opens the conflict
dialog (save again with the other version's etag, or load it); `invalid` shows the field errors;
`notFound` and network failures keep the draft and leave Save enabled. The query cache entry of the
board is set from the response and the board list is invalidated. **Discard** reads the head
again with `staleTime: 0`; until that read settles, Edit is read-only exactly as while saving
(toolbar, layout buttons, grid and editor fields disabled; `⌘S`/`Ctrl+S` and `Shift+E` ignored), so
the response's `loaded` and `exitEdit` cannot replace an edit or race a save.

**Failed reads.** Only a failed first read replaces the page (`Board not found` or the generic
error). A failed later read (an invalidation or refetch with the board already loaded) keeps
`BoardEditor` mounted, so the draft and the unsaved-changes guard stay; a notice says the board was
deleted elsewhere (`notFound`) or could not be reloaded (anything else), and clears on the next
successful read.

**Panel ids.** New panel ids are `p-<n>` above the largest `p-<n>` among panel and section ids
(ids are unique across both), computed with `BigInt`; when that does not fit the 40-character id,
the lowest free `p-<n>` is used.

**Sections** (`BoardSection.tsx`). Each section is a `<section data-section>` labelled by its `h2`,
whose button (`aria-expanded`, `aria-controls` the grid) collapses or expands it, then the panel
count; in Edit mode the heading row adds **Section `n` title**, **Add panel to `<title>`** and
**Remove section `<title>`**. A collapsed section renders no grid, so its panels mount no
`PanelFrame` and create no panel query (T07-012). In View mode a toggle writes a URL
override (below) only when it differs from the saved state, with `replace`; entering Edit mode by
any path clears the overrides, so Edit starts from and saves the saved state. A section title's
field error shows under the field, not under the status line.

**Filter bar** (`BoardFilterBar.tsx`). A group "Board filters" between the Context summary and the
toolbar, in both modes: a chip per `boardVariables(draft)` name, a chip per filter in URL order, and
`+ Filter`. Each opens a popover dialog (Value, Apply and Clear or Remove filter; or Label, Value,
Add and Cancel). Checks run in order and the first error shows under its field with the dialog
open; a budget refusal (`url.tooLong`) shows under Value. Each submit is one history entry.

**Board URL parameters** (`src/state/boardParams.ts`, `src/state/useBoardParams.ts`; IA-022,
ADR-0017). The board's own parameters live in the Context's `rest` pairs, read and written only
here:

| Parameter                                 | Meaning                                                  | Rules                                                                                                                     |
| ----------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `var-<name>`                              | a variable's value                                       | name as `VARIABLE_NAME`; value 1–200 code points; the first occurrence wins                                               |
| `f=<label>=<value>` (repeated)            | a `+ Filter` filter                                      | label `^[A-Za-z_][A-Za-z0-9_.]{0,99}$`; value 1–200 code points; at most 20 (`MAX_FILTERS`); a repeated label is ignored  |
| `collapse=<id>`, `expand=<id>` (repeated) | View-mode overrides of a section's saved collapsed state | id as a spec id; an id in both is ignored; ids the board does not have are ignored and dropped at the next override write |

Invalid pairs are ignored (and kept until the next write of their kind); writers emit canonical
pairs sorted by key, so a written URL reads back unchanged. `useBoardParams(sectionIds)` returns
`params`, `setVar` and `setFilter` (push) and `setSectionOverride` and `clearSectionOverrides`
(replace). Every write is held to `MAX_REQUEST_TARGET` (4 096 bytes of path and search, half the
smallest request-line limit common in proxies): `setVar` and `setFilter` refuse a value with
`'url.tooLong'` and do not navigate when the path and search without overrides, plus the
`overrideReserve` of the board's section ids (`'&collapse='` and the id, for each), plus
`SHARE_RESERVE` (96 bytes: Copy link's absolute `from`/`to` are at most 2 × 27 bytes longer than
`now`) would exceed it. Removing a value is never refused. An override write re-checks the actual
URL plus `SHARE_RESERVE`. Copy link (`ShareLinkControls`) carries the board's `rest`, so it
reproduces variables, filters and overrides, and refuses a hand-made link over 4 096 bytes
("This link is too long to share. …").

**Starred and Recent** (`src/boards/prefs.ts`, `SidebarBoards.tsx`, `StarToggle.tsx`; IA-021).
`Providers` creates one `BoardPrefs` per app (`createBoardPrefs(api, queryClient)`), connects its
channel in an effect whose cleanup closes and disposes it; a later `connect()` reactivates it, so
the StrictMode replay (setup, cleanup, setup) leaves it working. `useBoardPrefs()` reads it.

- **Views.** The board page calls `recordView(tenant, uid)` once per opening. Each view is stamped
  `at = max(floor(now), last + 1)`, strictly increasing within the app even if the clock steps
  back, and sent at once (requests may overlap), with a 10 s timeout (`VIEW_TIMEOUT_MS`) that
  aborts it. The server keeps each board's greatest time, so, while the stamps fall inside the
  server's window (now − 1 day … now + 5 min), Recent follows navigation order within one app
  instance whatever order the requests commit in. A stamp outside the window (a clock off by more
  than that) is clamped to its edge, and such views order by the server's transaction start time,
  best effort: a transaction that starts first can commit last. Across browsers or app instances
  the order is best effort, by each one's clock, subject to skew (D-RECENT-window). Success invalidates `['recent']` and tells other tabs; `notFound` is ignored; an
  ambiguous failure (the timeout, `network`, `unknown`, `unavailable` — a 503) arms one reconciliation per app at the
  send + 15 s (`VIEW_TIMEOUT_MS` + `RECONCILE_DELAY_MS`), re-armed to the latest due time when
  several are pending, which invalidates `['recent']` and tells other tabs once.
- **Other tabs.** `BroadcastChannel('pulsus-dash.board-prefs')` carries `{kind: 'starred' |
'recent'}`; a message invalidates that list. Without `BroadcastChannel` nothing is posted.
- **Focus.** `useStarred` and `useRecent` set `refetchOnWindowFocus: 'always'`, so both lists
  refetch whenever the tab becomes visible again, however fresh they are: another browser's
  changes show then.
- **Star toggle.** The press shows the new state at once; further presses are ignored until it
  settles; then `starredChanged()` invalidates `['starred']` and tells other tabs. A failure
  restores the state and shows "Could not update Starred. Try again." in a visible live region
  (`.starStatus`) after the star.

Sidebar links carry the time Context (`from`, `to`, `refresh`) but none of a board's own
parameters.

**Saved time and the guard.** Board links pass `BOARD_LINK_STATE` (`{applySavedTime: true}`,
`SidebarBoards.tsx`); on the first load with that state the board's `spec.time` is applied with a
`replace`, and the history entry's state is cleared, so a reload or a deep link keeps the URL's time
(IA-022), unless the user has already left for another page: the navigation would take them back
(#774). `useBlocker` asks before in-app navigation to another path while the draft is dirty (time
and refresh changes keep the path, so they never ask); `beforeunload` is registered while dirty.

## Text and formatting (T08-027)

Every string is in `src/i18n/messages.en-GB.ts`, in the catalogue of its own page (`messages.<page>.ts`) or, if the
start of every page shows it, in `messages.start.ts`: [which one](code-splitting.md#the-words) (the development
galleries' own are in `src/dev/messages.ts`, which no production build holds); `t(id, values)` fills `{name}`
placeholders and an unknown id is a type error. `src/i18n/format.ts` is the only place `Intl` formatters are created
(locale en-GB, 24-hour time): `formatDate` (19 Nov 2026), `formatTime` (12:03:00), `formatRange`,
`formatRangeShort` (12:03 – 13:03 GMT), `formatZone` (Europe/London (GMT)) and `describeRange`; for
charts, `formatValue` (`2.84 s`, `1.2k rps`, `1.5 GiB`; rules in [Charts](charts.md#numbers-vl-012-t08-027)),
`formatHourMinute` and `formatDayMonth`; for the log stream, `formatLogTime`
(`2026-01-01 00:58:20.000`, built from `formatToParts`, [Log stream](logs.md#rows)).

## Adding a page or a search key

- **Page:** add the importer to `routeModules`, a route with `lazy` under `t/:tenant` in
  `createRoutes`, a sidebar item if it is a destination (with its route ids for `aria-current`),
  messages, and the page's checks: it must call `usePageTitle`, pass axe, and be operated by the
  keyboard script.
- **Search key:** never read it with `useSearchParams`. Add a typed reader and writer in
  `src/state/` beside `contextSearch.ts` (validate, default, canonicalise), call it from the tenant
  loader's normalisation, and add round-trip tests.

## Headers and CSP (T18-001, T18-004, T18-005, ADR-0014 §9, ADR-0016, ADR-0042)

`config/headers.ts` holds the production headers that `vite preview` sends; the BFF sends the same
values (and `Reporting-Endpoints`, HSTS and `Permissions-Policy`), and `e2e:bff-headers` checks the
served CSP equals `CSP` here: the ADR-0014 §9 CSP (`script-src 'self'`, `style-src 'self'`, Trusted Types required), COOP
`same-origin`, COEP `require-corp`, CORP `same-origin`, `nosniff` and the referrer policy. Asset
integrity is verified by the BFF before serving (ADR-0016); the browser loads no import map and no
per-module SRI. The build emits no inline script or style: React sets styles through CSSOM, and the
one rule React Aria would inject as an inline `<style>` (`touch-action` for pressable elements) is in
`styles/global.css` instead, with `main.tsx` marking it as installed. The dev server sends COOP and
COEP only. `e2e:csp-violations` checks every page and overlay for CSP and Trusted Types violations
and that the page is cross-origin isolated; `e2e:asset-origin` and `e2e:font-origin` check that
every request, fonts included, stays on the app origin.

### Trusted Types policies and workers (T18-005, T03-026, ADR-0026, ADR-0042)

The CSP requires Trusted Types for scripts and names exactly three policies, with no default
policy and no `'allow-duplicates'`:

```
trusted-types pulsus-sanitised pulsus-engine pulsus-app-workers
```

| Policy | Module | Admits |
|---|---|---|
| `pulsus-sanitised` | `src/security/trusted-types.ts` | sanitised HTML only (`createHTML`) |
| `pulsus-engine` | `src/engine/wasm/workers.ts` | the chart engine's three worker scripts of the build (render, pool, ST render; `src/engine/wasm/workerUrls.ts`) |
| `pulsus-app-workers` | `src/workers/policy.ts` | the application worker scripts of the build (`src/workers/urls.ts`): the table view worker, the histogram worker, the backtest's shard worker, the dashboard importer and the reader of traces ([traces](traces.md)) |

`new Worker` is a Trusted Types sink, so under the production CSP a worker starts only from a URL
one of the two worker policies admits. Each worker policy has only `createScriptURL`. It resolves
its argument against the page and returns it only when it is exactly one URL of its own list.
Anything else throws a `TypeError`: another path, origin or port, a listed URL with a query or
fragment, `blob:`, `data:`, `javascript:`, or the other policy's URLs.

`src/workers/policy.ts` creates `pulsus-app-workers` when the module is evaluated. `main.tsx`
imports it first, so the name is taken before any lazy chunk or other script runs, and a second
`trustedTypes.createPolicy('pulsus-app-workers', …)` throws. Without Trusted Types (a browser
without them, or the dev server, which sends no CSP) the same check runs on the plain URL.

**Starting an application worker.** Call `spawnAppWorker(name)` from `src/workers/policy.ts`. It
starts a module worker named `dash-<name>` (for example `dash-table`), so it shows by name in the
browser's developer tools. Callers never pass a URL. The table view (`vis/table/viewClient.ts`) and
the histogram (`vis/transforms/histogramClient.ts`) use it in their default environments; their
tests replace the worker through `setTableViewEnv` and `setHistogramEnv`. A worker that cannot
start (its constructor throws) or that fails (an `error` event, or an error reply) fails the run
with the client's worker error, and the next run tries a new worker. There is no silent fallback
to the main thread above a client's main-thread limit (2 000 rows for the table), so a refused
worker cannot hide a broken CSP.

**Adding an application worker** takes one line and no CSP change. Write the worker as
`src/<area>/<name>.worker.ts`, add its URL import to `src/workers/urls.ts` and its name to
`APP_WORKERS`, then call `spawnAppWorker('<name>')`:

```ts
// src/workers/urls.ts
import backtest from '../alerts/sim/backtest.worker.ts?worker&url';
import importer from '../import/importer.worker.ts?worker&url';
import trace from '../traces/read/trace.worker.ts?worker&url';
import table from '../vis/table/table.worker.ts?worker&url';
import histogram from '../vis/transforms/histogram.worker.ts?worker&url';

export const APP_WORKERS = { table, histogram, backtest, importer, trace } as const satisfies Readonly<
  Record<string, string>
>;
```

The backtest's shard worker (`backtest`, #673) is started up to four times per backtest by its
pool (`src/alerts/sim/pool.ts`, [alerts: the shard pool](alerts.md#the-shard-pool-673)); it reads
the joined series from SharedArrayBuffers on this cross-origin-isolated page, and a pool whose
worker fails or cannot start puts the backtest in error, with no main-thread fallback above its
limit (500 000 samples).

A worker returns data, never user-facing text: it must not import `i18n/t` or the message
catalogue, which would add the whole catalogue to its bundle. The main thread resolves the text.
The table worker replies with each invalid filter's catalogue id and values (`viewCore.ts`
`tableViewCore`; `view.ts` `resolveView` makes the messages), and the histogram worker gets its
group-name texts with the run (`histogramNames`). `ci:worker-allowlist` fails on a worker chunk
that holds the catalogue.

Vite resolves each `?worker&url` import at build time to the hashed, same-origin worker entry of
that build, so a missing worker fails the build. A worker whose module lives under
`src/engine/wasm/` is an engine worker and goes in `src/engine/wasm/workerUrls.ts` instead. Every
other worker is an application worker.

**Bundles.** Application worker bundles are `assets/app-<name>-<hash>.js` (for example
`assets/app-table.worker-<hash>.js`), and their shared chunks are `assets/app-<hash>.js`. They count
in the `ci:bundle-size` budget for all client assets except the engine, never in the engine rows.
Engine workers keep `assets/dash-engine-<mode>-*` (`vite.config.ts` `worker.rolldownOptions`).
Like every asset, they are verified by the BFF against the signed manifest before it serves them
(ADR-0016).

**Gates.**

| Gate | What it checks | Where |
|---|---|---|
| `unit:app-worker-policy` | `pulsus-app-workers` admits both listed URLs and refuses the cases above with a `TypeError`; a second creation throws; `spawnAppWorker` passes `{type: 'module', name: 'dash-<name>'}` | `src/workers/policy.test.ts` |
| `unit:worker-policy` | `pulsus-engine` admits its three URLs and refuses the application worker URLs | `src/engine/wasm/workers.test.ts` |
| `unit:worker-sink-lint` | the `security/worker-sink` ESLint rule (`ci:lint-ts`, every `src/` file): `new Worker` only in the two policy modules and never with `new URL(…, import.meta.url)`; `?worker` and `?worker&url` imports only in the two URL modules; no `new SharedWorker`, `navigator.serviceWorker.register` or `importScripts`; `createPolicy` only in the three policy modules; no import between `src/workers/` and `src/engine/`, either way | `scripts/worker-sink-lint.test.ts`, `eslint/security-plugin.ts` |
| `ci:worker-allowlist` | on each build's module graph (`dash-module-ids`): the two lists are disjoint, every `src/**/*.worker.ts` is on one, the built worker entries are exactly the listed ones, application workers are `assets/app-*` and engine workers `assets/dash-engine-*`, and no worker chunk holds the message catalogue (`worker-catalogue`); each finding names the source file | `npm run worker-allowlist` (`make client-check`, on `dist` and `dist-http`) |
| `e2e:csp-violations` (application workers) | W1: a 10 000-row board table sorted by a header click under the production headers starts exactly one `app-table.worker-*` worker, which receives the `view` request, with no violation and no main-thread task over 50 ms. W2: a page script cannot create `pulsus-app-workers`, and `new Worker` with the table worker's URL as a string, with `?x`, or with a `blob:` URL throws a `TypeError` and starts no worker. W3: a histogram of about 10⁶ samples starts one `app-histogram.worker-*` worker with no violation | `e2e/csp-violations.spec.ts` |
| `bench:table-dom` | the 10 000-row sort's time under the production headers, through the table worker; a run whose sort did not reach the worker fails | `e2e/bench-table-dom.spec.ts` |

The BFF's `documentCSP` (`server/internal/gateway/assets.go`) is byte-identical to `CSP` in
`config/headers.ts`. `unit:CSP` (`config/headers.test.ts`), the gateway header tests and the BFF's
public-URL self-check compare it with ADR-0042 decision 5. A proxy that serves the older CSP
without `pulsus-app-workers` is reported by the self-check as `headers_stripped` for
`Content-Security-Policy`.

## Limits

- Panel queries (`http` mode shows "Runs
  when PromQL support lands"; #64, #67), command palette, alert count or AI dock yet.
- Boards: no undo or history, no reordering of sections or moving panels between them, variables
  and filters do not change queries yet (#64).
- The data-source line shows the check, but nothing retries it before the cached result goes
  stale (60 s).
- Day and week units are fixed 24 h and 7 × 24 h durations; only `now/d` and the calendar follow DST.
- Layouts are designed for desktop widths (1440 px reference); narrow layouts are later work.

## Design references

D9 ([designs README](../../designs/README.md)), [ADR-0014](../../designs/adr/0014-typescript-react-web-client.md),
[ADR-0016](../../designs/adr/0016-asset-integrity-verified-by-bff.md),
[ADR-0017](../../designs/adr/0017-react-router.md),
[ADR-0019](../../designs/adr/0019-chart-frame-drawn-event-and-frame-id.md),
[ADR-0026](../../designs/adr/0026-engine-csp-and-worker-policy.md),
[ADR-0042](../../designs/adr/0042-app-worker-policy.md);
[ADR-0015](../../designs/adr/0015-go-bff.md);
[02 Information architecture](../../designs/product/02-information-architecture.md) (IA-002, IA-003,
IA-006, IA-015, IA-016, IA-020, IA-021, IA-022, IA-023),
[04 Surfaces](../../designs/product/04-surfaces.md) §4.3 (SRF-014, SRF-016, SRF-017, SRF-020, SRF-026),
[03 Interaction model](../../designs/product/03-interaction-model.md) (INT-015, INT-032),
[08 Visual language](../../designs/product/08-visual-language.md) (VL-001, VL-010, VL-017, VL-021),
[09 Performance contract](../../designs/product/09-performance-contract.md) (PRF-005, PRF-008, PRF-030
client half, PRF-033);
[T01](../../designs/technical/T01-frontend-architecture.md) (T01-007, T01-008, T01-010),
[T07](../../designs/technical/T07-scene-query-planner.md) (T07-012, collapsed sections do not query),
[T02](../../designs/technical/T02-vis-engine.md) (T02-004),
[T03](../../designs/technical/T03-browser-runtime.md) (T03-001, T03-013, T03-014, T03-017, T03-026),
[T08](../../designs/technical/T08-dom-component-kit.md) (T08-005, T08-007, T08-008, T08-010, T08-022,
T08-015, T08-017, T08-018, T08-021, T08-023, T08-024, T08-027), [T18](../../designs/technical/T18-security.md)
(T18-001, T18-002, T18-004, T18-005),
[T04](../../designs/technical/T04-wire-format-and-data-plane.md) (T04-005, T04-010; §4.3 `log_lines/1` for `LogFrame`),
[T06](../../designs/technical/T06-bff-architecture.md) (T06-025),
[T05](../../designs/technical/T05-testing-and-performance.md) §7.1 (`ci:worker-allowlist`,
`unit:worker-sink-lint`, `unit:app-worker-policy`, `e2e:csp-violations`, `bench:table-dom`),
[T09](../../designs/technical/T09-query-editors.md) (T09-009).
