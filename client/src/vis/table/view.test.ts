import { describe, expect, it } from 'vitest';
import { instant } from '../../dev/categorySynth';
import type { Thresholds } from '../thresholds';
import { cellText, DEFAULT_TABLE_OPTIONS, tableModel, type TableModel } from './model';
import { onTableMessage } from './table.worker';
import { NO_QUERY, tableView, tableViewHere, type TableQuery } from './view';
import { atOnce } from './viewCore';
import { parseExpr } from './expr';

const TH: Thresholds = {
  direction: 'above',
  steps: [
    { value: 50, state: 'watch', label: '' },
    { value: 80, state: 'degraded', label: '' },
    { value: 90, state: 'failing', label: '' },
  ],
};

/** Seven rows: jobs api/web/db, values with a NaN, a decomposed é and keys in index order. */
function model(thresholds: Thresholds | null = null): TableModel {
  const r = instant([
    { labels: { job: 'web', host: 'Café' }, value: 5 },
    { labels: { job: 'api', host: 'b-2' }, value: 3 },
    { labels: { job: 'api', host: 'a-1' }, value: Number.NaN },
    { labels: { job: 'db', host: 'café-x' }, value: 95 },
    { labels: { job: 'api', host: 'c-3' }, value: 7 },
    { labels: { job: 'web', host: 'd-4' }, value: 85 },
    { labels: { job: 'db', host: 'e-5' }, value: 55 },
  ]);
  return tableModel([{ ref: 'A', legendFormat: null, result: r }], null, DEFAULT_TABLE_OPTIONS, {
    unit: { kind: 'none' },
    thresholds,
    legendFormat: null,
  });
}

const q = (o: Partial<TableQuery>): TableQuery => ({ ...NO_QUERY, ...o });
const hosts = (m: TableModel, order: Uint32Array) =>
  Array.from(order, (r) => cellText(m, 'host', r));

