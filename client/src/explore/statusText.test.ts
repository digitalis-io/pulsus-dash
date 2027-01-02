import { describe, expect, it } from 'vitest';
import { ApiError, type ApiErrorKind } from '../api/types';
import { plannedAs } from '../test/exploreTestKit';
import { EMPTY_COMPLETENESS, fixture } from '../test/histogramFixtures';
import type { ExploreResult } from '../vis/autovis';
import { errorView, outcomeText, refusalText, seriesCount } from './statusText';
import type { RunOutcome } from './useExploreRun';

const outcome = (result: ExploreResult): RunOutcome => ({
  text: 'up',
  planned: plannedAs('up'),
  result,
  durationMs: 120,
});
const two = fixture([
  { labels: { job: 'a' }, values: [1, 2] },
  { labels: { job: 'b' }, values: [3, 4] },
]);

describe('statusText', () => {
  it.each([
    ['tooBroad', 'too many series', { text: 'too many series', narrow: true }],
    [
      'timeout',
      'x',
      { text: 'The query timed out. Narrow the time range or the query.', narrow: true },
    ],
    [
      'busy',
      'x',
      {
        text: 'Too many queries are running for this tenant. Try again in a moment.',
        narrow: false,
      },
    ],
    ['unavailable', 'down', { text: 'PulsusDB is unavailable: down', narrow: false }],
    ['network', 'x', { text: 'The server could not be reached.', narrow: false }],
    [
      'partNotLoaded',
      'x',
      {
        text: 'A part of the page could not be loaded. A new version may have been released: save your changes, then reload the page.',
        narrow: false,
      },
    ],
    ['notFound', 'x', { text: 'This tenant no longer exists.', narrow: false }],
    ['badResponse', 'bad body', { text: 'The query failed: bad body', narrow: false }],
    ['unknown', 'odd', { text: 'The query failed: odd', narrow: false }],
  ] as [ApiErrorKind, string, unknown][])('%s', (kind, message, view) => {
    expect(errorView(new ApiError(kind, message), [])).toEqual(view);
  });

  it('queryTooLong is the 64 KiB text, without Narrow', () => {
    expect(errorView(new ApiError('queryTooLong', 'm'), [])).toEqual({
      text: refusalText('tooLong'),
      narrow: false,
    });
  });

  it('queryInvalid takes the diagnostic, else the message', () => {
    const e = new ApiError('queryInvalid', 'bad', { detail: { position: 1 } });
    expect(
      errorView(e, [{ from: 0, to: 1, message: 'bad (position unknown)', positionKnown: false }]),
    ).toEqual({ text: 'bad (position unknown)', narrow: false });
    expect(errorView(e, [])).toEqual({ text: 'bad', narrow: false });
  });

  it('any other error is unknown; null and AbortError are not shown', () => {
    expect(errorView(new Error('boom'), [])).toEqual({
      text: 'The query failed: boom',
      narrow: false,
    });
    expect(errorView(null, [])).toBeNull();
    expect(errorView(new DOMException('aborted', 'AbortError'), [])).toBeNull();
  });

  it('outcome texts', () => {
    expect(
      outcomeText(
        outcome({
          kind: 'series',
          source: 'range',
          series: two,
          stepMs: 5000,
          completeness: EMPTY_COMPLETENESS,
        }),
      ),
    ).toBe('2 series · step 5 s · 120 ms');
    expect(
      outcomeText(
        outcome({
          kind: 'series',
          source: 'instant',
          series: two.slice(0, 1),
          stepMs: null,
          completeness: EMPTY_COMPLETENESS,
        }),
      ),
    ).toBe('1 series · 120 ms');
    expect(
      outcomeText(
        outcome({
          kind: 'scalar',
          scalar: { value: 1, timestampMs: 0 },
          completeness: EMPTY_COMPLETENESS,
        }),
      ),
    ).toBe('Scalar · 120 ms');
    expect(
      outcomeText(outcome({ kind: 'string', value: 'x', completeness: EMPTY_COMPLETENESS })),
    ).toBe('String · 120 ms');
  });

  it('how many series an answer that was cut is of (T07-043)', () => {
    const cut = (series: number, partial: boolean) => {
      const o = outcome({
        kind: 'series',
        source: 'range',
        series: two,
        stepMs: 5000,
        completeness: EMPTY_COMPLETENESS,
      });
      const top = { k: 2, by: 'mean', series, partial } as const;
      return { ...o, planned: { ...o.planned, top } };
    };
    expect(outcomeText(cut(1412, false))).toBe('2 of 1,412 series · step 5 s · 120 ms');
    expect(seriesCount([cut(1412, true)])).toBe('2 of at least 1,412');
    expect(seriesCount([cut(0, true)])).toBe('2 of many');
    expect(seriesCount([cut(1412, false), cut(8, true)])).toBe('4 of at least 1,420');
  });

  it('refusal texts', () => {
    expect(refusalText('queryTooLarge')).toBe(
      'This query is over 128 KB. Completion is paused, and it cannot be run until it is shorter.',
    );
    expect(refusalText('tooLong')).toBe(
      'The query to send, with any rate applied, is over 64 KiB, the most the server accepts. Shorten it.',
    );
  });
});
