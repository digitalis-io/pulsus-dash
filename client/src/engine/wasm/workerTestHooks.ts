/**
 * The test build's worker hook (#69 Part 1 §5 `e2e:no-dom-vis`, T03-024): imported first by both
 * render workers; in a build without `VITE_ENGINE_PROBE` its body is dead code and is dropped
 * (`ci:probe-absent`). It wraps `OffscreenCanvas.prototype.getContext` in the worker scope and maps
 * each context to the viewport of its `create` message (0: the worker's own shared surface), so
 * `probe-contexts` can report `[{viewport, frameId, type}]`. It is a module of the render workers,
 * not a worker entry, so it is not named `*.worker.ts` (`ci:worker-allowlist`, ADR-0042).
 */
if (import.meta.env.VITE_ENGINE_PROBE === '1') {
  const owners = new WeakMap<object, { viewport: number; frameId: string | null }>();
  const seen: { viewport: number; frameId: string | null; type: string }[] = [];
  self.addEventListener('message', (e: MessageEvent<unknown>) => {
    const m = e.data as { t?: string; id?: number; canvas?: object; frameId?: string | null };
    if (m.t === 'create' && m.canvas !== undefined && typeof m.id === 'number') {
      owners.set(m.canvas, { viewport: m.id, frameId: m.frameId ?? null });
    }
  });
  const proto = OffscreenCanvas.prototype as unknown as {
    getContext: (this: object, type: string, ...rest: unknown[]) => unknown;
  };
  const orig = proto.getContext;
  proto.getContext = function (this: object, type: string, ...rest: unknown[]): unknown {
    const o = owners.get(this) ?? { viewport: 0, frameId: null };
    seen.push({ viewport: o.viewport, frameId: o.frameId, type });
    return orig.call(this, type, ...rest);
  };
  (globalThis as { __dashWorkerContexts?: () => unknown }).__dashWorkerContexts = () => [...seen];
}

export {};
