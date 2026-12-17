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
| Initial | `index.html`'s static closure, one chunk (`INITIAL_GROUP`, #263): React, the router, the shell, the API client, the message catalogue | the first request |
| Route | each page (`app/routeModules.ts`): `BoardsPage`, `BoardPage`, `MetricsPage`, `LogsPage`, `RulesPage`, `RuleEditorPage`, `AdminPage` | on navigation, or on hover and focus of a link to it (`preloadRoute`) |
| Board grid | `BoardGrid` (react-grid-layout) | as the board route's module arrives (#652) |
| Panel kinds | the Text widget's Markdown (`TextMarkdown`), the geomap host (`GeoMapFrame`) and scene, the 3D workspace | as a panel of that kind mounts |
| Query languages | `editor-*` chunks: the PromQL and LogQL languages (`LANGUAGES`, `useQueryLanguage`) | Explore › Metrics: at route start. A board: as its read answers, only the languages its data panels use (`boardLanguages`, #752) |
| On demand (#752) | the panel editor (`PanelEditor-*`), the widget editor (`WidgetEditor-*`), the log stream (`LogStream-*`) and a panel's alert window and dialogs (`PanelAlertDialogs-*`) | when the user starts that work; see below |
| Engine | `dash-engine-*` | after the first paint of a chart route (`chartWarmup.ts`) |

A board with only Text panels therefore loads the board route, the grid, the Markdown chunk and
the shared chunks they import, and no query language, editor, log stream or alert-editing chunk.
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

- **A component fixed at mount.** Each slot (`PanelEditorSlot`, `WidgetEditorSlot`,
  `LazyLogStream`, the alert dialog slot) picks the loaded component when its chunk has arrived,
  else a `lazy` one, once, as the grid does (#649). A chunk that arrives later never swaps the
  component type, so an open editor or a scrolled stream never remounts.
- **The same box while loading.** The editors and the alert dialogs are modal dialogs over the
  board: until the chunk arrives nothing shows and the board does not move. The log stream shows
  its own pending line (`logs.loading`) in the panel's message style inside the stream body, which
  the grid has already sized.
- **A notice on failure.** A chunk that fails to load shows a notice in place of the view
  (`ChunkBoundary`): `board.editorLoadFailed` (the draft is kept), `panel.logs.loadFailed` and
  `alerts.panel.loadFailed`. There is no retry: React keeps the rejected `lazy` component, so a
  reload is the way back, as the messages say.

Explore › Logs imports `LogStream` statically: its first view is the stream. The rule editor page
imports the alert-editing modules statically: they are that route's first view.

To add an on-demand view, give it a module of its own that the route imports only with
`import()`, start the import on intent, render it through a slot fixed at mount with a fallback in
the same box and a `ChunkBoundary`, and add its source path to `ON_DEMAND_MODULES` in
`client/scripts/lib/bundleModules.ts` and, when it is a dynamic entry, to `required.lazyModules` in
`client/bundle-budgets.json`.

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

## Build checks

`npm run origins` runs `scripts/check-bundle-modules.ts` on `dist` and `dist-http` (`ci:dep-audit`).
It reads each build's module graph (`node_modules/.cache/dash-build/<outDir>/modules.json`, written
by `config/moduleGraph.ts`; a chunk lists only the modules it renders code for, so a module the
bundler tree-shook away is in no chunk) and its Vite manifest. The rules this page relies on:

| Rule | Fails when |
|---|---|
| `on-demand-in-route` | a module of `ON_DEMAND_MODULES` (the log stream `src/logs/LogStream.tsx`; the query editor, `src/editor/` but `lang/index.ts`, `lang/types.ts` and the languages' `lexer.ts` and `grammar.ts`, which data code reads; `PanelEditor.tsx`, `WidgetEditor.tsx`; `PanelAlertEditor.tsx`, `LinkDriftDialog.tsx`, `PromoteThresholdsDialog.tsx` and `src/pages/alerts/`) is in the static closure of `index.html` or `src/pages/board/BoardPage.tsx`. A missing root, an unknown import or a chunk without a module list is a finding too (`missing-route-root`, `bad-manifest-import`, `unmapped-chunk`) |
| `stub-in-production` | a production build (no `src/dev/` key in its manifest) holds `src/api/StubApi.ts` or `src/api/stubData.ts` |
| `duplicate-package` | an npm package is bundled from two install directories (a nested `node_modules/<pkg>`) |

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
| `totalExceptEngine` | 1 199 964 | 1 148 162 |
| initial JS | 235 171 | 228 390 |
| `TextMarkdown-*` | 51 215 | 13 073 |

The drop comes from the single `entities` copy (about 37 KB) and the absent stub API (about
24 KB, 6.6 KB of it initial JS); the on-demand split costs about 10 KB of the total, as each new
chunk is compressed on its own, and buys a lighter first load for every board that does not edit,
stream logs or author alerts.

## Limits

- The board route still imports the widget editor bodies (`TextEditorBody`, `ClockEditorBody`,
  `BoardListEditorBody`) through the widget registry, the data panel's runtime (`PanelFrame`'s
  data frame, the panel runs and the log pager they drive) and the board's alert overlay
  (`AlertLayer`) and alert list, which every chart panel may draw: a Text-only board loads them
  too.
- The chart engine's adapter (`engine-*`) is in the board route's static closure, and the
  warm-up starts the engine on every board route, a Text-only board included.
