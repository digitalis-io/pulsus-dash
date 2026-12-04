/**
 * The engine host's test kit (`wasm/engine.ts`): a fake render or pool worker, and a page with one
 * routing frame on a backend booted from fakes (`engine.test.ts`, `engine.failure.test.ts`).
 */
import { afterEach, beforeEach, vi } from 'vitest';
import type { ChartEngine, ChartFrame, FrameData, VisSpec } from '../engine/api';
import { RoutingEngine } from '../engine/route';
import {
  loadBackend,
  type Backend,
  type EngineProbe,
  type WorkerLike,
} from '../engine/wasm/engine';
import { fakeEngine } from './fakeEngine';
import { CB, memory, RingView } from './ringView';

export const S: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' } };
export const D: FrameData = {
  kind: 'series',
  series: [
    {
      key: '00000000000000aa',
      labels: { job: 'api' },
      timestamps: new Float64Array([1, 2]),
      values: new Float64Array([3, 4]),
    },
  ],
};
export const W = { fromMs: 0, toMs: 10 };
export const KEY = 'pulsus-dash.engine-failed';
export const MODULE = { tag: 'module' } as unknown as WebAssembly.Module;

export interface Msg {
  readonly t: string;
  readonly [k: string]: unknown;
}

export class FakeWorker implements WorkerLike {
  readonly sent: Msg[] = [];
  /** The worker's engine memory: the control block at `CB`, idle at boot (T03 §4.3). */
  readonly memory = memory();
  readonly ring = new RingView(this.memory);
  constructor() {
    this.ring.setIdle(1);
  }
  terminated = false;
  /** #611: `postMessage` throws (a startup post that fails). */
  failPost = false;
  private readonly listeners = new Map<string, ((e: unknown) => void)[]>();
  postMessage(msg: unknown): void {
    if (this.failPost) throw new Error('post failed');
    this.sent.push(msg as Msg);
  }
  terminate(): void {
    this.terminated = true;
  }
  addEventListener(type: string, cb: (e: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  emit(type: string, e: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) cb(e);
  }
  message(data: unknown): void {
    this.emit('message', { data });
  }
  status(status = 1): void {
    this.message({ t: 'status', status, adapter: 'swiftshader', cb: CB, memory: this.memory });
    this.message({ t: 'spawn-pool', ptr: 8 });
  }
  drawn(id: number): void {
    const ev = { cssWidth: 300, cssHeight: 150, dpr: 1 };
    this.message({
      t: 'events',
      json: JSON.stringify([{ t: 'drawn', id, ev, startMs: 1, endMs: 2, series: 1 }]),
    });
  }
  trap(message = 'unreachable'): void {
    this.emit('error', { message });
  }
  created(...ids: number[]): void {
    this.message({ t: 'events', json: JSON.stringify(ids.map((id) => ({ t: 'created', id }))) });
  }
  inputs(): number {
    return this.sent.filter((m) => m.t === 'input').length;
  }
}

export const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

export interface Page {
  readonly render: FakeWorker[];
  readonly pools: FakeWorker[];
  readonly c2d: ReturnType<typeof fakeEngine>;
  readonly host: HTMLElement;
  readonly engine: ChartEngine;
  readonly backend: () => Promise<Backend>;
  readonly backendNow: () => Backend | null;
  /** The page's one routing frame. */
  readonly frame: ChartFrame;
}

/** Page options: the decoder slot's callback; worker factory hooks (may throw, or fail posts). */
export interface PageOptions {
  readonly onDecoderLost?: () => void;
  /** The probe's hooks (a fault build: stub `VITE_ENGINE_FAULTS`). */
  readonly probe?: EngineProbe;
  readonly spawn?: {
    readonly render?: (i: number, w: FakeWorker) => void;
    readonly pool?: (i: number, w: FakeWorker) => void;
  };
}

export async function page(
  markFailed: () => void,
  status = 1,
  { spawn, ...o }: PageOptions = {},
): Promise<Page> {
  const render: FakeWorker[] = [];
  const pools: FakeWorker[] = [];
  const c2d = fakeEngine();
  let loaded: Promise<Backend> | null = null;
  let booted: Backend | null = null;
  const engine = new RoutingEngine(
    () =>
      (loaded = loadBackend({
        forceT2: false,
        markFailed,
        ...o,
        compile: () => Promise.resolve(MODULE),
        spawnRender: () => {
          const w = new FakeWorker();
          spawn?.render?.(render.length, w);
          render.push(w);
          return w;
        },
        spawnPool: () => {
          const w = new FakeWorker();
          spawn?.pool?.(pools.length, w);
          pools.push(w);
          return w;
        },
        timeoutMs: 10_000,
      }).then((b) => (booted = b))),
    c2d,
  );
  const host = document.createElement('div');
  const canvas = document.createElement('canvas');
  host.append(canvas);
  document.body.append(host);
  const f = engine.createFrame(canvas, { timeZone: 'UTC', keyTarget: null, id: 'f1' });
  f.setSpec(S);
  f.setData(D);
  f.setTimeWindow(W);
  f.setTheme('dark');
  f.resize(300, 150, 1);
  await flush();
  // A fault build's boot loads its faults first: wait for the render worker.
  for (let i = 0; i < 50 && render.length === 0; i++) {
    await new Promise((r) => {
      setTimeout(r, 0);
    });
  }
  render[0]?.status(status);
  await flush();
  return {
    render,
    pools,
    c2d,
    host,
    engine,
    backend: () => loaded ?? Promise.reject(new Error('no backend')),
    backendNow: () => booted,
    frame: f,
  };
}

export const canvases = (h: HTMLElement): HTMLCanvasElement[] => [...h.querySelectorAll('canvas')];
export const notices = (h: HTMLElement): number =>
  h.querySelectorAll('[data-engine-notice]').length;

let transferredList: unknown[] = [];

/** The canvases transferred so far in this test. */
export const transferred = (): unknown[] => transferredList;

/** Installs the per-test setup: a clean session flag, a fake `transferControlToOffscreen`. */
export function installEngineHost(): void {
  beforeEach(async () => {
    sessionStorage.clear();
    // #69 Part 1: the routing frames read the session flag (`gpuUsable`); a test that ended the
    // engine set it in module memory too.
    (await import('../engine/failFlag')).clearSessionFailed();
    transferredList = [];
    Object.defineProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen', {
      configurable: true,
      value(this: HTMLCanvasElement) {
        const off = { from: this } as unknown as OffscreenCanvas;
        transferredList.push(off);
        return off;
      },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen');
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });
}
