/**
 * The test build's main-thread hooks (#69 Part 1 §5, T03-024): `window.__dashTest`, installed by
 * `engine/index.ts` only when `VITE_ENGINE_PROBE` is set (the probe build); a release build drops
 * this module (`ci:probe-absent`). Each hook asks the render worker (`probe-*`) or reads the
 * engine frame of a ChartFrame (`data-frame-id`).
 */
import type { Backend } from './wasm/engine';

export function installTestHooks(b: Backend): void {
  const parse = (json: string): unknown => JSON.parse(json) as unknown;
  const frameNo = (frameId: string): number => b.frameOf(frameId)?.id ?? -1;
  const hooks = {
    device: async () => parse(await b.hook((req) => ({ t: 'probe-device', req }))),
    contexts: async () => parse(await b.hook((req) => ({ t: 'probe-contexts', req }))),
    text: async (frameId: string) =>
      parse(await b.hook((req) => ({ t: 'probe-text', req, id: frameNo(frameId) }))),
    instances: async (frameId: string, p: number) =>
      parse(await b.hook((req) => ({ t: 'probe-instances', req, id: frameNo(frameId), p }))),
    counters: async (frameId: string) =>
      parse(await b.hook((req) => ({ t: 'probe-counters', req, id: frameNo(frameId) }))),
    /** The frame's last View record (its camera: the mode, progress and pose); null: none. */
    view: async (frameId: string) => Promise.resolve(b.frameOf(frameId)?.lastView ?? null),
    nextDrawn: (frameId: string) =>
      new Promise<number>((resolve) => {
        const f = b.frameOf(frameId);
        if (f === null) {
          resolve(Number.NaN);
          return;
        }
        const off = f.on('drawn', () => {
          off();
          resolve(performance.now());
        });
      }),
  };
  (globalThis as { __dashTest?: typeof hooks }).__dashTest = hooks;
}
