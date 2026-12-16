// unit:log-pattern-index (T26-044; #377 §5.2): `PatternIndex` over the held pages of a `LogBuffer`:
// totals and 60 bins per template, appended pages scanned once, evicted pages subtracted (by
// `step` or `prune` alone), re-fetched pages added back, `PATTERN_MAX` and Other, slot reuse with the
// Other rescan, and the slices.
import { describe, expect, it, vi } from 'vitest';
import { acceptPage, at, linesFrame, P1, Q, Q_TEMPLATES, WINDOW } from '../test/patternLines';
import { LogBuffer } from './logBuffer';
import { binOf, PatternIndex } from './patternIndex';
import { templateOf } from './templates';

vi.mock('./templates', async (importOriginal) => {
  const m = await importOriginal<typeof import('./templates')>();
  return { ...m, templateOf: vi.fn(m.templateOf) };
});

const page0 = linesFrame(Q, at(12, 0, 30));
const page1 = linesFrame(Q, at(12, 30, 30));

function complete(index: PatternIndex, b: LogBuffer): void {
  for (let i = 0; i < 1000 && !index.step(b, WINDOW, 4096); i++);
  expect(index.complete).toBe(true);
}

function byTemplate(index: PatternIndex): Map<string, { total: number; bins: number[] }> {
  return new Map(index.patterns().map((p) => [p.template, { total: p.total, bins: [...p.bins] }]));
}

