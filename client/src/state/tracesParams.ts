import type { TraceAttribute } from '../api/traces';
import type { Value } from '../traces/query/value';
import type { SearchParamPair } from './contextSearch';

type Pairs = readonly SearchParamPair[];

/** Requests between two times (ms since the epoch) and two durations (ns). */
export interface TraceSelected {
  readonly from: number;
  readonly to: number;
  readonly min: number;
  readonly max: number;
}

export interface FindAsks {
  /** The TraceQL text. */
  readonly q: string;
  /** What the list is made by; null: the rule chooses. */
  readonly by: TraceAttribute | null;
  readonly sel: TraceSelected | null;
  /** What the picture shows, a word of the page's menu; blank: requests by duration. */
  readonly show: string;
  /** It stands up. */
  readonly stands: boolean;
}

export interface OneAsks {
  readonly split: TraceAttribute | null;
  /** The id of the open step, 16 hex digits. */
  readonly step: string | null;
  /** The part in view, in µs after the trace began. */
  readonly view: { readonly from: number; readonly to: number } | null;
  /** About when it was, in ms since the epoch. */
  readonly at: number | null;
}

export interface TwoAsks {
  /** Ids of traces, 16 or 32 hex digits. */
  readonly a: string | null;
  /** Null: a usual one. */
  readonly b: string | null;
  readonly split: TraceAttribute | null;
}

export interface MapAsks {
  readonly q: string;
  readonly by: TraceAttribute | null;
  /** The box that is chosen, by its value; its value is null for steps without the attribute. */
  readonly focus: { readonly value: Value | null } | null;
  readonly stands: boolean;
}

export const readFind = (rest: Pairs): FindAsks => ({
  q: `${rest.length}?`,
  by: null,
  sel: null,
  show: '',
  stands: false,
});
export const writeFind = (_rest: Pairs, _p: FindAsks): SearchParamPair[] => [];
export const readOne = (rest: Pairs): OneAsks => ({
  split: null,
  step: null,
  view: null,
  at: rest.length,
});
export const writeOne = (_rest: Pairs, _p: OneAsks): SearchParamPair[] => [];
export const readTwo = (rest: Pairs): TwoAsks => ({ a: `${rest.length}?`, b: null, split: null });
export const writeTwo = (_rest: Pairs, _p: TwoAsks): SearchParamPair[] => [];
export const readMap = (rest: Pairs): MapAsks => ({
  q: `${rest.length}?`,
  by: null,
  focus: null,
  stands: false,
});
export const writeMap = (_rest: Pairs, _p: MapAsks): SearchParamPair[] => [];
