// unit:log-patterns-view (#376 §4.2, §5.1, file C): `PatternCache`, a pager's patterns per baseline
// (T26-041), and the completeness the notice and badge read in Patterns (T26-049, PRF-031).
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/types';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { patternsR, scriptedPatternsApi } from '../test/patternsFixture';
import { PatternCache, patternsCompleteness } from './patternCache';
import type { LogPagerInput } from './logPager';

const input: LogPagerInput = {
  tenant: 't1',
  query: '{app="checkout"}',
  fromMs: 1795089600000,
  toMs: 1795093200000,
  widthPx: 800,
  direction: 'backward',
};

describe('unit:log-patterns-view (PatternCache)', () => {
  it('ensure twice sends one call; the answer is ready', async () => {
    const api = scriptedPatternsApi();
    const cache = new PatternCache(input);
    cache.ensure(api, '7d');
    cache.ensure(api, '7d');
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.tenant).toBe('t1');
    expect(api.calls[0]?.req).toEqual({
      query: '{app="checkout"}',
      fromMs: 1795089600000,
      toMs: 1795093200000,
      baseline: '7d',
    });
    expect(cache.entry('7d').phase).toBe('loading');
    expect(cache.entry('prev').phase).toBe('idle');
    await api.calls[0]?.resolve(patternsR());
    expect(cache.entry('7d')).toEqual({ phase: 'ready', result: patternsR() });
  });

  it('an answer after dispose() changes nothing and calls no listener', async () => {
    const api = scriptedPatternsApi();
    const cache = new PatternCache(input);
    let heard = 0;
    cache.subscribe(() => {
      heard += 1;
    });
    cache.ensure(api, '7d');
    const before = heard;
    cache.dispose();
    expect(api.calls[0]?.signal?.aborted).toBe(true);
    await api.calls[0]?.resolve(patternsR());
    expect(cache.entry('7d').phase).toBe('loading');
    expect(heard).toBe(before);
  });

  it('a rejection is an error; retry sends again', async () => {
    const api = scriptedPatternsApi();
    const cache = new PatternCache(input);
    cache.ensure(api, '1d');
    await api.calls[0]?.reject(new ApiError('timeout', 'timed out'));
    expect(cache.entry('1d').phase).toBe('error');
    cache.retry(api, '1d');
    expect(api.calls).toHaveLength(2);
    expect(cache.entry('1d').phase).toBe('loading');
  });

  it('an abort is not an error', async () => {
    const api = scriptedPatternsApi();
    const cache = new PatternCache(input);
    cache.ensure(api, '7d');
    await api.calls[0]?.reject(new DOMException('The operation was aborted.', 'AbortError'));
    expect(cache.entry('7d').phase).toBe('loading');
  });

  it('patternsCompleteness: R with its approximation note; null unless a patterns answer', () => {
    const r = patternsR();
    const cov = r.coverage;
    if (cov === null) throw new Error('R has coverage');
    const ready = {
      phase: 'ready' as const,
      result: { ...r, coverage: { ...cov, unverified: 2 } },
    };
    expect(patternsCompleteness(ready)).toEqual({
      ...EMPTY_COMPLETENESS,
      infos: ['NEW compares templates with the baseline window; 2 not checked'],
    });
    expect(patternsCompleteness({ phase: 'ready', result: { ...r, approximation: null } })).toEqual(
      EMPTY_COMPLETENESS,
    );
    expect(patternsCompleteness({ phase: 'loading' })).toBeNull();
    expect(patternsCompleteness({ phase: 'error', error: new Error('x') })).toBeNull();
    expect(
      patternsCompleteness({ phase: 'ready', result: { kind: 'pipeline', planned: r.planned } }),
    ).toBeNull();
  });
});
