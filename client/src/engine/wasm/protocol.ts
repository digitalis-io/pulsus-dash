/**
 * Messages between the main thread and the engine workers (plan #68 C1 §3.5, C2a1 §3.4), tagged
 * `t`.
 *
 * Main → render: `boot`, then per frame `create` (the canvas transferred), `spec`, `data` (series
 * cloned; heatmap and scalar data `null`), `theme` (0 dark, 1 light), `events` (the markers'
 * times, plan #68 C2c1), `selection` (keys and interval, C2c2) and `dispose`; `input` wakes
 * an idle worker after a publish to the input ring (the camera and the size travel there,
 * `ring.ts`). Render → main: `status` (after `engine_start`, with the shared memory), `spawn-pool`
 * (one per pool thread) and `events` (one JSON array per animation frame). Main → pool: `pool`.
 * The probe build adds `probe-input` both ways (the worker's decoded records, `e2e:shim-fuzz`) and
 * `probe-synth` and `probe-chunk` both ways (plan #68 C2d1 §3.2: F1c built in the worker,
 * acknowledged; the frame's chunk described).
 *
 * Plan #68 C2d2 (§3.2): `boot` carries `mode`. The ST engine (`mode: 'st'`) has no pool and its own
 * memory: its `status` has no `memory`, and input goes as `input-batch` (main → render, the buffer
 * transferred) answered by `input-ack` (render → main, the buffer transferred back after the tick
 * that applied it). At most one batch is unacknowledged.
 */
import type {
  BoxFrame,
  BoxPlaces,
  DrawnEvent,
  FrameSummary,
  HoverEvent,
  HoverItem,
  PlotRect,
  ValueRange,
} from '../api';

export interface SeriesMessage {
  readonly key: string;
  readonly names: readonly string[];
  readonly values: readonly string[];
  readonly t: Float64Array;
  readonly v: Float64Array;
}

export interface BootMessage {
  readonly t: 'boot';
  readonly module: WebAssembly.Module;
  readonly forceT2: boolean;
  /** Plan #68 C2d2: the shared-memory engine or the single-thread one. */
  readonly mode: 'mt' | 'st';
  /** T03 §9.1 capability bits (`layout.gen.ts` `CAP_*`). */
  readonly caps: number;
  /** `performance.timeOrigin` of the main thread: worker times are reported on it. */
  readonly mainTimeOrigin: number;
  /** Pool threads (MT only). */
  readonly pool?: number;
  /** Plan #68 D2: the boot epoch (`BOOT_EPOCH`, 1 at boot, +1 per restart): chunk references carry it. */
  readonly epoch?: number;
  /** Fault builds only: the fault's name (`engine/faults.ts`). */
  readonly fault?: string;
  /** The probe build only: the input ring's counters start here (`engine_probe_ring_start`). */
  readonly ringStart?: number;
}

