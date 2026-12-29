// unit:log-page states: what is offered when a query can't be answered as it stands.
import { describe, expect, it } from 'vitest';
import type { LogSample } from '../../api/logFields';
import { ApiError } from '../../api/types';
import {
  closed,
  filtersOf,
  inTheWay,
  knownLabels,
  knownOf,
  longerRange,
  placeLabel,
  refusedFor,
  withoutField,
} from './choices';

describe('unit:log-page choices', () => {
  it('chooses a label that the query leaves open', () => {
    const labels = ['app', 'level', 'namespace', 'service_name', 'zone'];
    expect(placeLabel(labels, '')).toBe('service_name');
    expect(placeLabel(labels, '{service_name=~".+"}')).toBe('service_name');
    expect(placeLabel(labels, '{service_name=~"a|b"}')).toBe('service_name');
    expect(placeLabel(labels, '{service_name="a"}')).toBe('app');
    expect(placeLabel(['level', 'zone'], '')).toBe('zone');
    expect(placeLabel(['level'], '')).toBeNull();
    expect(placeLabel(['detected_level', 'severity', 'zone'], '')).toBe('zone');
  });

  it('knows a refusal that a shorter time doesn’t help', () => {
    const broad = (message: string, reason?: string) =>
      refusedFor(
        new ApiError(
          'tooBroad',
          message,
          reason === undefined ? {} : { detail: { hint: { reason } } },
        ),
      );
    expect(broad('x', 'too_many_streams')).toBe('streams');
    expect(broad('query too broad: resolved 100001 streams, exceeding the cap')).toBe('streams');
    expect(broad('the log lines are too large', 'lines_too_large')).toBe('size');
    expect(refusedFor(new ApiError('timeout', 'x'))).toBe('size');
    expect(refusedFor(new ApiError('queryInvalid', 'streams'))).toBeNull();
    expect(refusedFor(new Error('x'))).toBeNull();
  });

  it('finds the filters that can go, the last first', () => {
    const all = (q: string) => filtersOf(q).map((f) => [f.chip.words, f.without]);
    expect(all('{app="x"} |= "a" | json | status="500"')).toEqual([
      ['status is 500', '{app="x"} |= "a" | json'],
      ['contains “a”', '{app="x"} | json | status="500"'],
    ]);
    expect(all('{app="x", pod="p"} | json')).toEqual([
      ['pod is p', '{app="x"} | json'],
      ['app is x', '{pod="p"} | json'],
    ]);
    expect(all('{app="x"}')).toEqual([]);
    expect(all('sum(rate({app="x"}[5m]))')).toEqual([]);
  });

  describe('which filter leaves no lines', () => {
    const sample = (total: number | null, lines = total ?? 0) =>
      ({ lines, exact: total !== null, reads: 1, missed: 0, partial: 0, total }) as LogSample;
    const way = async (q: string, answers: Readonly<Record<string, LogSample | Error>>) => {
      const asked: string[] = [];
      const signal = new AbortController().signal;
      const r = await inTheWay(
        filtersOf(q),
        (query) => {
          asked.push(query);
          const a = answers[query] ?? sample(0);
          return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
        },
        signal,
      );
      return {
        asked: asked.length,
        is: r.is,
        words: r.is === 'none' ? r.tried : r.filter.chip.words,
      };
    };
    const Q = '{app="x"} |= "a" |= "b"';

    it('tries them from the last to the first and stops at the one', async () => {
      expect(await way(Q, { '{app="x"} |= "a"': sample(7) })).toEqual({
        asked: 1,
        is: 'filter',
        words: 'contains “b”',
      });
      expect(await way(Q, { '{app="x"} |= "b"': sample(7) })).toEqual({
        asked: 2,
        is: 'filter',
        words: 'contains “a”',
      });
      // Nobody knows how many, but there are some.
      expect(await way(Q, { '{app="x"} |= "b"': sample(null, 3) })).toMatchObject({ is: 'filter' });
    });

    it('says none only when all were read, and tries four at most', async () => {
      expect(await way(Q, {})).toEqual({ asked: 2, is: 'none', words: 2 });
      expect(await way(`${Q} |= "c" |= "d" |= "e"`, {})).toEqual({
        asked: 4,
        is: 'none',
        words: 4,
      });
      expect(await way(Q, { '{app="x"} |= "a"': sample(null, 0) })).toEqual({
        asked: 2,
        is: 'unknown',
        words: 'contains “b”',
      });
    });

    it('goes on after a refusal, and stops at another failure', async () => {
      const refused = new ApiError('tooBroad', 'x');
      expect(await way(Q, { '{app="x"} |= "a"': refused, '{app="x"} |= "b"': sample(7) })).toEqual({
        asked: 2,
        is: 'filter',
        words: 'contains “a”',
      });
      expect(await way(Q, { '{app="x"} |= "a"': new ApiError('unavailable', 'x') })).toEqual({
        asked: 1,
        is: 'unknown',
        words: 'contains “b”',
      });
    });
  });

  it('offers a longer range than the one that is read', () => {
    const hour = 3_600_000;
    expect(longerRange(hour)?.from).toBe('now-24h');
    expect(longerRange(24 * hour)?.from).toBe('now-7d');
    expect(longerRange(7 * 24 * hour)).toBeNull();
  });

  it('leaves out what is asked of one field', () => {
    const level = { name: 'l', source: 'metadata', parsers: [] } as const;
    expect(withoutField('{app="x"} | l="error" |= "y"', level)).toBe('{app="x"} |= "y"');
    // The only label has to stay.
    const app = { name: 'app', source: 'label', parsers: [] } as const;
    expect(withoutField('{app="x"}', app)).toBe('{app="x"}');
  });

  it('closes a selector', () => {
    expect(closed('{app="x"')).toBe('{app="x"}');
    expect(closed('{app="x" |= "y"')).toBe('{app="x"} |= "y"');
    expect(closed('{app="x"}')).toBeNull();
    expect(closed('{app="x')).toBeNull();
    expect(closed('timeout')).toBeNull();
  });

  it('knows the level only from the server', () => {
    expect(knownLabels(['app', 'level', 'detected_level']).fields.map((f) => f.name)).toEqual([
      'app',
    ]);
    expect(knownLabels(['app'])).not.toHaveProperty('level');
    const sample = { lines: 1, exact: true, reads: 1, missed: 0, partial: 0 };
    const answer = { sample, level: null, fields: [], moreFields: false };
    expect(knownOf(answer)).toEqual({ fields: [], complete: true });
    expect(knownOf({ ...answer, moreFields: true }).complete).toBe(false);
  });
});
