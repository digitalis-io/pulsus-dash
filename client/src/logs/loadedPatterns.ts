/** Stub (#377 tests first). */
import type { Api } from '../api/Api';
import type { PatternBaseline, PatternStatus } from '../api/types';
import type { LogPager } from './logPager';
import { PatternIndex } from './patternIndex';
import type { ListRow } from './patterns';

export const STATUS_BATCH = 200;
export const STATUS_GAP_MS = 2000;
export type StatusPhase = 'idle' | 'checking' | 'error';

export interface BaselineStatuses {
  readonly statuses: ReadonlyMap<string, PatternStatus>;
  readonly phase: StatusPhase;
  readonly baselineEmpty: boolean;
  readonly unverified: number;
  readonly pending: number;
}

export class LoadedPatterns {
  readonly index: PatternIndex;
  readonly version: number = 0;

  constructor(pager: LogPager, opts: { max?: number; now?: () => number } = {}) {
    void pager;
    this.index = new PatternIndex(opts.max);
  }

  statuses(b: PatternBaseline): BaselineStatuses {
    void b;
    return { statuses: new Map(), phase: 'idle', baselineEmpty: false, unverified: 0, pending: 0 };
  }

  show(api: Pick<Api, 'queryPatterns'>, b: PatternBaseline): void {
    void api;
    void b;
  }

  hide(): void {}

  pump(): void {}

  retry(b: PatternBaseline): void {
    void b;
  }

  subscribe = (l: () => void): (() => void) => {
    void l;
    return () => undefined;
  };

  dispose(): void {}
}

export interface LoadedView {
  readonly rows: readonly ListRow[];
  readonly status: BaselineStatuses;
  readonly scanning: boolean;
  readonly lines: number;
  readonly other: number;
  readonly version: number;
}
