// unit:metric-book: an edit that looks up the metrics it meets writes what it would with the whole list at hand (T07-041).
import { describe, expect, it } from 'vitest';
import type { Api } from '../../api/Api';
import type { ListedName, ListPage, NamesRequest } from '../../api/lists';
import { editProm, type PromEdit } from '../../editor/lang/promql/edit';
import { readProm } from '../../editor/lang/promql/read';
import { SHAPES } from '../../test/promShapes';
import type { MetricKind } from '../metricKind';
import { FactStore, factsFor, type FactNeed } from './facts';
import { bookOf, MetricBook, type Metrics } from './metrics';
import { listsOf } from './reads';

const item = (name: string, type: MetricKind, parts?: readonly string[]): ListedName => ({
  ...{ name, type, uses: 0, checked: true, many: false, unit: 's' },
  ...(parts === undefined ? {} : { parts }),
});

/** The entry that the source has for a name of a text. */
function entryOf(name: string): ListedName {
  const base = name.replace(/_bucket$/, '');
  if (base !== name) return item(base, 'histogram', [name, `${base}_count`, `${base}_sum`]);
  return item(name, /_(?:total|count)$/.test(name) ? 'counter' : 'gauge');
}

const EDITS: readonly PromEdit[] = [
  { do: 'metric', name: 'other_total' },
  { do: 'metric', name: 'other' },
  { do: 'add', fn: 'rate' },
  { do: 'add', fn: 'max' },
  { do: 'add', fn: 'histogram_quantile' },
  { do: 'group', label: 'l_9', on: true },
];

describe('unit:metric-book', () => {
  it(`${String(SHAPES.length)} queries of boards: the same text as with all metrics known`, () => {
    let asked = 0;
    for (const text of SHAPES) {
      const r = readProm(text);
      const names = [...r.selectors.flatMap((s) => s.metric ?? []), 'other_total', 'other'];
      const source = new Map(names.map((n) => [n, entryOf(n)]));
      const whole = new MetricBook();
      whole.put([...source.values()], names);
      for (const edit of EDITS) {
        const run = (metrics: Metrics, needs: FactNeed[]) =>
          editProm(text, [edit], factsFor(r, new FactStore(), metrics, needs), {
            auto: [],
            rate: true,
          });
        const book = new MetricBook();
        let needs: FactNeed[] = [];
        let done = run(book.now(), needs);
        for (let round = 0; round < 5; round++) {
          const only = needs.flatMap((n) => (n.kind === 'metric' ? [n.name] : []));
          if (only.length === 0) break;
          asked += only.length;
          book.put(
            only.flatMap((n) => source.get(n) ?? []),
            only,
          );
          needs = [];
          done = run(book.now(), needs);
        }
        expect(done, `${text} ${JSON.stringify(edit)}`).toEqual(run(whole.now(), []));
      }
    }
    expect(asked).toBeGreaterThan(SHAPES.length);
  });

  it('what was seen stays, and a name that isn’t there is asked for once', () => {
    const book = new MetricBook();
    let told = 0;
    book.subscribe(() => told++);
    book.put([entryOf('h_bucket')], ['h_bucket']);
    book.put([{ ...item('h', 'histogram'), series: { n: 8, is: 'about' } }]); // a search that knows less
    const now = book.now();
    expect(now.listed('h_sum')).toMatchObject({ name: 'h', series: 8, isAbout: true });
    expect([now.knows('h_sum'), now.knows('gone')]).toEqual([true, false]);
    book.put([], ['gone']);
    expect([book.now().knows('gone'), book.now().typeOf('gone')]).toEqual([true, 'unknown']);
    expect(told).toBe(3);
    book.put([item('h', 'histogram')], ['gone']);
    expect(told).toBe(3);
  });

  const names = async (answer: Partial<ListPage<ListedName>>, more: Partial<NamesRequest> = {}) => {
    const about = { queryClient: {}, tenant: 't' };
    const whole = { items: [], listed: 'all', minFind: 1, missing: [] } as const;
    const api = {
      promBrowse: () => Promise.resolve({ names: () => Promise.resolve({ ...whole, ...answer }) }),
    } as unknown as Api;
    const lists = await listsOf(api, about)();
    const ask = { matchers: [], fromMs: 1, toMs: 2, what: 'metrics', only: ['jobs_done'] } as const;
    await lists.names('t', { ...ask, ...more });
    return bookOf(about);
  };
  const untyped = item('jobs_done', 'unknown');
  it.each([
    ['the source was late', { listed: 'some', reason: 'slow' }, {}],
    ['its type couldn’t be read', { items: [untyped], missing: ['types'] }, {}],
    ['it was asked for what is known without a read', { items: [untyped] }, { wait: false }],
  ] as const)('a name isn’t known when %s', async (_why, answer, ask) => {
    const book = await names(answer, ask);
    expect(book.now().knows('jobs_done')).toBe(false);
  });
  it('… and is with its type, or when it is nowhere', async () => {
    const counter = await names({ items: [item('jobs_done', 'counter')] });
    expect(counter.now().knows('jobs_done')).toBe(true);
    expect((await names({})).now().knows('jobs_done')).toBe(true);
    expect((await names({ items: [untyped] })).now().knows('jobs_done')).toBe(true);
  });
  it('nothing that isn’t known takes the place of what is', async () => {
    const book = new MetricBook();
    book.put([{ ...item('jobs_done', 'counter'), help: 'Done.' }]);
    book.put([{ ...untyped, unit: '', help: '' }], [], false);
    expect(book.now().listed('jobs_done')).toMatchObject({
      ...{ type: 'counter', help: 'Done.', unit: 's' },
    });
    expect(book.now().knows('jobs_done')).toBe(true);
  });
});
