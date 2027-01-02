import { defineConfig, devices } from '@playwright/test';
import { E2E_TIMEOUTS, shardFilter } from './config/e2eShards.ts';
import { engineOnlyPattern } from './config/engineSpecs.ts';

const viewport = { width: 1440, height: 900 };
const ci = Boolean(process.env['CI']);
// `E2E_SERVER=preview` runs the suite on `vite preview` (no database); the BFF specs skip.
const preview = process.env['E2E_SERVER'] === 'preview';
// Golden baselines are written only by CI's Chromium under the `golden-update` label (T05-005).
const updateGoldens = process.env['PW_UPDATE_GOLDENS'] === '1';
// Chromium only: pixel goldens and benches are not compared across engines; `log-stream` and
// `log-fling` by owner policy until #462 (Firefox and WebKit deferred).
const chromiumOnly =
  /(golden-gallery|import|golden-inspector|golden-log-stream|golden-panel-style-editor|golden-panel-fields-editor|panel-fields-editor|widget-gallery|perf-text-render|perf-widget-lists|perf-chart-redraw|perf-refresh-glide|perf-inspector-redraw|perf-cold-load|perf-heatmap-draw|perf-geomap-markers|perf-inp-rooms|perf-rooms-long-tasks|bff-headers|bff-http|dev-proxy|editor-ime|perf-editor-keystroke|perf-logql-completion|perf-log-scroll|perf-promql-completion|standalone-rule-editor|golden-rule-editor|board-near-lead|panel-add-alert|promote-thresholds|create-alert-from-inspector|alert-drawer-backtest|alert-drawer-burn|rule-drift-resync|golden-panel-alert-overlays|perf-alert-layer|rule-notification-preview|contact-points|contact-point-send|alert-links|alert-chart-link|alert-share|routing|alert-history|log-patterns|log-stream|log-fling|failed-stylesheets|lazy-views|quick-edits|board-tree|board-tree-flyout|boards-page|golden-boards-page|board-tree-http|board-tree-drag|golden-board-tree|perf-board-tree|area-rows|golden-board-areas|personal-boards-http|sign-in|session-ends|sign-in-switch|golden-sign-in|users-page|golden-users|tokens|golden-tokens|legend-beside|golden-legend-beside|series-colour|golden-series-colour|updated-hint|scroll-bars|distinct-colours|field-mappings|golden-field-mappings|mappings-editor|own-thresholds|golden-gauge-percent|colour-by-value|golden-bargauge-by-value|phone-shell|prom-page|prom-page-add|series-shown|query-frame|prom-page-reads|golden-prom-page|silences|golden-silences|trace-page|trace-page-http|golden-trace-lanes|perf-trace-lanes|saved-queries|service-map|service-map-http|golden-service-map|board-history|board-history-http|board-deleted|board-deleted-http|header-narrow|golden-alert-rules|audit|audit-http|golden-alert-pages|kit-layers|silence-block)\.spec\.ts/;

