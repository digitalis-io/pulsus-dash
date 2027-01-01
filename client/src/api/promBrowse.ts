/** The lists and small charts of the PromQL page (T07-036 to T07-038): what the server is asked and answers. */
import type { ListsApi } from './lists';
import type { LabelFilter } from './types';

export interface PromMatcher {
  readonly label: string;
  readonly op: '=' | '!=' | '=~' | '!~';
  readonly value: string;
}

/** The series that are asked about. */
export interface PromAsk {
  readonly matchers: readonly PromMatcher[];
  /** The label filters (#193); absent or [] = none. */
  readonly filters?: readonly LabelFilter[];
  readonly fromMs: number;
  readonly toMs: number;
}

export interface FacetsAsk extends PromAsk {
  readonly metric: string;
  /** Gives the values of this one too, counted without its own matchers. */
  readonly label?: string;
  readonly contains?: string;
  /** Just these values, with 0 for one that isn't there. */
  readonly only?: readonly string[];
  readonly limit?: number;
}

export interface FacetValues {
  readonly label: string;
  readonly distinct: number;
  /** Of them, those that were asked for. */
  readonly found: number;
  /** Most series first. */
  readonly items: readonly { readonly value: string; readonly series: number }[];
}

export interface Facets {
  /** Of the metric, whatever the matchers. */
  readonly series: number;
  /** Of them, those under all matchers and filters. */
  readonly matched: number;
  /** False: only a part of the series was read, so every number is "at least". */
  readonly complete: boolean;
  /** All labels of the metric, by name. */
  readonly labels: readonly { readonly name: string; readonly distinct: number }[];
  readonly values?: FacetValues;
}

/** How two metrics pair (T07-037). */
export interface Pairing {
  /** The one on the right. */
  readonly metric: string;
  /** The labels to pair by: those asked for, else the server's choice. */
  readonly on: readonly string[];
  /** Left out of `on`: they only name the address of the metric on the right. */
  readonly dropped: readonly string[];
  /** The labels that both have, with a value in common. */
  readonly shared: readonly {
    readonly label: string;
    readonly both: number;
    readonly left: number;
    readonly right: number;
  }[];
  /** … and without one. */
  readonly differ: readonly string[];
  /** Labels of the right with one value for every pair; null: only a part of the series was read. */
  readonly brings: readonly string[] | null;
  /** Those that have several values where nothing on the left pairs, so the database refuses them as they are. */
  readonly clash: readonly string[] | null;
  /** Series on the left, and those of them with a partner. */
  readonly left: number;
  readonly paired: number;
  readonly many: 'none' | 'left' | 'right' | 'both';
}

export interface PairingAsk extends PromAsk {
  readonly metric: string;
  readonly with: { readonly metric: string; readonly matchers: readonly PromMatcher[] };
  /** Pairs by just these. */
  readonly on?: readonly string[];
}

export type LendersAsk = PromAsk & { readonly metric: string };

/** A small chart of a metric, or why there is none. */
export interface PromPreview {
  readonly name: string;
  /** Evenly apart, up to now; null: a moment without data. */
  readonly points: readonly (number | null)[] | null;
  readonly reason?: 'too_many' | 'no_data' | 'failed';
}

/** Errors as `queryRange`. */
export interface PromBrowseApi extends ListsApi {
  facets(tenant: string, ask: FacetsAsk, signal?: AbortSignal): Promise<Facets>;
  pairing(tenant: string, ask: PairingAsk, signal?: AbortSignal): Promise<Pairing>;
  /** The metrics that can lend a label to this one, those that pair most first. */
  lenders(tenant: string, ask: LendersAsk, signal?: AbortSignal): Promise<readonly Pairing[]>;
  /** At most 12 names; over their last 24 hours at most. */
  previews(
    tenant: string,
    ask: PromAsk & { readonly names: readonly string[] },
    signal?: AbortSignal,
  ): Promise<readonly PromPreview[]>;
}
