// unit:log-page places (SRF-081): the lines and errors of each, without those that are too much to count.
import { describe, expect, it } from 'vitest';
import type { Api } from '../../api/Api';
import { ApiError, type LogsRequest } from '../../api/types';
import { seriesAnswer } from '../../test/logsPageKit';
import { countPlaces } from './placeCounts';

const NAMES = ['a', 'b', 'c.d', 'noisy', 'e'];

/** Every place has 10 lines, 3 of them errors; the first step isn't of the range. */
function api(o: { tooMuch?: string; fails?: ApiError } = {}) {
  const asked: string[] = [];
  const queryLogs = (_t: string, req: LogsRequest) => {
    asked.push(/=~"(.*)"\}/.exec(req.query)?.[1] ?? '');
    const names = NAMES.filter((n) => req.query.includes(n.replace('.', '\\\\.')));
    if (o.fails !== undefined && asked.length > 1) return Promise.reject(o.fails);
    if (o.tooMuch !== undefined && names.includes(o.tooMuch)) {
      return Promise.reject(new ApiError('tooBroad', 'resolved 100001 streams'));
    }
    const { series, ...rest } = seriesAnswer([99, 3, 4]);
    const [frame] = series;
    if (frame === undefined) throw new Error('no series');
    const of = (labels: Record<string, string>, values: number[]) => ({
      ...frame,
      labels,
      values: Float64Array.from(values),
    });
    return Promise.resolve({
      ...rest,
      series: names.flatMap((app) => [
        of({ app, detected_level: 'info' }, [99, 3, 4]),
        of({ app, detected_level: 'ERR' }, [99, 1, 2]),
      ]),
    });
  };
  return { asked, api: { queryLogs } as unknown as Api };
}
const count = (a: Api, tenant: string, names = NAMES) =>
  countPlaces(
    a,
    { tenant, window: { fromMs: 0, toMs: 1 }, filters: [] },
    'app',
    names,
    new AbortController().signal,
  );

describe('unit:log-page places', () => {
  it('counts all with one read', async () => {
    const s = api();
    const counts = await count(s.api, 't1');
    expect(s.asked).toEqual(['a|b|c\\\\.d|noisy|e']);
    expect(counts.get('c.d')).toEqual({ lines: 10, errors: 3 });
  });

  it('finds the one that is too much, and leaves it out from then on', async () => {
    const s = api({ tooMuch: 'noisy' });
    const counts = await count(s.api, 't2');
    expect([...counts.keys()].sort()).toEqual(['a', 'b', 'c.d', 'e']);
    expect(s.asked.length).toBeLessThanOrEqual(7);
    s.asked.length = 0;
    await count(s.api, 't2');
    expect(s.asked).toEqual(['a|b|c\\\\.d|e']);
  });

  it('stops at another failure, and after 16 reads', async () => {
    const s = api({ tooMuch: 'noisy', fails: new ApiError('unavailable', 'x') });
    expect((await count(s.api, 't3')).size).toBe(0);
    expect(s.asked).toHaveLength(2);
    const all = api();
    all.api.queryLogs = (_t, req) => {
      all.asked.push(req.query);
      return Promise.reject(new ApiError('tooBroad', 'streams'));
    };
    await count(
      all.api,
      't4',
      Array.from({ length: 60 }, (_, i) => `n${String(i)}`),
    );
    expect(all.asked).toHaveLength(16);
  });
});
