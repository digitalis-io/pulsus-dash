/**
 * What the page of one trace and its worker say to each other (ADR-0099). Times are ns after the trace began. A trace
 * goes over as columns: a step is a place in them. Findings and the sentence are kinds and numbers; the page has the words.
 */
import type { TraceAttribute } from '../../api/traces';

/** What the page shows a trace by: a lane for each value of an attribute, or a row for each step. */
export type TraceSplit = TraceAttribute | 'rows';

/** `kind` of a step, as the API numbers it. */
export const KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;
export const FAILED = 2;
/** `flags` of a step. */
export const FLAG = { orphan: 1, ring: 2, twice: 4, clock: 8, running: 16 } as const;
/** Whether somebody waited for a step (T23-040): the lowest two bits, `ANSWER`. */
export const WAITED = { yes: 0, no: 1, unsure: 2 } as const;
export const ANSWER = 3;
/**
 * The bits above them. `over`: it ended later than its parent. The others hold for it or for a step above it: `unheard`,
 * nobody waited; `doubt`, that isn't known.
 */
export const WAIT_BIT = { over: 4, unheard: 8, doubt: 16 } as const;

export interface TraceColumns {
  readonly traceId: string;
  /** ns since the epoch. */
  readonly startNs: string;
  /** Steps here, the one that was made up included. */
  readonly n: number;
  /** Step 0 was made up here: the trace has several beginnings, or none. */
  readonly madeUp: boolean;
  /** Steps that were read; with `cut` at least so many. */
  readonly total: number;
  readonly cut: null | 'bytes' | 'spans';
  /** When the last step ends: how long the picture is. */
  readonly length: number;
  readonly names: readonly string[];
  /** Two words a step, the first the higher one; none for the made-up one. */
  readonly ids: Uint32Array;
  /** -1: the first step. */
  readonly parent: Int32Array;
  readonly start: Float64Array;
  readonly end: Float64Array;
  readonly name: Uint32Array;
  readonly kind: Uint8Array;
  readonly status: Uint8Array;
  readonly flags: Uint8Array;
  /** Steps below that weren't sent. */
  readonly hidden: Uint32Array;
}

/** An attribute that can split this trace. */
export interface SplitChoice {
  readonly by: TraceAttribute;
  /** How many values. */
  readonly values: number;
  readonly score: number;
}

export interface Lane {
  /** Null: steps without the attribute; for `more` nothing. */
  readonly value: string | null;
  /** So many values share this lane, the last one; 0: it has one. */
  readonly more: number;
  /** Steps, and how long they held. */
  readonly steps: number;
  readonly held: number;
  /** Levels in use, `LEVELS` at most; steps past them share the last one. */
  readonly levels: number;
  readonly beyond: number;
}

/** Levels of a lane that are told apart. */
export const LEVELS = 64;
export const LANES = 24;

/**
 * Where errors stopped: `at` is the first step above that didn't fail. `unknown`: it wasn't recorded. `unheard`: nobody
 * was waiting.
 */
export type Stopped = { readonly at: number } | 'caller' | 'unknown' | 'unheard';

/** The first step's, where all it is about is told: `i` is a step to go to. */
export type Finding =
  /** `alike`: all took about the same time. */
  | {
      readonly t: 'attempts';
      readonly i: number;
      readonly n: number;
      readonly failed: number;
      readonly alike: boolean;
    }
  | { readonly t: 'row'; readonly i: number; readonly n: number }
  | { readonly t: 'together'; readonly i: number; readonly n: number }
  | {
      readonly t: 'errors';
      readonly i: number;
      readonly n: number;
      readonly stopped: Stopped;
    }
  | { readonly t: 'silent'; readonly i: number };

/** `from` to `to` is the time it is about, `ns` how long in all. */
export type Found = Finding & { readonly from: number; readonly to: number; readonly ns: number };

/** Who held longest: steps of one name in one lane. `i`: the one that held longest. */
export interface Holder {
  readonly i: number;
  readonly lane: number;
  readonly ns: number;
}

export type Sentence =
  /** `also`: a place in `findings`, of one about the same. */
  | { readonly t: 'held'; readonly by: Holder; readonly also: number | null }
  /** It can't be told whether it was waited for step `i` (null: it was several, or one that isn't here), for `ns` of the longest's time. */
  | { readonly t: 'unsure'; readonly i: number | null; readonly ns: number }
  | { readonly t: 'nobody'; readonly first: readonly Holder[] }
  | { readonly t: 'cut' };

export interface TracePath {
  readonly span: Uint32Array;
  readonly from: Float64Array;
  readonly to: Float64Array;
  /** Of each stretch the time in which it isn't known whether the step waited for one below. */
  readonly unsure: Float64Array;
}

/** From so many like steps in a row on they are folded into one row. */
export const RUN = 8;
/** With more rows than this right below a step, like ones are folded wherever they stand there. */
export const CROWD = 100;

