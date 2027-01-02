/**
 * The texts of the Explore status line (plan #63 Part C §3.2, §4.2): a run error as the user reads
 * it, with whether Narrow helps; the outcome of a run; the two Run refusals (T09-015, B.8 #12).
 */
import { isApiError } from '../api/types';
import type { Diagnostic } from '../editor/lang/types';
import { formatValue } from '../i18n/format';
import { t } from '../i18n/t';
import type { Refusal, RunOutcome } from './useExploreRun';

export interface ErrorView {
  readonly text: string;
  /** The error is about the size of the window: offer Narrow. */
  readonly narrow: boolean;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Null for no error and for an `AbortError`; the §4.2 table otherwise. */
export function errorView(error: unknown, diagnostics: readonly Diagnostic[]): ErrorView | null {
  if (error === null || error === undefined) return null;
  if (error instanceof DOMException && error.name === 'AbortError') return null;
  const plain = (text: string, narrow = false): ErrorView => ({ text, narrow });
  if (!isApiError(error)) return plain(`${t('explore.error.unknown')}: ${messageOf(error)}`);
  switch (error.kind) {
    case 'queryInvalid':
      return plain(diagnostics[0]?.message ?? error.message);
    case 'tooBroad':
      return plain(error.message, true);
    case 'timeout':
      return plain(t('explore.error.timeout'), true);
    case 'busy':
      return plain(t('explore.error.busy'));
    case 'unavailable':
      return plain(`${t('explore.error.unavailable')}: ${error.message}`);
    case 'network':
      return plain(t('explore.error.network'));
    case 'partNotLoaded':
      return plain(t('explore.error.partNotLoaded'));
    case 'notFound':
      return plain(t('explore.error.notFound'));
    case 'queryTooLong':
      // The server's 413 on the planned text (plan #112 §3.10): the 64 KiB text, no Narrow.
      return plain(refusalText('tooLong'));
    default:
      return plain(`${t('explore.error.unknown')}: ${error.message}`);
  }
}

const ms = (v: number): string => formatValue(v, { kind: 'time', base: 'ms' });

const COUNT = new Intl.NumberFormat('en-GB');

/** The series of all these answers: how many there are, and how many were sent. */
export function seriesCounts(all: readonly RunOutcome[]): {
  readonly n: number;
  readonly drawn: number;
  /** A source doesn't give all: there are `n` at least. */
  readonly atLeast: boolean;
  readonly isCut: boolean;
} {
  let [drawn, n, atLeast, isCut] = [0, 0, false, false];
  for (const { result: r, planned } of all) {
    const mine = r.kind === 'series' ? r.series.length : r.kind === 'scalar' ? 1 : 0;
    drawn += planned.top?.rest === 'range' ? 0 : mine;
    n += planned.top?.series ?? mine;
    isCut ||= planned.top !== undefined;
    atLeast ||= planned.top?.partial === true;
  }
  return { n, drawn, atLeast, isCut };
}

/** How many series show: `60 of 412` of an answer that was cut, `60 of at least 5,000` where the source doesn't give all. */
export function seriesCount(all: readonly RunOutcome[]): string {
  const { n: of, drawn: shown, atLeast: isPartial, isCut } = seriesCounts(all);
  const n = COUNT.format(shown);
  if (all.some((o) => o.planned.top?.rest === 'range'))
    return isPartial ? t('explore.status.atLeast', { n: COUNT.format(of) }) : COUNT.format(of);
  return isCut
    ? t('explore.status.of', {
        n,
        all: isPartial
          ? of > shown
            ? t('explore.status.atLeast', { n: COUNT.format(of) })
            : t('explore.status.many')
          : COUNT.format(of),
      })
    : n;
}

/** `{count} series · step {step} · {duration}`, and the instant, scalar and string forms. */
export function outcomeText(o: RunOutcome, count = seriesCount([o])): string {
  const duration = ms(o.durationMs);
  const r = o.result;
  switch (r.kind) {
    case 'scalar':
      return t('explore.status.scalar', { duration });
    case 'string':
      return t('explore.status.string', { duration });
    case 'series':
      return r.stepMs === null
        ? t('explore.status.instant', { count, duration })
        : t('explore.status.range', { count, step: ms(r.stepMs), duration });
  }
}

export function refusalText(r: Refusal): string {
  return r === 'queryTooLarge' ? t('explore.error.queryTooLarge') : t('explore.error.tooLong');
}
