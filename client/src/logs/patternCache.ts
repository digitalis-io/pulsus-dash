/**
 * A pager's log patterns (T26-041): the answer per baseline, kept with the pager. Main thread; no
 * decode and no rendering here.
 */
import { useSyncExternalStore } from 'react';
import type { Api } from '../api/Api';
import type { PatternBaseline, PatternsResult } from '../api/types';
import type { Completeness } from '../data/decode';
import type { LogPager, LogPagerInput } from './logPager';

export type PatternsState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'ready'; readonly result: PatternsResult }
  | { readonly phase: 'error'; readonly error: unknown };

const IDLE: PatternsState = { phase: 'idle' };

export class PatternCache {
  readonly input: LogPagerInput;
  version = 0;

  constructor(input: LogPagerInput) {
    this.input = input;
  }

  entry(_b: PatternBaseline): PatternsState {
    return IDLE;
  }

  ensure(_api: Pick<Api, 'queryPatterns'>, _b: PatternBaseline): void {
    return;
  }

  retry(_api: Pick<Api, 'queryPatterns'>, _b: PatternBaseline): void {
    return;
  }

  subscribe =
    (_l: () => void): (() => void) =>
    () =>
      undefined;

  dispose(): void {
    return;
  }
}

const NONE = (): (() => void) => () => undefined;

export function usePatternEntry(pager: LogPager | null, _b: PatternBaseline): PatternsState {
  return useSyncExternalStore(pager?.patterns.subscribe ?? NONE, () => IDLE);
}

export function patternsCompleteness(_s: PatternsState): Completeness | null {
  return null;
}
