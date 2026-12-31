/**
 * The chart engine the application uses (ADR-0014 §3). The WASM engine is the default (ADR-0031):
 * when the page can run it and no `canvas2d` flag forces Canvas 2D (`select.ts`), a routing engine
 * loads the engine as a chart route opens (`startChartEngine`, #649), else on the first chart
 * frame, and keeps Canvas 2D for the kinds it does not draw and for every fallback (`route.ts`,
 * D-ROUTE); otherwise Canvas 2D. A failed boot marks the session
 * (`markOnFailure`, plan #256 §4.2) with a count: a later page retries the engine in the
 * background, on Canvas 2D until it boots, and only three failures in a row keep the session on
 * Canvas 2D (`failFlag.ts` `bootPolicy`; the banner's Retry GPU clears them). #68 changes only
 * this file of the seam. A fault build opened with `?probe=1` also installs the engine probe
 * (`dev/engineProbe.ts`).
 *
 * Plan #68 C2d2 (§3.3, §4.4): the engine runs in MT or, where the page cannot run the shared-memory
 * engine (or `?mode=st`), in ST. `engineMode()` is the page's engine mode once its first frame
 * booted (or failed to boot) an engine, null before; `onEngineMode` subscribes (the ST banner).
 *
 * Plan #68 D2 (§3.3): when an MT engine boots, this file fills the API layer's range decoder slot
 * (`api/rangeDecoder.ts`) with the engine's DSF sessions and its chunk references; it is cleared
 * once no worker decodes (#611: a fatal report keeps its worker as the page's decoder). ST,
 * Canvas 2D and the queries before the first boot stay on JSON.
 */
import { createContext } from 'react';
import { setRangeDecoder, streamDecoder, type DecodeSession } from '../api/rangeDecoder';
import type { ChartEngine } from './api';
import { Canvas2DEngine } from './canvas2d/Canvas2DEngine';
import { attemptsFor, bootChain, eagerLoader, safeBootError, safeLoader } from './bootChain';
import {
  asRetry,
  bootPolicy,
  countsAsFailure,
  markOnFailure,
  markSessionFailed,
  retryingReason,
} from './failFlag';
import { RoutingEngine } from './route';
import type { Backend, EngineProbe } from './wasm/engine';
import { setMode, type EngineMode } from './mode';
import { canvas2dReason, chooseEngine, probe, stReason } from './select';

let engine: ChartEngine | null = null;
/** The routing engine's early start (#649); null when the page draws on Canvas 2D only. */
let routing: RoutingEngine | null = null;

/** The MT engine's DSF decoder in the API layer's slot (plan #68 D2 §3.3). */
function fillDecoder(b: Backend): void {
  if (b.mode !== 'mt') return;
  setRangeDecoder(
    streamDecoder(
      // The worker's messages are the API layer's `DecodedRange` (its own head and rows).
      () => b.openDecode() as unknown as DecodeSession,
      // Through the backend: a static import of `wasm/` would load an engine chunk on every page.
      (series, m) => {
        b.registerChunk(series, { chunk: m.chunk, epoch: m.epoch });
      },
      (m) => {
        b.releaseChunk({ chunk: m.chunk, epoch: m.epoch });
      },
    ),
  );
}

export { engineMode, onEngineMode, type EngineMode } from './mode';