/** What the colour of a row tells: what splits the trace, or the kind or the name of its step. */
export type Tells = 'split' | 'kind' | 'name';

/**
 * The steps as rows, in the order of the calls (T23-042). A line is a step, or a run of like steps of one caller: its steps
 * stand below it, one deeper, each with its own.
 */
export interface TraceRows {
  /** The step of each line, or -1 less the number of its run. */
  readonly line: Int32Array;
  readonly depth: Uint32Array;
  /** The line after the last one below it. */
  readonly end: Uint32Array;
  /** The line of each step; -1: the one that was made up has none. */
  readonly at: Int32Array;
  /** The steps of run `k`, by start, from `runsAt[k]` to `runsAt[k + 1]`, with the latest end so far beside each. */
  readonly of: Uint32Array;
  readonly until: Float64Array;
  readonly runsAt: Uint32Array;
  /** Of each run: how long at least one of its steps was at work, how long it held with all below it, how many of its own failed. */
  readonly runTook: Float64Array;
  readonly runHeld: Float64Array;
  readonly runFailed: Uint32Array;
  /** The lines of all steps that failed, from the top. */
  readonly failures: Uint32Array;
  /** Rows while every run is folded. */
  readonly closed: number;
  readonly tells: Tells;
  /** Of each step a place in the series colours. Of more values than colours those that held least share the last. */
  readonly hueOf: Uint8Array;
}

export interface TraceFacts {
  readonly by: TraceAttribute;
  /** Null: the page shows lanes. */
  readonly rows: TraceRows | null;
  readonly lanes: readonly Lane[];
  readonly laneOf: Uint8Array;
  readonly levelOf: Uint8Array;
  /** Null: reading stopped early, so nobody is named. */
  readonly path: TracePath | null;
  /** Of each step one of `WAITED`, with the bits of `WAIT_BIT`. */
  readonly waited: Uint8Array;
  /** Its duration without what children cover that it waited for; NaN: not known, steps below it are missing. */
  readonly own: Float64Array;
  readonly held: Float64Array;
  /** The steps by lane, each lane's by start: lane `l` has those from `lanesAt[l]` to `lanesAt[l + 1]`. */
  readonly order: Uint32Array;
  readonly lanesAt: Uint32Array;
  /** The latest end among each `BLOCK` places of `order`. */
  readonly latest: Float64Array;
  /** When the first step ended. */
  readonly answeredAt: number;
  readonly findings: readonly Found[];
  readonly sentence: Sentence;
}

export const BLOCK = 64;
/** Slices of a silhouette. */
export const SLICES = 4096;

/** How many steps were at work, a slice of time each. */
export interface Silhouette {
  readonly by: TraceAttribute;
  readonly from: number;
  readonly to: number;
  /** Of steps without children; `SLICES` a lane, one lane after the other. */
  readonly work: Float32Array;
  /** Of steps that have some: they wait. */
  readonly wait: Float32Array;
}

/** An attribute as it is shown. */
export type Pair = readonly [key: string, value: string];

export interface SpanDetail {
  readonly attrs: readonly Pair[];
  readonly resource: readonly Pair[];
  /** `at`: ns after the trace began, or null. */
  readonly events: readonly {
    readonly at: number | null;
    readonly name: string;
    readonly attrs: readonly Pair[];
  }[];
  readonly links: readonly { readonly trace: string; readonly step: string }[];
  readonly message: string;
}

export type ToWorker =
  | { readonly t: 'chunk'; readonly bytes: ArrayBuffer }
  /** The body has ended. */
  | { readonly t: 'done' }
  /** Nothing more comes: the connection broke, or it was stopped. */
  | { readonly t: 'over' }
  /** Null: none. `asked` wins with one value, `liked` with two; else the rule chooses. */
  | {
      readonly t: 'split';
      readonly asked: TraceSplit | null;
      readonly liked: TraceSplit | null;
    }
  | { readonly t: 'silhouette'; readonly from: number; readonly to: number }
  | { readonly t: 'span'; readonly i: number };

/** `server`: it said so in the body. `short`: the body ended early. `broken`: it can't be read. `work`: a fault of ours. */
export type Trouble = 'server' | 'short' | 'broken' | 'work';

export type FromWorker =
  | { readonly t: 'trace'; readonly cols: TraceColumns }
  | { readonly t: 'facts'; readonly facts: TraceFacts; readonly splits: readonly SplitChoice[] }
  | { readonly t: 'silhouette'; readonly of: Silhouette }
  /** `loading`: it hasn't come yet. `dropped`: it won't. */
  | { readonly t: 'span'; readonly i: number; readonly detail: SpanDetail | 'loading' | 'dropped' }
  /** All of the body was read; `lost`: what the server said it left out. */
  | { readonly t: 'end'; readonly lost: readonly string[] }
  /** What came before it stays. */
  | { readonly t: 'error'; readonly why: Trouble; readonly message: string };