export type MainToRender =
  | BootMessage
  | {
      readonly t: 'create';
      readonly id: number;
      readonly canvas: OffscreenCanvas;
      readonly frameId: string | null;
    }
  | { readonly t: 'spec'; readonly id: number; readonly json: string }
  | {
      readonly t: 'data';
      readonly id: number;
      readonly series: readonly SeriesMessage[] | null;
      /** ADR-0039: fade in over the data drawn before (only sent when true). */
      readonly crossfade?: true;
      /** The range morph: sweep in over the data drawn before, then fade it (only when true). */
      readonly reveal?: true;
    }
  /** #304 §A.3: the line's auto-fit window, posted before its data when it changes; null = all. */
  | {
      readonly t: 'fit';
      readonly id: number;
      readonly fromMs: number | null;
      readonly toMs: number | null;
    }
  | { readonly t: 'theme'; readonly id: number; readonly theme: 0 | 1 }
  /**
   * Plan #68 C2c1: every `EventMarker.atMs` of a `setEvents`, in call order (NaN kept); #69 Part 1:
   * each event's end (NaN: a point), id, kind glyph (0: none) and title, for the labels.
   */
  | {
      readonly t: 'events';
      readonly id: number;
      readonly atMs: Float64Array;
      readonly endMs?: Float64Array;
      readonly ids?: readonly string[];
      readonly glyphs?: Uint32Array;
      readonly titles?: readonly string[];
    }
  /** #69 Part 1 §4.1: the time zone's offsets, `[start, offset, …]` ms (`zones.ts`). */
  | { readonly t: 'zone'; readonly id: number; readonly pairs: Float64Array }
  /** #69 Part 1 §4.5: the single series' comparison layers (state 0 loading, 1 ready, 2 failed). */
  | {
      readonly t: 'comparison';
      readonly id: number;
      readonly layers: readonly {
        readonly offsetDays: number;
        readonly state: 0 | 1 | 2;
        readonly series: SeriesMessage | null;
      }[];
    }
  /** #69 Part 1 §4.1: a latin atlas (its JSON) and its PNG pages, in the JSON's order. */
  | { readonly t: 'atlas'; readonly json: Uint8Array; readonly pages: readonly Uint8Array[] }
  /** A face's font file: a UI face at boot, or a fallback face the worker asked for. */
  | { readonly t: 'face'; readonly file: string; readonly bytes: Uint8Array }
  | { readonly t: 'face-failed'; readonly file: string }
  /** The test build's hooks (#69 Part 1 §5, T03-024): answered with `probe-reply`. */
  | { readonly t: 'probe-device'; readonly req: number }
  | { readonly t: 'probe-contexts'; readonly req: number }
  | { readonly t: 'probe-text'; readonly req: number; readonly id: number }
  | { readonly t: 'probe-instances'; readonly req: number; readonly id: number; readonly p: number }
  | { readonly t: 'probe-counters'; readonly req: number; readonly id: number }
  /** Plan #68 C2c2: the page selection's keys and interval (`null` → no keys, no interval). */
  | {
      readonly t: 'selection';
      readonly id: number;
      readonly keys: readonly string[];
      readonly fromMs: number | null;
      readonly toMs: number | null;
      /** #69 Part 1: the waterfall's front changes at once (reduced motion). */
      readonly cut?: boolean;
    }
  /** #535: the host's emphasised series (a legend row, the keyboard's row); `null` → none. */
  | { readonly t: 'emphasis'; readonly id: number; readonly key: string | null }
  /** T27-016: one dot on the crosshair, or every row's. */
  | { readonly t: 'one-dot'; readonly id: number; readonly one: boolean }
  /** ADR-0100: the frame shows boxes: `boxWire`'s JSON, and the content unless it is as it was. */
  | {
      readonly t: 'boxes';
      readonly id: number;
      readonly json: string;
      readonly frame: BoxFrame | null;
    }
  | { readonly t: 'dispose'; readonly id: number }
  /** A record was published while the worker was idle (T03-004 revised). */
  | { readonly t: 'input' }
  /** ST (plan #68 C2d2 §3.2): records `[0, len)` of `buf` (transferred), in the ring's format. */
  | { readonly t: 'input-batch'; readonly buf: ArrayBuffer; readonly len: number }
  /**
   * Plan #68 D2 §3.1 (MT): a DSF decode. `req` is page-unique; each fetch read goes as its exact
   * bytes (transferred), in order; `decode-end` at the end of the body, `decode-abort` on an abort.
   */
  | { readonly t: 'decode-begin'; readonly req: number }
  | { readonly t: 'decode-chunk'; readonly req: number; readonly buf: ArrayBuffer }
  | { readonly t: 'decode-end'; readonly req: number }
  | { readonly t: 'decode-abort'; readonly req: number }
  /** `setData` by reference: the worker answers `chunk-missing` for another epoch or an evicted id. */
  | {
      readonly t: 'data-chunk';
      readonly id: number;
      readonly chunk: number;
      readonly epoch: number;
      /** ADR-0039: fade in over the data drawn before (only sent when true). */
      readonly crossfade?: true;
      /** The range morph: sweep in over the data drawn before, then fade it (only when true). */
      readonly reveal?: true;
    }
  /** The registered series array was collected; another epoch's release is ignored. */
  | { readonly t: 'chunk-release'; readonly chunk: number; readonly epoch: number }
  /** The probe: the chunk table's count and bytes. */
  | { readonly t: 'chunk-stats' }
  /** The probe build: post the decoded input records back. */
  | { readonly t: 'probe-input' }
  /** The probe build (plan #68 C2b §3.4): hold the frame after its presentation of `seq`. */
  | { readonly t: 'probe-freeze'; readonly id: number; readonly seq: number }
  | { readonly t: 'probe-unfreeze'; readonly id: number }
  /** The probe build (plan #68 C2c2 S11): drop every renderer and redraw, as after a device loss. */
  | { readonly t: 'probe-renew' }
  /** The probe build (plan #68 C2d1 §3.2): F1c of `series` × `points` as frame `id`'s data. */
  | {
      readonly t: 'probe-synth';
      readonly id: number;
      readonly series: number;
      readonly points: number;
    }
  /** The probe build (plan #68 C2d1 §3.2): describe frame `id`'s current chunk. */
  | { readonly t: 'probe-chunk'; readonly id: number }
  /** The probe build (plan #68 C2d1): the worker throws, a real trap (the bench's failure test). */
  | { readonly t: 'probe-trap' };

