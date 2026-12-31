/**
 * Traces (SRF-040 to 048): what the server is asked and answers. The shapes are the generated ones of
 * `api/openapi.yaml`, under shorter names; nothing is declared here a second time (ADR-0015).
 */
import type { components } from './gen/schema';

type S = components['schemas'];

/** Something steps are told apart by. None has a meaning of its own (SRF-085). */
export type TraceAttribute = Readonly<S['TraceAttribute']>;
export type TraceKeyAttribute = Readonly<S['TraceKeyAttribute']>;
export type TraceScope = S['TraceScope'];
/** A value with its type: TraceQL tells `"1"` from `1`. */
export type TraceValue = Readonly<S['TraceValue']>;
/** One line of a trace (ADR-0099). */
export type TraceLine = Readonly<S['TraceLine']>;
export type TracesRequest = Readonly<S['TraceqlRangeRequest']>;
export type TracesAnswer = Readonly<S['TraceqlRangeResponse']>;
export type TraceSummary = Readonly<S['TraceSummary']>;
export type TraceTags = Readonly<S['TraceTagsResponse']>;
export type TraceTagValues = Readonly<S['TraceTagValuesResponse']>;
export type SplitsRequest = Readonly<S['TraceSplitsRequest']>;
export type Splits = Readonly<S['TraceSplitsResponse']>;
export type GroupsRequest = Readonly<S['TraceGroupsRequest']>;
export type Groups = Readonly<S['TraceGroupsResponse']>;
export type CompareRequest = Readonly<S['TraceCompareRequest']>;
export type Compared = Readonly<S['TraceCompareResponse']>;
export type HeldRequest = Readonly<S['TraceHeldRequest']>;
export type Held = Readonly<S['TraceHeldResponse']>;
export type HeldRangeRequest = Readonly<S['TraceHeldRangeRequest']>;
export type HeldRange = Readonly<S['TraceHeldRangeResponse']>;
export type CallsRequest = Readonly<S['TraceCallsRequest']>;
export type Calls = Readonly<S['TraceCallsResponse']>;

/** Which steps the values of an attribute are looked for in. */
export interface TagValuesAsk {
  readonly query?: string;
  readonly from: number;
  readonly to: number;
  readonly limit?: number;
}

/** Errors are `queryRange`'s. */
export interface TracesApi {
  /** A search, or series over time. */
  range(tenant: string, req: TracesRequest, signal?: AbortSignal): Promise<TracesAnswer>;
  /**
   * One trace, as the bytes of its lines (`TraceLine`), each chunk as it comes and never cut to a line. It resolves
   * when the body has ended, which isn't yet a whole trace: that has the line `end`. `at`: about when it was, in ms.
   */
  trace(
    tenant: string,
    id: string,
    at: number | null,
    on: (bytes: ArrayBuffer) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  /** The attributes there are, of one scope or all. */
  tags(tenant: string, scope?: TraceScope, signal?: AbortSignal): Promise<TraceTags>;
  values(
    tenant: string,
    of: TraceAttribute,
    ask: TagValuesAsk,
    signal?: AbortSignal,
  ): Promise<TraceTagValues>;
  /** The attributes that split these traces best. */
  splits(tenant: string, req: SplitsRequest, signal?: AbortSignal): Promise<Splits>;
  /** Count, failures and durations by one to three attributes. */
  groups(tenant: string, req: GroupsRequest, signal?: AbortSignal): Promise<Groups>;
  /** What the selected requests have and the others don't. */
  compare(tenant: string, req: CompareRequest, signal?: AbortSignal): Promise<Compared>;
  /** Who held each of these traces, and when. */
  held(tenant: string, req: HeldRequest, signal?: AbortSignal): Promise<Held>;
  heldRange(tenant: string, req: HeldRangeRequest, signal?: AbortSignal): Promise<HeldRange>;
  /** Who calls whom. */
  calls(tenant: string, req: CallsRequest, signal?: AbortSignal): Promise<Calls>;
}

/** An attribute as TraceQL writes it: `resource."a b"`, `name`. */
export function attributeText(a: TraceAttribute): string {
  if ('intrinsic' in a) return a.intrinsic;
  const plain = /^[A-Za-z_][\w./-]*$/.test(a.key);
  return `${a.scope}.${plain ? a.key : JSON.stringify(a.key)}`;
}
