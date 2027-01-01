/** Lists of any size (T07-041): a page of metrics, of labels or of values, and what it says of the whole. */
import type { MetricKind } from '../explore/metricKind';
import type { PromMatcher } from './promBrowse';
import type { LabelFilter } from './types';

export interface ListCount {
  readonly n: number;
  readonly is: 'exact' | 'about' | 'at_least';
}

interface ListRequest {
  readonly matchers: readonly PromMatcher[];
  readonly filters?: readonly LabelFilter[];
  readonly fromMs: number;
  readonly toMs: number;
  /** Plain text in any case. */
  readonly find?: string;
  /** These alone, each with its number: 20 at most, of which 12 are counted. */
  readonly only?: readonly string[];
  /** `next` of the page before; all else as it was asked then, the times too. */
  readonly after?: string;
  readonly limit?: number;
  /** False: what is known already, without a read. */
  readonly wait?: boolean;
  /** A person asks again for what was late. */
  readonly retry?: boolean;
  /** A random text of who asks, so that a newer search takes the place of the one before. */
  readonly page?: string;
}
export type NamesRequest = ListRequest & {
  readonly what: 'metrics' | 'labels';
  readonly types?: readonly MetricKind[];
};
/** Without `of` the text is looked for in all labels, step by step. */
export type ValuesRequest = ListRequest & { readonly of?: string };

export interface ListPage<T> {
  readonly items: readonly T[];
  /** `some`: what isn't in it may be there all the same. */
  readonly listed: 'all' | 'some';
  readonly reason?: 'many' | 'reading' | 'slow' | 'refused';
  /** Of all pages. */
  readonly total?: ListCount;
  readonly next?: string;
  /** This page is of another list than the one before, so entries may be missing. */
  readonly changed?: boolean;
  /** The fewest letters to look for. */
  readonly minFind: 1 | 3;
  readonly retryAt?: number;
  /** What couldn't be read about the entries: `types`, `series`, `uses`. */
  readonly missing: readonly string[];
}

export interface ListedName {
  readonly name: string;
  /** Queries on shared boards that name it. */
  readonly uses: number;
  /** False: known from elsewhere, and not looked up in this time range. */
  readonly checked: boolean;
  /** Of a label. */
  readonly values?: ListCount;
  /** Of a label: over 1,000 values, or probably so. */
  readonly many: boolean;
  readonly type?: MetricKind;
  readonly help?: string;
  readonly unit?: string;
  readonly series?: ListCount;
  /** The names that the source has for a histogram, where all of them are known. */
  readonly parts?: readonly string[];
}

export interface ListedValue {
  readonly value: string;
  /** In a search through all labels. */
  readonly label?: string;
  readonly uses: number;
  readonly checked: boolean;
  /** Metrics that have it. */
  readonly count?: ListCount;
}

export interface ListsApi {
  names(tenant: string, ask: NamesRequest, signal?: AbortSignal): Promise<ListPage<ListedName>>;
  values(tenant: string, ask: ValuesRequest, signal?: AbortSignal): Promise<ListPage<ListedValue>>;
}