export type RenderToMain =
  /**
   * The worker's script (and its imports) has loaded and runs: the boot timeout starts here, so a
   * slow network is not counted as a slow boot (T03 §9.3).
   */
  | { readonly t: 'loaded' }
  | {
      readonly t: 'status';
      readonly status: number;
      readonly adapter: string;
      readonly cb: number;
      /** The shared memory (MT); the ST engine's memory is its own. */
      readonly memory?: WebAssembly.Memory;
    }
  /**
   * ST (plan #68 C2d2 §3.2): a batch's buffer back after the tick that applied it; `depth` is the
   * number of batches the worker held unapplied at once (1), `bad` its `INPUT_BAD` count.
   */
  | {
      readonly t: 'input-ack';
      readonly buf: ArrayBuffer;
      readonly depth: number;
      readonly bad: number;
    }
  | { readonly t: 'spawn-pool'; readonly ptr: number }
  /**
   * #611: the engine's panic hook ran (render worker or pool worker), just before its trap; no
   * payload (T05-013).
   */
  | { readonly t: 'panic' }
  /** #611: a pool worker's thread ended with an error (posted by `pool.worker.ts`). */
  | { readonly t: 'pool-error' }
  /** #611: a startup step after the status (the pool's start) threw; no payload. */
  | { readonly t: 'startup-failed' }
  /** Plan #68 D2 §3.1: bytes the pool has consumed of decode `req`. */
  | { readonly t: 'decode-credit'; readonly req: number; readonly bytes: number }
  /** A decoded range: the chunk's table id and epoch, the head, `ts` and `vs` (transferred). */
  | {
      readonly t: 'decoded';
      readonly req: number;
      readonly chunk: number;
      readonly epoch: number;
      readonly head: DecodedHeadWire;
      readonly ts: Float64Array;
      readonly vs: Float64Array[];
      /** Per series: 1 where the validity bitmap marks a null slot; null when none (#304 §A.3). */
      readonly absent?: (Uint8Array | null)[];
    }
  | {
      readonly t: 'decode-failed';
      readonly req: number;
      readonly kind: DecodeFailKind;
      readonly message: string;
      /** `error`: the `error/1` row, the coverage so far and `dash.planned`. */
      readonly row?: unknown;
      readonly coverage?: unknown;
      readonly planned?: string | null;
    }
  /** A `data-chunk` the worker could not resolve: the frame posts its values. */
  | { readonly t: 'chunk-missing'; readonly id: number; readonly chunk: number }
  /** `chunk-stats`' answer: `{count, bytes}` JSON. */
  | { readonly t: 'chunk-stats'; readonly json: string }
  | { readonly t: 'events'; readonly json: string }
  /** The probe build: `engine_probe_input()`, a JSON array of `InputRec`. */
  | { readonly t: 'probe-input'; readonly json: string }
  /** The probe build: `probe-synth`'s acknowledgement; `bytes` of values held (0 when not `ok`). */
  | {
      readonly t: 'probe-synth';
      readonly id: number;
      readonly ok: boolean;
      readonly bytes: number;
    }
  /** The probe build: `probe-chunk`'s answer, `{series, points, bytes}` JSON or `null`. */
  | { readonly t: 'probe-chunk'; readonly id: number; readonly json: string }
  /** #69 Part 1: the fallback faces the worker's text needs (their files). */
  | { readonly t: 'face-need'; readonly files: readonly string[] }
  /** The test build's hooks: a reply's JSON. */
  | { readonly t: 'probe-reply'; readonly req: number; readonly json: string };

/** Why a decode failed (plan #68 D2 §3.1). */
export type DecodeFailKind = 'error' | 'limit' | 'invalid' | 'ids' | 'busy';

