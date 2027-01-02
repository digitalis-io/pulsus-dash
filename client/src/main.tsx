// First: creates the `pulsus-app-workers` Trusted Types policy before any lazy chunk or other
// script runs (ADR-0042, T18-005).
import './workers/policy';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApi } from './api';
import { App } from './app/App';
import { reportCaught } from './app/caughtErrors';
import { createQueryClient } from './app/queryClient';
import { browserWarmupDeps, createChartWarmup } from './app/chartWarmup';
import { createAppRouter, type RouterDeps } from './app/router';
import { installSession, sessionGate } from './app/sessionEnd';
import { browserTimeZone } from './i18n/format';
import { createClock } from './state/clock';
import {
  applyTheme,
  prefersLightNow,
  readThemePref,
  resolveTheme,
  safeStorage,
} from './theme/theme';
import { followPointer } from './engine/pointerRest';
import { installMotion } from './theme/motion';
import { installPatterns } from './theme/chartPatterns';
import { applyPlatform } from './theme/platform';
import './styles/tokens.css';
import './styles/fonts.css';
import './styles/global.css';

applyTheme(resolveTheme(readThemePref(safeStorage()), prefersLightNow()));
// The Motion preference over the system setting (VL-016 as amended): data-motion before the first
// render, kept current for the page's life.
installMotion();
// The "Patterns on charts" preference (T21-003 as amended 2026-11-30): data-patterns before the
// first render; forced colours or more contrast turn patterns on.
installPatterns();
// Where the mouse is, for charts that are drawn under it while it rests.
followPointer();

// The platform UI face (VL-010, ADR-0035): on a failure the root keeps Inter.
try {
  applyPlatform(document.documentElement, navigator);
} catch (e) {
  console.warn(`pulsus platform face: ${e instanceof Error ? e.message : String(e)}`);
}

// React Aria injects an inline <style> (touch-action for pressable elements) unless an element with
// this id exists. The CSP forbids inline styles, so the rule is in global.css and this marks it.
const pressStyle = document.createElement('meta');
pressStyle.id = 'react-aria-pressable-style';
document.head.append(pressStyle);

const queryClient = createQueryClient();
installSession(queryClient);
const deps: RouterDeps = {
  api: createApi(sessionGate),
  queryClient,
  clock: createClock(),
  timeZone: browserTimeZone(),
  // A chart route starts its language and the chart engine as it opens (#649); a board whose
  // cached copy shows no PromQL panel skips the language (#752).
  warmRoute: createChartWarmup(browserWarmupDeps(queryClient)),
};
const router = createAppRouter(deps, { kind: 'browser' });

// Fault builds with `?probe=1` (plan #68 D2 §5): the e2e suite refetches and clears the queries
// through `__dashProbeQueries` (a release build has neither this block nor the global).
if (
  import.meta.env.VITE_ENGINE_FAULTS === '1' &&
  new URLSearchParams(location.search).get('probe') === '1'
) {
  (globalThis as { __dashProbeQueries?: unknown }).__dashProbeQueries = deps.queryClient;
}

const root = document.getElementById('root');
if (root === null) throw new Error('index.html has no #root element');
createRoot(root, { onCaughtError: reportCaught }).render(
  <StrictMode>
    <App deps={deps} router={router} />
  </StrictMode>,
);