export function defaultChartEngine(): ChartEngine {
  if (engine !== null) return engine;
  const canvas2d = new Canvas2DEngine();
  const policy = bootPolicy();
  const page = probe(policy.kind === 'off');
  const choice = chooseEngine(page);
  const retrying =
    choice.kind === 'wasm' && policy.kind === 'retry' ? retryingReason(policy) : null;
  if (retrying !== null) console.info(`pulsus engine: ${retrying}`);
  const options = retrying === null ? {} : { retrying };
  if (choice.kind === 'wasm') {
    const load = (probe?: EngineProbe) =>
      import('./wasm/engine')
        .then((m) =>
          // Each tier before Canvas 2D: MT (WebGPU, else WebGL2), MT on WebGL2, ST (`bootChain.ts`).
          bootChain(attemptsFor(choice), (a) =>
            m.loadBackend({
              forceT2: a.forceT2,
              mode: a.mode,
              markFailed: () => {
                markSessionFailed('engine-trap');
                setMode({ mode: 'canvas2d', reason: 'failed' });
              },
              // #611: a fatal report keeps its worker as the decoder; only a worker that is gone
              // clears the slot.
              onDecoderLost: () => {
                setRangeDecoder(null);
              },
              ...(probe === undefined ? {} : { probe }),
            }),
          ),
        )
        .then(
          ({ backend: b, attempt }) => {
            const booted: EngineMode =
              attempt.mode === 'mt'
                ? { mode: 'mt' }
                : { mode: 'st', reason: choice.mode === 'st' ? stReason(page) : 'fallback' };
            setMode(booted);
            fillDecoder(b);
            // The test build's hooks (#69 Part 1 §5); absent from every other build.
            if (import.meta.env.VITE_ENGINE_PROBE === '1') {
              void import('./testHooks').then(
                (h) => {
                  h.installTestHooks(b);
                },
                () => {
                  // #611: no error text in the console.
                  console.warn('pulsus engine: test hooks: error');
                },
              );
            }
            return b;
          },
          (err: unknown) => {
            // #611: only categories go on (the route's log and reason, the session flag).
            const e = safeBootError(err);
            setMode(
              countsAsFailure(e) ? { mode: 'canvas2d', reason: 'failed' } : { mode: 'canvas2d' },
            );
            throw e;
          },
        );
    if (
      import.meta.env.VITE_ENGINE_FAULTS === '1' &&
      typeof location !== 'undefined' &&
      new URLSearchParams(location.search).get('probe') === '1'
    ) {
      // Fault builds, `?probe=1`: `__dashProbe` shares the page's engine (plan #68 C2a1 §3.4).
      const search = location.search;
      // #611: the probe installs eagerly, and its import's failure (its message names a URL) is
      // handled as it starts: a category when a frame asks, never an unhandled rejection.
      const probed = eagerLoader(
        import('../dev/engineProbe').then((p) => p.installProbe(load, search)),
      );
      routing = new RoutingEngine(markOnFailure(asRetry(policy, probed)), canvas2d, options);
    } else {
      routing = new RoutingEngine(
        markOnFailure(
          asRetry(
            policy,
            safeLoader(() => load()),
          ),
        ),
        canvas2d,
        options,
      );
    }
    engine = routing;
  } else if (
    import.meta.env.VITE_ENGINE_FAULTS === '1' &&
    typeof location !== 'undefined' &&
    new URLSearchParams(location.search).has('fault')
  ) {
    // Fault builds: a Canvas 2D page with a fault goes through the routing frames too, so the
    // route site's faults (`empty`) apply to it.
    engine = new RoutingEngine(() => {
      setMode({ mode: 'canvas2d' });
      return Promise.reject(new Error('canvas2d page'));
    }, canvas2d);
  } else {
    // `data-engine` names the engine of every chart canvas (plan #68 C1 §3.4); the frame host's
    // `data-engine-reason` says why it is not the GPU engine, and the page logs that once.
    const reason = canvas2dReason(page, policy.kind === 'off' ? policy.reason : null);
    console.info(`pulsus engine: off: ${reason}`);
    // Off after failures: the banner offers Retry GPU (forced and unsupported pages have none).
    const off: EngineMode =
      policy.kind === 'off' && reason.startsWith('boot-failed:')
        ? { mode: 'canvas2d', reason: 'failed' }
        : { mode: 'canvas2d' };
    engine = {
      createFrame(canvas, init) {
        setMode(off);
        canvas.dataset['engine'] = 'canvas2d';
        canvas.parentElement?.setAttribute('data-engine-reason', reason);
        return canvas2d.createFrame(canvas, init);
      },
      boxes: () => Promise.resolve(reason),
    };
  }
  return engine;
}

/**
 * Starts the chart engine's boot now, before any chart frame (#649): a chart route calls it as it
 * opens, so the module, the wasm, the render worker and the pool workers load beside the board and
 * its queries, and the first chart binds to the engine that is already up. Once per page; a page
 * that draws on Canvas 2D (unsupported, forced, or off after failures) loads nothing. The
 * WebGPU → WebGL2 → Canvas 2D order and every fallback are the routing engine's, unchanged.
 */
export function startChartEngine(): void {
  defaultChartEngine();
  routing?.start();
}

export const ChartEngineContext = createContext<ChartEngine>(defaultChartEngine());
