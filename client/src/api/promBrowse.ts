/** The lists and small charts of the PromQL page (T07-036 to T07-038): what the server is asked and answers. */
import type { MetricKind } from '../explore/metricKind';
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

export interface StartMetric {
  readonly name: string;
  readonly type: MetricKind;
  /** '': not known. */
  readonly help: string;
  readonly unit: string;
  /** null: not known. */
  readonly series: number | null;
  /** Queries on shared boards that name it. */
  readonly uses: number;
}

export interface StartLabel {
  readonly name: string;
  readonly uses: number;
  /** Of the sampled metrics, those that have it. */
  readonly metrics: number;
}

/** What couldn't be read. */
export type StartPart = 'types' | 'series' | 'sample' | 'uses';

export interface StartMetrics {
  /** The most used first, then by name. */
  readonly metrics: readonly StartMetric[];
  readonly missing: readonly StartPart[];
  /** There are more than those listed. */
  readonly cut: boolean;
}

export interface StartLabels {
  readonly labels: readonly StartLabel[];
  readonly missing: readonly StartPart[];
  readonly cut: boolean;
}

export interface PromNames {
  readonly names: readonly string[];
  readonly cut: boolean;
}

export interface LabelHead {
  readonly name: string;
  /** Values; with `capped` at least so many. */
  readonly distinct: number;
  readonly capped: boolean;
  /** The first values, each with the metrics that have it; null: not read. */
  readonly items: readonly { readonly value: string; readonly metrics: number | null }[];
  readonly failed?: boolean;
}

export interface FoundValues {
  readonly found: readonly { readonly label: string; readonly value: string }[];
  /** There are more in the labels that were looked in. */
  readonly more: boolean;
  /** Labels looked in so far, and all there are. */
  readonly searched: number;
  readonly of: number;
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

/** Errors as `queryRange`; `tooBroad` with a `hint` when a list would need too many reads. */
export interface PromBrowseApi {
  startMetrics(tenant: string, signal?: AbortSignal): Promise<StartMetrics>;
  /** Takes some seconds the first time. */
  startLabels(tenant: string, signal?: AbortSignal): Promise<StartLabels>;
  lists(
    tenant: string,
    ask: PromAsk & { readonly want: 'names' | 'labels'; readonly contains?: string },
    signal?: AbortSignal,
  ): Promise<PromNames>;
  /** `labels` times `values` is at most 36. */
  heads(
    tenant: string,
    ask: PromAsk & {
      readonly labels: readonly string[];
      readonly values?: number;
      readonly only?: readonly string[];
    },
    signal?: AbortSignal,
  ): Promise<readonly LabelHead[]>;
  /** Without `label` over all labels, in steps: `after` is `searched` of the step before. */
  values(
    tenant: string,
    ask: PromAsk & {
      readonly contains: string;
      readonly label?: string;
      readonly after?: number;
      readonly limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<FoundValues>;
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