describe('unit:table-view', () => {
  it('no query: every row in model order', () => {
    const m = model();
    const v = tableView(m, NO_QUERY);
    expect(Array.from(v.order)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([v.total, v.shown]).toEqual([7, 7]);
    expect(v.groups).toBeNull();
    expect(v.errors).toEqual([]);
  });

  it('multi-sort job asc, Value desc: stable, nulls last', () => {
    const m = model();
    const v = tableView(
      m,
      q({
        sort: [
          { field: 'job', dir: 'asc' },
          { field: 'Value', dir: 'desc' },
        ],
      }),
    );
    expect(hosts(m, v.order)).toEqual(['c-3', 'b-2', 'a-1', 'café-x', 'e-5', 'd-4', 'Café']);
  });

  it('nulls go last in both directions; ties by row key', () => {
    const m = model();
    const asc = tableView(m, q({ sort: [{ field: 'Value', dir: 'asc' }] }));
    const desc = tableView(m, q({ sort: [{ field: 'Value', dir: 'desc' }] }));
    expect(hosts(m, asc.order).at(-1)).toBe('a-1');
    expect(hosts(m, desc.order).at(-1)).toBe('a-1');
    const byJob = tableView(m, q({ sort: [{ field: 'job', dir: 'desc' }] }));
    // Equal jobs keep the key order (keys are in index order).
    expect(hosts(m, byJob.order)).toEqual(['Café', 'd-4', 'café-x', 'e-5', 'b-2', 'a-1', 'c-3']);
  });

  it('at most 3 sort keys are used', () => {
    const m = model();
    const four = q({
      sort: [
        { field: 'job', dir: 'asc' },
        { field: 'job', dir: 'asc' },
        { field: 'job', dir: 'asc' },
        { field: 'Value', dir: 'desc' },
      ],
    });
    expect(hosts(m, tableView(m, four).order).slice(0, 3)).toEqual(['b-2', 'a-1', 'c-3']);
  });

  it('contains ignores case and NFC-normalises both sides', () => {
    const m = model();
    const v = tableView(m, q({ filters: [{ field: 'host', op: 'contains', text: 'CAFÉ' }] }));
    expect(hosts(m, v.order)).toEqual(['Café', 'café-x']);
    expect([v.total, v.shown]).toEqual([7, 2]);
  });

  it('regex: an invalid or too long pattern is an error and filters nothing', () => {
    const m = model();
    const ok = tableView(
      m,
      q({ filters: [{ field: 'host', op: 'regex', pattern: '^[a-c]-\\d$' }] }),
    );
    expect(hosts(m, ok.order)).toEqual(['b-2', 'a-1', 'c-3']);
    const bad = tableView(m, q({ filters: [{ field: 'host', op: 'regex', pattern: '(' }] }));
    expect(bad.shown).toBe(7);
    expect(bad.errors).toEqual([
      { index: 0, message: expect.stringContaining('regular expression') as string },
    ]);
    const long = tableView(
      m,
      q({ filters: [{ field: 'host', op: 'regex', pattern: 'a'.repeat(257) }] }),
    );
    expect(long.errors[0]?.index).toBe(0);
  });

  it('regex: what isn’t known or is too much work is said, and filters nothing', () => {
    const by = (m: ReturnType<typeof model>, pattern: string) =>
      tableView(m, q({ filters: [{ field: 'host', op: 'regex', pattern }] }));
    for (const pattern of ['(?=a)', '(a)\\1', '\\p{L}', '(a{100}){100}']) {
      const v = by(model(), pattern);
      expect([v.shown, v.errors.length]).toEqual([7, 1]);
      expect(v.errors[0]?.message).toContain('can’t be used here');
    }
    const long = { ...model(), dict: model().dict.map((x) => `${x}${'a'.repeat(200_000)}`) };
    const from = performance.now();
    const v = by(long, '(\\w+\\s?)+(a|a)*a{100}:');
    expect(performance.now() - from).toBeLessThan(2_000);
    expect([v.shown, v.errors[0]?.message]).toEqual([7, expect.stringContaining('too much work')]);
  });

  it('regex: everyday patterns on a hundred thousand long texts, in the worker', () => {
    const n = 100_000;
    const texts = Array.from({ length: n }, (_, i) => {
      const own = `request-${String(i)} ${i % 10 === 0 ? 'error' : 'done'} `;
      return (
        `${own}${'some words of it '.repeat(7)}`.slice(0, 110).padEnd(110, 'x') +
        `-foo-${String(i).padStart(6, '0')}`
      );
    });
    const host = Uint32Array.from({ length: n }, (_, i) => i + 1);
    const m = {
      ...model(),
      n,
      keys: texts,
      dict: ['', ...texts],
      num: new Map(),
      str: new Map([['host', host]]),
    };
    const st = { models: new Map([[1, m]]) };
    const shown = (pattern: string) => {
      const filters = [{ field: 'host', op: 'regex', pattern }] as const;
      const r = atOnce(
        onTableMessage(st, { type: 'view', runId: 1, modelId: 1, q: q({ filters }) }),
      );
      return r !== null && 'issues' in r ? [r.shown, r.issues] : r;
    };
    expect(shown('.*foo')).toEqual([n, []]);
    expect(shown('error')).toEqual([n / 10, []]);
    expect(shown('\\w+-\\d+$')).toEqual([n, []]);
    expect(shown('(request|[a-z0-9-]{1,40}-prod)\\.')).toEqual([0, []]);
    const words = Array.from({ length: 20 }, (_, i) => `word${String(i)}x`).join('|');
    expect(shown(`(${words})`)).toEqual([0, []]);
  });

  it('regex: what is done soon is done on the page, whatever the letters; the rest is for the worker', () => {
    const n = 2_000;
    const of = (text: (i: number) => string) => {
      const dict = ['', ...Array.from({ length: n }, (_, i) => text(i))];
      const host = Uint32Array.from({ length: n }, (_, i) => i + 1);
      return {
        ...model(),
        n,
        keys: dict.slice(1),
        dict,
        num: new Map(),
        str: new Map([['host', host]]),
      };
    };
    const by = (pattern: string) => q({ filters: [{ field: 'host', op: 'regex', pattern }] });
    const japanese = of((i) => `リクエスト${String(i)}が失敗しました`.repeat(3));
    expect(tableView(japanese, by('(?i)エラー')).errors).toEqual([]);
    const names = of((i) => `web-service-with-a-long-name-${String(i).padStart(4, '0')}.internal`);
    expect(tableView(names, by('[a-z0-9-]{1,40}-prod\\.')).errors).toEqual([]);
    const long = of((i) => `${'a'.repeat(4_000)}${String(i)}`);
    expect(tableViewHere(names, by('name'))?.shown).toBe(n);
    expect(tableViewHere(long, by('a+b'))).toBeNull();
    // All filters together have the page's time.
    const one = { field: 'host', op: 'regex' as const, pattern: '(?:\\w?){25}:' };
    expect(tableViewHere(names, q({ filters: [one] }))).not.toBeNull();
    expect(tableViewHere(names, q({ filters: [one, one] }))).toBeNull();
  });

  it('cmp and between on numbers; nulls never match', () => {
    const m = model();
    const gt = tableView(m, q({ filters: [{ field: 'Value', op: 'cmp', cmp: '>', value: 50 }] }));
    expect(hosts(m, gt.order)).toEqual(['café-x', 'd-4', 'e-5']);
    const ne = tableView(m, q({ filters: [{ field: 'Value', op: 'cmp', cmp: '!=', value: 5 }] }));
    expect(ne.shown).toBe(5);
    const btw = tableView(m, q({ filters: [{ field: 'Value', op: 'between', from: 3, to: 7 }] }));
    expect(hosts(m, btw.order)).toEqual(['Café', 'b-2', 'c-3']);
  });

  it('expr: Value > 5 and not job = "api"', () => {
    const m = model();
    const v = tableView(
      m,
      q({ filters: [{ field: 'Value', op: 'expr', expr: 'Value > 5 and not job = "api"' }] }),
    );
    expect(hosts(m, v.order)).toEqual(['café-x', 'd-4', 'e-5']);
    const bad = tableView(m, q({ filters: [{ field: 'Value', op: 'expr', expr: 'Value >' }] }));
    expect(bad.errors.length).toBe(1);
    expect(bad.shown).toBe(7);
  });

  it('filters combine with and; an unknown field is an error', () => {
    const m = model();
    const v = tableView(
      m,
      q({
        filters: [
          { field: 'job', op: 'contains', text: 'api' },
          { field: 'Value', op: 'cmp', cmp: '>=', value: 4 },
          { field: 'nope', op: 'contains', text: 'x' },
        ],
      }),
    );
    expect(hosts(m, v.order)).toEqual(['c-3']);
    expect(v.errors.map((e) => e.index)).toEqual([2]);
  });

  it('issues only keeps the non-OK rows', () => {
    const m = model(TH);
    const v = tableView(m, q({ issuesOnly: true }));
    expect(hosts(m, v.order)).toEqual(['café-x', 'd-4', 'e-5']);
    expect(tableView(model(), q({ issuesOnly: true })).shown).toBe(0);
  });

  it('groupBy: groups worst first, then by value; rows keep the sort inside', () => {
    const m = model(TH);
    const v = tableView(m, q({ groupBy: 'job', sort: [{ field: 'Value', dir: 'asc' }] }));
    expect(v.groups).toEqual([
      { value: 'db', from: 0, to: 2, worst: 'failing' },
      { value: 'web', from: 2, to: 4, worst: 'degraded' },
      { value: 'api', from: 4, to: 7, worst: 'unknown' },
    ]);
    expect(hosts(m, v.order)).toEqual(['e-5', 'café-x', 'Café', 'd-4', 'b-2', 'c-3', 'a-1']);
  });
});

describe('unit:table-view expr', () => {
  it('parses and, or, not and parentheses; backtick fields; at most 32 terms', () => {
    expect(parseExpr('(a > 1 or b = "x") and not `Last #A` <= 2').ok).toBe(true);
    const many = Array.from({ length: 33 }, () => 'a > 1').join(' or ');
    const r = parseExpr(many);
    expect(r.ok).toBe(false);
    expect(parseExpr('a > 1 or').ok).toBe(false);
    expect(parseExpr('max(a) > 1').ok).toBe(false);
  });
});