describe('unit:log-pattern-index', () => {
  it('totals and bins over two pages', () => {
    const b = new LogBuffer();
    acceptPage(b, 0, page0);
    acceptPage(b, 1, page1);
    const index = new PatternIndex();
    complete(index, b);
    const m = byTemplate(index);
    expect([...m.keys()].sort()).toEqual([...Q_TEMPLATES].sort());
    for (const v of m.values()) expect(v.total).toBe(2);
    expect(m.get(P1)?.bins[0]).toBe(1);
    expect(m.get(P1)?.bins[30]).toBe(1);
    expect(m.get(P1)?.bins.reduce((a, c) => a + c, 0)).toBe(2);
    expect(index.lines).toBe(14);
    expect(index.other).toBe(0);
    expect(index.heldBytes).toBe(56);
  });

  it('bins clamp to 0…59', () => {
    const ns = (ms: number) => BigInt(ms) * 1_000_000n;
    expect(binOf(ns(WINDOW.fromMs - 1000), WINDOW)).toBe(0);
    expect(binOf(ns(WINDOW.fromMs + 59_999), WINDOW)).toBe(0);
    expect(binOf(ns(WINDOW.fromMs + 60_000), WINDOW)).toBe(1);
    expect(binOf(ns(WINDOW.toMs), WINDOW)).toBe(59);
    expect(binOf(ns(WINDOW.toMs + 60_000), WINDOW)).toBe(59);
  });

  it('appended: the new page is scanned, the held one is not scanned again', () => {
    const spy = vi.mocked(templateOf);
    spy.mockClear();
    const b = new LogBuffer();
    acceptPage(b, 0, page0);
    const index = new PatternIndex();
    complete(index, b);
    expect(byTemplate(index).get(P1)?.total).toBe(1);
    acceptPage(b, 1, page1);
    complete(index, b);
    expect(byTemplate(index).get(P1)?.total).toBe(2);
    expect(spy).toHaveBeenCalledTimes(14);
  });

  it('evicted, then re-fetched', () => {
    const b = new LogBuffer({ entries: 7 });
    acceptPage(b, 0, page0);
    const index = new PatternIndex();
    complete(index, b);
    expect(acceptPage(b, 1, page1)).toBe('appended');
    expect(b.headPage).toBe(1);
    complete(index, b);
    let m = byTemplate(index);
    for (const v of m.values()) expect(v.total).toBe(1);
    expect(m.get(P1)?.bins[0]).toBe(0);
    expect(m.get(P1)?.bins[30]).toBe(1);
    expect(index.lines).toBe(7);
    expect(index.heldBytes).toBe(28);
    // Page 0 again at the head: page 1 is evicted.
    expect(acceptPage(b, 0, page0)).toBe('prepended');
    expect(b.tailPage).toBe(1);
    complete(index, b);
    m = byTemplate(index);
    for (const v of m.values()) expect(v.total).toBe(1);
    expect(m.get(P1)?.bins[0]).toBe(1);
    expect(m.get(P1)?.bins[30]).toBe(0);
    expect(index.lines).toBe(7);
  });

  it('prune only: an evicted page is subtracted without a step', () => {
    const b = new LogBuffer({ entries: 7 });
    acceptPage(b, 0, page0);
    const index = new PatternIndex();
    complete(index, b);
    acceptPage(b, 1, page1);
    index.prune(b);
    expect(index.lines).toBe(0);
    expect(index.heldBytes).toBe(0);
    expect(index.patterns()).toHaveLength(0);
  });

  it('cap: later templates count in Other', () => {
    const b = new LogBuffer({ entries: 14 });
    acceptPage(b, 0, page0);
    acceptPage(b, 1, page1);
    const index = new PatternIndex(3);
    complete(index, b);
    expect(index.patterns().map((p) => p.template)).toEqual(Q_TEMPLATES.slice(0, 3));
    expect(index.other).toBe(8);
    expect(index.lines).toBe(14);
    // One more line evicts page 0: its three slot rows and four Other rows go.
    expect(acceptPage(b, 2, linesFrame([Q[0] ?? ''], at(12, 50)))).toBe('appended');
    expect(b.headPage).toBe(1);
    complete(index, b);
    expect(index.other).toBe(4);
    expect(byTemplate(index).get(P1)?.total).toBe(2);
  });

  it('slot reuse: freed slots go to Other templates in page order, then to new rows', () => {
    const b = new LogBuffer({ entries: 6 });
    const index = new PatternIndex(3);
    acceptPage(b, 0, linesFrame(['alpha', 'bravo', 'charlie'], at(12, 5)));
    acceptPage(b, 1, linesFrame(['delta', 'echo', 'delta'], at(12, 25)));
    complete(index, b);
    expect(index.other).toBe(3);
    expect(index.takeFreed()).toEqual([]);
    acceptPage(b, 2, linesFrame(['foxtrot', 'foxtrot', 'golf'], at(12, 45)));
    expect(b.headPage).toBe(1);
    complete(index, b);
    const m = byTemplate(index);
    expect([...m.keys()].sort()).toEqual(['delta', 'echo', 'foxtrot']);
    expect(m.get('delta')?.total).toBe(2);
    expect(m.get('delta')?.bins[25]).toBe(2);
    expect(m.get('echo')?.total).toBe(1);
    expect(m.get('echo')?.bins[25]).toBe(1);
    expect(m.get('foxtrot')?.total).toBe(2);
    expect(m.get('foxtrot')?.bins[45]).toBe(2);
    expect(index.other).toBe(1);
    expect([...index.takeFreed()].sort()).toEqual(['alpha', 'bravo', 'charlie']);
    expect(index.takeFreed()).toEqual([]);
    expect(index.lines).toBe(6);
  });

  it('slices: at most `rows` rows a step; version rises each step', () => {
    const b = new LogBuffer();
    acceptPage(b, 0, page0);
    acceptPage(b, 1, page1);
    const index = new PatternIndex();
    const done: boolean[] = [];
    const versions: number[] = [index.version];
    for (let i = 0; i < 4; i++) {
      done.push(index.step(b, WINDOW, 4));
      versions.push(index.version);
    }
    expect(done).toEqual([false, false, false, true]);
    expect(index.lines).toBe(14);
    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]).toBeGreaterThan(versions[i - 1] ?? Infinity);
    }
  });
});