/** The `decoded` head as the worker posts it (the API layer's `DecodedHead`). */
export interface DecodedHeadWire {
  readonly startMs: number;
  readonly endMs: number;
  readonly stepMs: number;
  readonly planned: string | null;
  readonly coverage: unknown;
  readonly series: readonly { readonly key: string; readonly labels: Record<string, string> }[];
}

export interface PoolMessage {
  readonly t: 'pool';
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly ptr: number;
}

/** A presentation's stage as the worker reports it. */
/** A View record's content (#69 Part 1 §3.6; `controller/view.ts` `ViewRecord`). */
export interface ViewWire {
  readonly mode: 'flat' | 'morph' | 'orbit';
  readonly t: number;
  readonly p: number;
  readonly pose: {
    readonly yaw: number;
    readonly pitch: number;
    readonly distance: number;
    readonly target: readonly [number, number, number];
    readonly projection:
      | { readonly kind: 'perspective'; readonly fovY: number }
      | { readonly kind: 'orthographic'; readonly halfHeight: number }
      | { readonly kind: 'oblique'; readonly halfHeight: number }
      | { readonly kind: 'upright'; readonly fovY: number };
    readonly depth: number;
  };
}

export interface StageWire {
  readonly plot: PlotRect;
  readonly domain: ValueRange | null;
  readonly labelW: number;
  /** Samples of series 0 (plan #68 C2b §3.3): the keyboard crosshair's range. */
  readonly pickCount: number;
  /** #69 Part 1: the 3D form's box depth. */
  readonly boxDepth?: number;
}

export type RenderEvent =
  /** The engine's summary has no `geo` member (it draws no geomap); the frame adds `geo: null`. */
  | { readonly t: 'a11y'; readonly id: number; readonly ev: Omit<FrameSummary, 'geo'> }
  | {
      readonly t: 'drawn';
      readonly id: number;
      readonly ev: DrawnEvent;
      readonly startMs: number;
      readonly endMs: number;
      readonly series: number;
      /** The frame's last applied seq when this presentation was submitted (plan #68 C2a1 §3.4). */
      readonly seq: number;
      /** The seq of its last applied Resize. */
      readonly rseq: number;
    }
  /**
   * The stage of the frame's last completed presentation of its current Resize (plan #68 C2a2
   * §3.3): its plot, value domain and value-label band, CSS px; null: no plot. Before its `drawn`.
   */
  | {
      readonly t: 'stage';
      readonly id: number;
      readonly rseq: number;
      readonly stage: StageWire | null;
    }
  /**
   * The hover of the frame's last applied Overlay (plan #68 C2b §3.3), from the build of the tick
   * that applied it; `oseq` is that record's seq.
   */
  | {
      readonly t: 'hover';
      readonly id: number;
      readonly oseq: number;
      readonly ev: HoverEvent | null;
    }
  /** A Select record answered against the presentation on screen. */
  | { readonly t: 'select'; readonly id: number; readonly item: HoverItem | null }
  /** ADR-0100: the box under the pointer changed, or (`click`) one was pressed; null: none. */
  | { readonly t: 'box'; readonly id: number; readonly box: number | null; readonly click: boolean }
  /** ADR-0100: where a scene's names go now. */
  | { readonly t: 'places'; readonly id: number; readonly at: BoxPlaces }
  /** `frame_create` succeeded: the frame's records may be published (plan #68 C2a1 §3.1). */
  | { readonly t: 'created'; readonly id: number }
  /** The last seq of the frame's records applied in one tick (the ack, §3.1). */
  | { readonly t: 'applied'; readonly id: number; readonly seq: number }
  | { readonly t: 'failed'; readonly id: number; readonly reason: 'surface' | 'readback' | 'tier' }
  /** A device restore changed the engine's tier; the frames on the old tier report `failed{tier}`. */
  | {
      readonly t: 'tier';
      readonly tier: 't1' | 't2';
      /** T03 §9.3: 1 WebGPU, 2 WebGL2. */
      readonly status: number;
      readonly adapter: string;
    }
  /** The engine cannot go on (a second device loss within 60 s): as a second trap. */
  | { readonly t: 'fatal'; readonly reason: string };

/** The events addressed to one frame. */
export type FrameEvent = Exclude<RenderEvent, { readonly t: 'fatal' } | { readonly t: 'tier' }>;
