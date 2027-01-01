# Code splitting: what loads when

The client is one entry chunk, the route chunks and a set of dynamic entries that load only when a
view needs them. This page says which code loads at which point, how the on-demand loads keep the
page steady, which build checks hold the split in place and how to measure it. The budgets
themselves are in [Build, test and CI: bundle budgets](../development/build-and-ci.md#bundle-budgets).

Designs: [PRF-009](../../designs/product/09-performance-contract.md#prf-009--core-bundle-size-and-lazy-loading)
(workbenches, editors and the engine lazy-loaded),
[PRF-033](../../designs/product/09-performance-contract.md#prf-033--bundle-size-and-dom-room-gates)
(the bundle-size gate), [ADR-0014 §8](../../designs/adr/0014-typescript-react-web-client.md)
(bundle budgets) and [ADR-0024](../../designs/adr/0024-markdown-runtime-dependencies.md) (the
Markdown packages).

## The layers

| Layer | What | When it loads |
|---|---|---|
| Initial | `index.html`'s static closure, one chunk (`INITIAL_GROUP`, #263): React, the router, the shell, the API client, [the words of the start](#the-words) | the first request |
| Route | each page (`app/routeModules.ts`): `BoardsPage`, `BoardPage`, `PromPage`, `LogsPage`, `RulesPage`, `RuleEditorPage`, `AdminPage` | on navigation, or on hover and focus of a link to it (`preloadRoute`) |
| Boards in the menu (#877) | `BoardTree` (`shell/tree/`) with its menus | when the browser is idle after the first load, on a board's page once a panel has sent its query (`shell/afterBoard.ts`: at most 2 s after the board, 10 s in all), or as the pointer or the focus reaches Boards; in the collapsed menu only then |
| The Boards page (#877) | `BoardsBrowser` (`pages/boards/`), which shares the tree's model, menus and dialogs | with the route, which is in the initial load |
| A board's place in the header (#877) | `BoardPlace` (`shell/tree/`) | on a board's page, when the menu's tree may load |
| The menu's dialogs (#877) | `TreeDialogs` (`shell/tree/`) with `BoardDialogs`, also for the Boards page and a board's header; Move also from the alert dialogs of a personal board (#879) | when a row's menu or "+" opens, or F2 or Delete asks for one |
| Importing dashboards (#888) | `ImportDialog` with `ImportReport`, `BoardReportDialog`, and the worker `app-importer.worker` with the converter (`pages/import/`, `import/`) | when somebody asks to import, or drops files on the Boards page; the worker with the first file |
| Board grid | `BoardGrid` (react-grid-layout) | as the board route's module arrives (#652) |
| Panel kinds | the Text widget's Markdown (`TextMarkdown`), the geomap host (`GeoMapFrame`) and scene, the 3D workspace | as a panel of that kind mounts |
| A panel's description (VIZ-152) | `TextMarkdown`, the Text widget's chunk with the Markdown renderer | as somebody presses the first description's button; until then the plain text stands there |
| Query languages | `editor-*` chunks: the PromQL and LogQL languages (`LANGUAGES`, `useQueryLanguage`) | PromQL at route start on Query › PromQL and on a board, beside the board's read (#649), unless a cached copy of that board (the page's board query cache) shows no PromQL panel (#752). Another language (LogQL) starts as its first panel mounts |
| Traces | `TracePages` (`pages/traces/`), the one route of `query/traceql/*`, then the page of the address (`FindPage`, `OnePage`, `TwoPage`, `MapPage`), each a chunk of its own; `api/http/traces.ts` when a page asks for it. They say "Not built yet", and nothing leads to them | on navigation |
| Decoder of log answers | `logs-*` (`api/http/logs.ts`) with the LogQL scanner | with the LogQL page's route, and beside the first request for log lines or a volume; see [below](#the-decoder-of-log-answers) |
| Query editor UI | `editor-ui-*` chunks: the CodeMirror editors (`src/editor/editor.ts`, `logqlEditor.ts`), named apart from the languages by `vite.config.ts` (still `editor-*` for the editor closure) | as a query field renders (Explore, the panel editor) |
| On demand (#752) | the panel editor (`PanelEditor-*`), the widget editor (`WidgetEditor-*`), the log stream (`LogStream-*`) and a panel's alert window and dialogs (`PanelAlertDialogs-*`) | when the user starts that work; see below |
| Engine | `dash-engine-*` | after the first paint of a chart route (`chartWarmup.ts`) |

A board with only Text panels therefore loads the board route, the grid, the Markdown chunk and
the shared chunks they import, and no query editor UI, panel or widget editor, log stream or
alert-editing chunk. Opened cold (never seen on the page), it may load the PromQL language's
`editor-*` chunks, which the route starts before it knows the board; opened again from the page's
cache, it loads none.
`e2e:lazy-load text board` (`e2e/widgets.spec.ts`) checks that in a browser, and the board-load
baseline (`e2e/fixtures/board-load-baseline.chromium.json`) lists every request of such a board.

## On-demand loads (#752)

Each on-demand view follows one pattern, so it neither leaves a blank frame nor moves the layout:

- **A preload on intent.** The import starts before the view renders, at the first sign the user
  is going there, and again (a no-op once loaded) when it renders:

  | View | Module | Started by |
  |---|---|---|
  | Panel and widget editors | `pages/board/lazyEditors.tsx` (`preloadBoardEditors`) | Edit mode (Edit board, a link into Edit mode, Duplicate or Remove from a panel menu); a panel's Edit, or the Inspector's Edit query, with the click |
  | Log stream | `logs/LazyLogStream.tsx` (`preloadLogStream`) | a LogQL stream panel's mount, beside its first query |
  | Alert window and dialogs | `pages/board/PanelAlertAuthoring.tsx` (`preloadPanelAlertDialogs`) | the panel menu opening (its alert items render); any authoring request (the menu, the Inspector's Create alert, an alert's Compare or Re-sync) |

- **The dialog's shell while loading** (`pages/board/lazyDialog.tsx`, `LazyDialog`). The editors
  and the alert dialogs are modal dialogs over the board. Until a chunk arrives, the dialog's
  modal shell shows at once: its title (`Edit panel`, the widget's edit title, or `Alert editing`),
  `aria-busy`, the focus inside it (React Aria's modal contains it), "Loading editor…" and Cancel.
  Cancel, Escape or a click outside end the request the moment the close is asked, before the
  shell's exit animation plays; a chunk that arrives during the exit or later opens nothing
  (`LazyDialogRace.test.tsx`). Once the exit has played, the editor's `onClose` or the authoring
  `close` runs and the slot unmounts; focus returns to the panel's menu button. When the chunk
  arrives first, the real dialog takes the shell's place and the focus moves into it
  (`BoardLazyDialogs.test.tsx`, for the panel editor, the widget editor, Add alert… and Promote
  thresholds to alerts…).
- **A failed import in the same shell.** The shell shows the notice (`board.editorLoadFailed`,
  `alerts.panel.loadFailed`): the board's changes are kept while the page is open. It offers Retry
  (a `DialogLoader` forgets a failed import, so Retry imports again) and Close, which returns to
  the board with its draft, still in Edit mode and still saveable. It never asks for a reload,
  which would lose an unsaved draft.
- **Retry and the browser's module map.** The editors, the alert dialogs and the log stream load
  through one loader, `chunkLoader` (`app/chunkLoader.ts`). Retry calls the same `import()` URL; the
  HTML standard lets an engine keep a failed module fetch for its URL, so recovery of the script
  depends on the engine. `e2e:lazy-load retry` (`e2e/board-promql.spec.ts`, production build) aborts
  the editor's chunk, a chunk it imports statically (`PanelQueryField-*`), the script and stylesheet
  of `PanelEditor-*`, and the scripts and stylesheets of the alert window (`PanelAlertDialogs-*`,
  `SeriesMatcher-*`, `condition-*`); it checks the notice, restores the network and presses Retry.
  The dialog opens, each stylesheet has one link with its rules, and a rule of each dialog's own
  stylesheet is applied. That is proven on the pinned Chromium only; Firefox and WebKit follow in
  #462. Where an engine keeps a failed script, Retry fails again and the notice stays; Close still
  returns to the board with the draft, which saves, after which a reload is safe. The stylesheets are
  the next section's.
- **The log stream** (`LazyLogStream`) renders the module's own component once its chunk has
  arrived, so a late chunk never remounts a scrolled stream. Until it arrives it shows the
  stream's own pending line (`logs.loading`) in the panel's message style inside the stream body,
  which the grid has already sized; a failed chunk shows `panel.logs.loadFailed` there (the
  board's changes are kept while the page is open) with Retry, through the same loader.
- **Focus after an alert dialog closes.** The dialog's own restore target can be gone: the menu
  item or the alert list's button that opened it, or the loading shell that held the focus as the
  chunk arrived. When the authoring request closes (`BoardPage`), focus that is lost goes back to
  the panel's menu button (`refocusIfLost`, `editorFocus.ts`), for Add alert…, Promote thresholds
  to alerts… and the alert list's Compare and Re-sync, loaded or through the shell.
- **Loaded once per page.** A `DialogLoader` keeps the loaded component, so a later open renders
  the dialog directly, with no shell. The board test kit loads them before each test file
  (`boardTestKit.tsx`); `BoardLazyDialogs.test.tsx` holds and fails the imports
  (`DialogLoader.reset`) to cover the shell, the cancel, Retry and Close.

Query › LogQL imports `LogStream` statically: its first view is the stream. The rule editor page
imports the alert-editing modules statically: they are that route's first view.

### The decoder of log answers

Log lines, LogQL metric results and volumes are decoded by `api/http/logs.ts`, which only pages and
panels with logs need. `logDecoder` (`api/http/logDecoder.ts`, a `chunkLoader`) loads it:

- **Never in the request's way.** `HttpApi.queryLogs` and `queryVolume` start the import and send the
  request in the same step. The answer is decoded once both are in. The LogQL page's route starts the
  import together with the page's own chunk, so a hover over the menu item loads both.
- **A failed import is tried again**: once by the same request, whether it failed before or after the
  answer came, then by the next request.
- **A decoder that stays away has its own error**, `partNotLoaded`: "A part of the page could not be
  loaded. A new version may have been released: save your changes, then reload the page." A release
  removes the files of the one before, so only a reload helps then. An answer waits 30 s for its
  decoder at most (`decoderWait`), as a stalled import never ends by itself.
- **An abort is heard at once**, also while the decoder is awaited, so a query that was given up frees
  its place in the board's scheduler.

`unit:logs-decoder-late` (`api/http/logsLate.test.ts`, and `logsGone.test.tsx` for the text on a board
and on the LogQL page) covers these, and `e2e:lazy-views` in a browser. The move took 2 336 bytes out of
the initial JS (238 431 to 236 095) and added 773 to the total; the error of its own took about 250 back.

## What the start doesn't import

All that `main.tsx` and the list of boards import statically is one chunk, also what only some pages use: a single import
from there brings a module, and all that it imports, to each page. So the start has nothing of the rules of boards (`boards/spec.ts`,
`boards/options.ts`) and of the matcher of patterns (`security/matcher.ts`), and `unit:start-imports` keeps it so:

- Whether a panel is a widget is in `widgets/kinds.ts`, and the panels of a board in `boards/allPanels.ts`, apart from the modules that
  know the rules.
- The stub API is replaced by an empty one in the `http` build (`config/slimPackages.ts`). Its code was left out before, too, but
  what it imports counted as imported by the start, and stayed there for the pages that share it.

Together that took the initial JS from 238 464 to 215 519 bytes; the total grew by 4 024. The chunks that pages share now are imports of the pages' own
chunks, so they are requested with them, before the page is drawn.

To add an on-demand view inside a page, load it through a `chunkLoader` and `useChunk`, never `React.lazy`.
To add an on-demand dialog, give it a module of its own that the route imports only with
`import()` through a `dialogLoader`, start the import on intent, and render it through
`LazyDialog`; add its source path to `ON_DEMAND_MODULES` in
`client/scripts/lib/bundleModules.ts` and, when it is a dynamic entry, to `required.lazyModules` in
`client/bundle-budgets.json`.

## The words

Each page waits for the initial JS, so that has only the words the start itself shows:

| Catalogue | Its `t` | What is in it | When it loads |
|---|---|---|---|
| `i18n/messages.start.ts` | `i18n/start.ts` | the shell, the Boards page with its tree, the time range, the kit's parts they show, and the few strings of the lists of alerts, contact points, silences and users that have no catalogue of their own | in the initial JS |
| `i18n/messages.en-GB.ts` (it holds the start's too) | `i18n/t.ts` | boards, panels, charts, the Inspector, the query pages | with the chunk of each page or dialog that imports it: one file, asked for together with that chunk |
| `i18n/messages.<page>.ts` | the page's own (`tp`, `ta`, …) | one page or dialog | with that page or dialog |

**Where a new string goes:** into the catalogue of its page, else into `messages.en-GB.ts`. Only a module that is in the
initial JS takes `t` from `i18n/start`, and `tsc` says so if it asks for a string of the pages: "not in messages.start.ts:
move it there, or take t from i18n/t outside the initial JS". Move the string then, don't copy it. A catalogue of its own takes `fill`
from `./start`, so that it doesn't bring all the words with it.

`unit:start-imports` and, in a build, `on-demand-in-route` fail if the initial JS has `messages.en-GB.ts`. Who imported it is named;
give that module `t` from `i18n/start`. Nothing waits longer for its words: a page's import asks for all the files it
needs at once, and the page is drawn when they are in, as before.

The query languages (`src/editor/lang/`) take `t` from `i18n/start` too, though they are not in the initial JS: a page starts its
language beside its own chunk and once only, so a words file that failed for both would leave the board without PromQL
after Retry (`unit:start-imports`, `e2e:lazy-load retry`).

## The colours

The DOM takes its colours from `tokens.css`; only charts read them in script. So the initial JS takes `space`, `size` and `motion` from
`styles/measures.ts`, not from `styles/tokens.ts`, which has each colour of both themes, and the states' glyphs and labels from
`theme/stateEncoding.ts`, which has no colours; charts take `StateColours`. `on-demand-in-route` and `unit:start-imports` check that, too.

The words and the colours together (brotli, `http` build, the initial chunk and all that a page imports statically):

| | Before | After |
|---|---|---|
| Initial JS | 216 136 | 196 149 |
| The Boards page | 234 529 in 23 files | 214 628 in 23 files |
| The rules, the history of alerts, silences, users | 233 018 to 284 941 | 19 900 less each, as many files |
| A board | 611 693 in 63 files | 612 268 in 64 files |
| The query pages | 347 654 to 620 671 | 500 to 600 more, one file more |

## Failed stylesheets (#769)

In a build, every `import()` (a route, a dialog, an editor, a panel kind) runs `preloadChunk`
(`app/chunkPreload.ts`) before the chunk: it requests the chunk's stylesheets and modules, waits for the
stylesheets, then imports the chunk. `config/chunkPreload.ts` puts it in place of Vite's preload helper,
which takes the `<link>` of a stylesheet whose request failed for a loaded one, so every later view
that shares the stylesheet opened without it. With `preloadChunk`:

- **The next import that needs a failed stylesheet requests it again**, whether it is a Retry, another
  dialog or another route, and whichever view it failed for first (a preload on hover counts too). The
  new `<link>` takes the dead one's place, so each stylesheet has one link and the cascade keeps its
  order. Imports at the same time share the request.
- **If it fails again, that import fails**: the dialog or panel keeps its notice with Retry, and a route
  shows the error page, whose Retry imports again. A view never opens unstyled.
- **Nothing else waits for it.** An import waits only for the stylesheets of its own chunk and of the
  chunks that one imports statically.

It is in the initial chunk, and smaller than the helper it replaces. The dev server and the unit tests do
not use it, so only a build shows this behaviour: `e2e:failed-stylesheets`
(`e2e/failed-stylesheets.spec.ts`, Chromium) covers it offline and online, and `unit:chunk-preload`
its rules. A build that still holds Vite's helper, for example after an update that renamed it, fails.

The stylesheet of `index.html` itself is not requested again.

### A view that fails leaves its page alone

A view that opens inside a page never throws its failed load to the page's error boundary, which would
take the page and an unsaved draft with it. `useChunk` (`app/useChunk.ts`) gives a view its chunk through
its `chunkLoader`: the value, in the first render once it is loaded, or the state `loading` or `failed`.
A failure shows `LoadFailed` (`kit/LoadFailed.tsx`) in the view's own place, with Retry:

| View | Where the notice is |
|---|---|
| Time range dialog | in its popover |
| Notification preview | under its button in the rule editor, with Close |
| Log patterns | over the log list; Lines still works |
| Event picker (an alert's mark on a chart) | in a popover at the mark |
| 3D workspace | in a dialog, with Close |
| Board grid | in the grid's place, under the board's toolbar |
| Text widget | in the panel, and in the editor's preview |
| Log stream | in the panel |
| Geomap | in the panel, for its chunk and for the map renderer's |

Retry stays and keeps the focus while it loads, and each failure is announced. After a second failure the
notice also says that a new version may have been released, as a release removes the files of the one
before, and offers **Reload the page** beside Retry. If the page holds unsaved changes it says that a reload
loses them. A view that holds some says so with `useUnsaved` (`state/unsaved.ts`), which also makes the
browser ask before a reload or a closed tab: the board, the rule editor, a panel's alert window, the
contact point editor and the routing page.

A view that comes with Retry takes the focus as it does when it opens; if it takes none, the focus goes to
the nearest element around it that can have it. Escape and Close return the focus to what opened the view.
`e2e:lazy-views` (`e2e/lazy-views.spec.ts`) fails each view's stylesheet twice in a build, with a draft open
where there can be one; the event picker's case is in `e2e/alert-chart-link.spec.ts`, the geomap's in
`e2e/geomap.spec.ts` and the 3D workspace's, which needs the GPU engine, in
`ChartFrame.workspace3d.test.tsx`.

No shipped view uses `React.lazy`; only development pages do, which no production build holds.

## The production build holds no stub API

`createApi()` (`api/index.ts`) and the `ApiContext` default (`app/providers.tsx`) test the
build-time constant `import.meta.env.VITE_API_MODE === 'http'` directly, so the http build folds
the test and tree-shakes the `StubApi`, its seed (`api/stubData.ts`) and the stub planners. The
stub build and the unit tests keep a `StubApi` as the context default; the http build's default is
`null`, and `useApi()` throws outside a provider (`main.tsx` always provides one).

## One copy of each package

`commonmark` 0.31 depends on `entities` 3, whose HTML decode table is about 80 KB of source;
`parse5` 8 ships `entities` 9. `client/package.json` overrides commonmark's copy to `entities`
9.0.0 (an npm `overrides` entry), so the Markdown and iframe-scanner chunks share one decoder.
`commonmark` reads only `decodeHTMLStrict`, which both versions export with the same meaning
(entities terminated by a semicolon).

## Room in the total (#777, #810)

The production total counts every emitted file, so moving code between chunks frees nothing. What
did free room, and stays in force:

- **Small icon files.** Each line icon (`src/icons/*.svg`) ships as a file of its own, so it is
  stored on one line, without the `class` attribute nothing reads. `unit:bundle-room` checks it.
- **Short class names.** In a build a CSS module class is `_` + three digits hashed from the
  module's path + the class's number (`config/classNames.ts`), not `_name_hash_line`. Two modules
  with one hash fail the build. The dev server and the unit tests keep the readable names. Nothing
  may select by a module class name. One module keeps its names, the Markdown renderer's, which the
  XSS corpus run reads.
- <a id="package-code-left-out"></a>**Package code left out.** `config/slimPackages.ts` swaps a
  package's module that the app cannot reach for a small stand-in in `src/slim/`: the HTTP client
  (with `lru-cache`) and the linter of `codemirror-promql`, whose client is always ours and whose
  linter is off (these stand-ins throw if they are ever reached), and the twelve calendars that the
  `en-GB` locale never uses (the stand-in always gives the Gregorian; an app locale with another
  calendar needs the swap removed). `react-resizable` gets the ES module build of `react-draggable`
  that `react-grid-layout` already bundles. Also out (#810): `commonmark`'s HTML and XML renderers
  (the app walks the tree itself) and `react-resizable`'s `ResizableBox`, which throw if reached, and
  its prop types, which React 19 never reads.

  **Upgrading one of these packages needs the end-to-end run.** If a new version starts to call a
  stand-in, nothing fails before the page runs in a build: the dev server and the unit tests load the
  package whole, and the build succeeds. (A file that moved, or a name the stand-in does not export,
  does fail earlier, in `unit:slim-packages`, `unused-package-code` or the build.)
- **The gazetteer by column, the basemap by line** ([the assets](geomap.md#the-assets)).
- **UI faces from weight 400 up** (#810), without glyph names: every glyph and feature stays
  ([how they are made](supply-chain.md#fonts-and-icons-provenance)). `unit:bundle-room` fails if a
  package's own file comes back.
- **Gallery strings with the galleries.** The development pages' strings are in
  `src/dev/messages.ts`, read through `src/dev/t.ts`.

Measured one after the other (brotli, http build, `totalExceptEngine`):

| Change | Total after | Saved |
|---|---|---|
| Before | 1 184 263 | |
| The gazetteer by column | 1 170 004 | 14 259 |
| Package code left out | 1 157 028 | 12 976 |
| Short class names | 1 145 329 | 11 699 |
| Small icon files | 1 143 988 | 1 341 |
| Gallery strings | 1 142 470 | 1 518 |
| All | 1 142 470 | 41 793 |

And for #810, on the tree of its time:

| Change | Total after | Saved |
|---|---|---|
| Before | 1 169 344 | |
| UI faces from weight 400 up | 1 147 613 | 21 731 |
| The basemap by line | 1 140 761 | 6 852 |
| Renderers and resize box left out | 1 139 107 | 1 654 |
| All | 1 139 107 | 30 237 |

A total moves by up to about 300 bytes with the hashes in the file names alone, which the entry chunk
lists: its code is byte for byte the same before and after #810.

## Build checks

`npm run origins` runs `scripts/check-bundle-modules.ts` on `dist` and `dist-http` (`ci:dep-audit`).
It reads each build's module graph, written by `config/moduleGraph.ts` under
`node_modules/.cache/dash-build/<outDir>/`, and its Vite manifest. The graph has two views:
`modules.json` lists every module of each chunk as the bundler records it, for the import and
forbidden-module rules (an empty `__vite-browser-external` stand-in included; fixture
`scripts/__fixtures__/module-graph/empty-external.json`); `rendered.json` lists only the modules
that render code, so a module the bundler tree-shook away is in no chunk, for the shipped-code
rules below (a build without it falls back to `modules.json`). The rules this page relies on:

| Rule | Fails when |
|---|---|
| `on-demand-in-route` | a module of `ON_DEMAND_MODULES` (the log stream `src/logs/LogStream.tsx`; the query editor, `src/editor/` but `lang/index.ts`, `lang/types.ts` and the languages' `lexer.ts` and `grammar.ts`, which data code reads; `PanelEditor.tsx`, `WidgetEditor.tsx`; `PanelAlertEditor.tsx`, `LinkDriftDialog.tsx`, `PromoteThresholdsDialog.tsx` and `src/pages/alerts/`) is in the static closure of `index.html` or `src/pages/board/BoardPage.tsx`. A missing root, an unknown import or a chunk without a module list is a finding too (`missing-route-root`, `bad-manifest-import`, `unmapped-chunk`) |
| `stub-in-production` | a production build (no `src/dev/` key in its manifest) holds `src/api/StubApi.ts` or `src/api/stubData.ts` |
| `duplicate-package` | an npm package is bundled from two install directories (a nested `node_modules/<pkg>`) |
| `unused-package-code` (#777) | a chunk renders a module that `config/slimPackages.ts` leaves out, for example after a package update that moved it |
| `dev-in-production` (#777) | a production build renders a `src/dev/` module |
| `long-class-name` (#777) | a stylesheet has a class in Vite's `_name_hash_line` form |

`bundle-size.ts` also fails `missing-artefact` when a `required.lazyModules` entry (now including
`PanelEditor.tsx`, `WidgetEditor.tsx` and `PanelAlertDialogs.tsx`) is not a dynamic entry, and
`lazy-in-initial` when one is in the initial JS.

## Measuring

`npm run size -- dist-http` after `VITE_API_MODE=http npx vite build --outDir dist-http` prints
one row per file class; `total` is the production `totalExceptEngine`. To see which modules a chunk
holds, build with `--sourcemap` into a scratch output directory and attribute each chunk's bytes to
its sources through the maps; the module graph above lists the modules per chunk without sizes.

The numbers of #752 (brotli, http build, same tree):

| | Before | After |
|---|---|---|
| `totalExceptEngine` | 1 199 964 | 1 148 482 |
| initial JS | 235 171 | 230 262 |
| `TextMarkdown-*` | 51 215 | 13 073 |

The drop comes from the single `entities` copy (about 37 KB) and the absent stub API (about
24 KB, 6.6 KB of it initial JS); the on-demand split costs about 10 KB of the total, as each new
chunk is compressed on its own, and buys a lighter first load for every board that does not edit,
stream logs or author alerts.

**The contact point pages** (#763) are two route chunks, `ContactPointsPage-*` and
`ContactPointEditorPage-*`, with what both use (the kind registry, the forms and the `contacts.*`
strings) in a third that Rollup names after one of its modules (`HealthTag-*`). The list preloads the
editor when a link to it is hovered or focused. The kinds' icons are masks in
`pages/alerts/shared/KindIcon.module.css`, not in the kit's `Icon`, so they are not in the initial
stylesheet. Both pages are in `required.lazyModules`. Against the tree before it (same build), the
feature with its six kinds adds about 35.2 KB to `totalExceptEngine` (1 149 068 to 1 184 269), 1.4 KB of it
initial JS (the routes, the API methods and the sidebar).

## Limits

- The board route still imports the widget editor bodies (`TextEditorBody`, `ClockEditorBody`,
  `BoardListEditorBody`) through the widget registry, the data panel's runtime (`PanelFrame`'s
  data frame, the panel runs and the log pager they drive) and the board's alert overlay
  (`AlertLayer`) and alert list, which every chart panel may draw: a Text-only board loads them
  too.
- A board never seen on the page loads the PromQL language at route start, whatever its panels,
  so its first query does not wait for the language after the board answers (#649).
- The chart engine's adapter (`engine-*`) is in the board route's static closure, and the
  warm-up starts the engine on every board route, a Text-only board included.