// The servers of plan #59 §3.7: the PulsusDB fake both BFFs use as their data source (plan #63
// §4.5), the stub-mode and http-mode BFF builds (`make e2e-build`), and the Vite dev server
// proxied to the http-mode BFF. The suite runs on host browsers with uncontrolled GPUs, so every
// build it serves pins Canvas 2D (`VITE_ENGINE=canvas2d`, plan #256 §4.3; `e2e:canvas2d-pin`
// fails if the pin is lost); the engine suite (playwright.engine.config.ts) proves the default.
const bffServers = [
  {
    command: 'tools/e2e/fake.sh 4190',
    cwd: '..',
    url: 'http://localhost:4190/__fake/requests',
    reuseExistingServer: !ci,
    timeout: 120_000,
  },
  {
    command: 'tools/e2e/serve.sh stub 4173',
    cwd: '..',
    url: 'http://localhost:4173/healthz',
    reuseExistingServer: !ci,
    timeout: 120_000,
  },
  {
    command: 'tools/e2e/serve.sh http 4174',
    cwd: '..',
    url: 'http://localhost:4174/healthz',
    reuseExistingServer: !ci,
    timeout: 120_000,
  },
  {
    command: 'npx --no-install vite --port 5174 --strictPort',
    cwd: '.',
    env: {
      VITE_API_MODE: 'http',
      VITE_ENGINE: 'canvas2d',
      PULSUS_DASH_DEV_BFF: 'http://localhost:4174',
    },
    url: 'http://localhost:5174',
    reuseExistingServer: !ci,
    timeout: 120_000,
  },
];
// Sign-in on (#60): a server on a database of its own, and the dev server before it. Without that
// database (`E2E_PG_SIGNIN_OWNER_URL`) its specs skip.
const signInServers =
  process.env['E2E_PG_SIGNIN_OWNER_URL'] === undefined
    ? []
    : [
        {
          command: 'tools/e2e/serve.sh signin 4178',
          cwd: '..',
          url: 'http://localhost:4178/healthz',
          reuseExistingServer: !ci,
          timeout: 120_000,
        },
        {
          command: 'npx --no-install vite --port 5175 --strictPort',
          cwd: '.',
          env: {
            VITE_API_MODE: 'http',
            VITE_ENGINE: 'canvas2d',
            PULSUS_DASH_DEV_BFF: 'http://localhost:4178',
          },
          url: 'http://localhost:5175',
          reuseExistingServer: !ci,
          timeout: 120_000,
        },
      ];
// The switch itself (#60 part E): a server whose sign-in a spec turns on and off, so nobody else may use it.
const switchServers =
  process.env['E2E_PG_SWITCH_OWNER_URL'] === undefined
    ? []
    : [
        {
          command: 'tools/e2e/serve.sh switch 4179',
          cwd: '..',
          url: 'http://localhost:4179/healthz',
          reuseExistingServer: !ci,
          timeout: 120_000,
        },
      ];
const previewServer = {
  command: 'npm run build && npm run preview',
  env: { VITE_ENGINE: 'canvas2d' },
  url: 'http://localhost:4173',
  reuseExistingServer: !ci,
  timeout: 120_000,
};

// The engine specs run in playwright.engine.config.ts (Chromium on lavapipe, `make engine-e2e`);
// the list is config/engineSpecs.ts (plan #263, `unit:engine-spec-split`).
const engineOnly = engineOnlyPattern;

export default defineConfig({
  testDir: 'e2e',
  testIgnore: engineOnly,
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}{ext}',
  updateSnapshots: updateGoldens ? 'all' : 'none',
  expect: {
    toHaveScreenshot: {
      threshold: 0.1,
      maxDiffPixelRatio: 0.002,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
    },
  },
  retries: ci ? 1 : 0,
  // CI runs each browser as five jobs (#130): `E2E_SHARD` picks the tests by tag or spec file.
  ...shardFilter(process.env['E2E_SHARD']),
  // Two workers on CI's four vCPUs; a run that overruns fails with its artefacts, not at the job's
  // timeout.
  ...(ci ? { workers: 2, globalTimeout: E2E_TIMEOUTS.globalMin * 60_000 } : {}),
  reporter: [
    ['list'],
    // CI: one blob per shard, merged per browser by the e2e-report job.
    ci
      ? ['blob', { outputDir: 'blob-report', fileName: `${process.env['E2E_SHARD'] ?? 'all'}.zip` }]
      : ['html', { open: 'never' }],
    // e2e:a11y-rooms over the keyboard parts at the end of a full run (#130).
    ['./scripts/keyboard-coverage-reporter.ts'],
  ],
  use: {
    baseURL: 'http://localhost:4173',
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    viewport,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport } },
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'], viewport },
      testIgnore: [chromiumOnly, engineOnly],
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'], viewport },
      testIgnore: [chromiumOnly, engineOnly],
    },
  ],
  webServer: preview ? previewServer : [...bffServers, ...signInServers, ...switchServers],
});
