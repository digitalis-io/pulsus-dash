/**
 * The engine spec split (plan #263 §4.3, T05-002): one list for both Playwright configs.
 * `playwright.config.ts` ignores `engineOnlyPattern`; `playwright.engine.config.ts` selects
 * `ENGINE_ONLY_SPECS` and `ENGINE_SHARED_SPECS`. A spec that calls `tierOf` or `leg`
 * (`e2e/engine.ts`) must be listed here (`unit:engine-spec-split`).
 */

/** Specs that need an engine tier (`e2e/engine.ts` tierOf/leg): playwright.engine.config.ts only. */
export const ENGINE_ONLY_SPECS = [
  'engine-mode-matrix.spec.ts',
  'golden-engine-line.spec.ts',
  'engine-recovery.spec.ts',
  'engine-shim-fuzz.spec.ts',
  'engine-camera.spec.ts',
  'engine-hover.spec.ts',
  'engine-layer.spec.ts',
  'engine-selection.spec.ts',
  // Plan #68 D2: range data as DSF to the MT engine (lavapipe; E6 on lavapipe-st).
  'engine-dsf.spec.ts',
  // The frame benches (plan #68 C2d1): the engine config's `bench` project only.
  'bench-frame-gallery.spec.ts',
  'bench-frame-line-1e8.spec.ts',
  'bench-morph-3d.spec.ts',
  // #69 Part 1: the rebind, the engine's labels and the no-DOM-vis check (probe build).
  'engine-route.spec.ts',
  'engine-line.spec.ts',
  'no-dom-vis.spec.ts',
  // The boot race over a slow network: Canvas 2D meanwhile, then every line frame on the engine.
  'engine-boot-slow.spec.ts',
  // The 3D workspace's Close always closes (owner bug 2026-12-01; lavapipe).
  'workspace-3d-close.spec.ts',
  // The 3D pan (owner request 2026-12-01): the camera through the hooks (probe build).
  'workspace-3d-pan.spec.ts',
  // ADR-0100: scenes of boxes, and their bench (project `bench`).
  'boxes.spec.ts',
  'bench-boxes.spec.ts',
  'service-map-3d.spec.ts',
] as const;

/** Specs in both suites; their engine legs skip outside the engine projects. */
export const ENGINE_SHARED_SPECS = [
  'csp-violations.spec.ts',
  'inspector.spec.ts',
  // #69 Part 1: the morph's engine and hook legs, and its Canvas 2D leg (disabled button); the
  // text fallback (probe build) and the DOM match (engine and main suites).
  'morph-3d.spec.ts',
  'workspace-3d.spec.ts',
  // #485: colour by in the 3D workspace (engine legs; skipped elsewhere).
  'colour-by-3d.spec.ts',
  // #535: the hover emphasis on a board (Canvas 2D) and the 3D keyboard lane (engine).
  'hover-emphasis.spec.ts',
  // #583: the tooltip's mode and sort on a board (Canvas 2D) and the engine's card (engine).
  'panel-tooltip.spec.ts',
  // The tooltip of a pointer that doesn't move, on a board under its loading cover (both suites).
  'pointer-at-rest.spec.ts',
  'engine-text.spec.ts',
  // #565: a style per series on a board, on Canvas 2D (both suites) and the engine.
  'board-field-overrides.spec.ts',
] as const;

const escaped = ENGINE_ONLY_SPECS.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

/** Matches a path whose file name is exactly one of ENGINE_ONLY_SPECS. */
export const engineOnlyPattern = new RegExp(`(^|[\\\\/])(${escaped.join('|')})$`);
