/** Reading source files (#888 M1): every form, and files that are not what they say. */
import { describe, expect, it } from 'vitest';
import { deeperThan, MAX_DEPTH, MAX_FILE_BYTES, readSource, type SourceBoard } from './read';
import { rec, text } from './json';

const target = { refId: 'A', expr: 'sum(up)', legendFormat: 'up' };
const panel = (id: number, x: number, y: number, title: string) => ({
  id,
  title,
  type: 'stat',
  gridPos: { x, y, w: 12, h: 7 },
  targets: [target],
  datasource: { type: 'prometheus', uid: 'm' },
});
const variable = { name: 'v', type: 'custom', query: 'a,b', current: { value: 'b' } };
const common = {
  uid: 'u1',
  title: 'Shop',
  tags: ['x'],
  time: { from: 'now-1h', to: 'now' },
  refresh: '1m',
};
const classic = {
  ...common,
  schemaVersion: 39,
  templating: { list: [variable] },
  panels: [
    panel(1, 0, 0, 'One'),
    {
      id: 2,
      type: 'row',
      title: 'More',
      collapsed: false,
      gridPos: { x: 0, y: 7, w: 24, h: 1 },
      panels: [],
    },
    panel(3, 0, 8, 'Two'),
  ],
};
const old = {
  ...common,
  schemaVersion: 14,
  templating: { list: [variable] },
  rows: [
    {
      height: 260,
      showTitle: false,
      title: 'no',
      panels: [{ ...panel(1, 0, 0, 'One'), gridPos: undefined, span: 6 }],
    },
    {
      height: '260px',
      showTitle: true,
      title: 'More',
      panels: [{ ...panel(3, 0, 0, 'Two'), gridPos: undefined, span: 6 }],
    },
  ],
};
const element = (id: number, title: string) => ({
  kind: 'Panel',
  spec: {
    id,
    title,
    data: {
      spec: {
        queries: [
          {
            spec: {
              refId: 'A',
              query: {
                kind: 'DataQuery',
                group: 'prometheus',
                datasource: { name: 'm' },
                spec: { expr: 'sum(up)', legendFormat: 'up' },
              },
            },
          },
        ],
      },
    },
    vizConfig: {
      kind: 'VizConfig',
      group: 'stat',
      spec: { options: {}, fieldConfig: { defaults: {}, overrides: [] } },
    },
  },
});
const place = (name: string) => ({
  kind: 'GridLayout',
  spec: {
    items: [
      { kind: 'GridLayoutItem', spec: { x: 0, y: 0, width: 12, height: 7, element: { name } } },
    ],
  },
});
const nested = {
  apiVersion: 'v2',
  kind: 'Dashboard',
  metadata: { name: 'u1' },
  spec: {
    title: 'Shop',
    tags: ['x'],
    timeSettings: { from: 'now-1h', to: 'now', autoRefresh: '1m' },
    variables: [
      { kind: 'CustomVariable', spec: { name: 'v', query: 'a,b', current: { value: 'b' } } },
    ],
    elements: { a: element(1, 'One'), b: element(3, 'Two') },
    layout: {
      kind: 'RowsLayout',
      spec: {
        rows: [
          { kind: 'RowsLayoutRow', spec: { title: '', layout: place('a') } },
          { kind: 'RowsLayoutRow', spec: { title: 'More', layout: place('b') } },
        ],
      },
    },
  },
};

async function read(v: unknown): Promise<SourceBoard> {
  const r = await readSource(typeof v === 'string' ? v : JSON.stringify(v));
  if (!r.ok) throw new Error(r.code);
  expect(r.key).toBe('uid:u1');
  return r.board;
}
/** What the rest of the converter reads of a board. */
const essence = (b: SourceBoard) => ({
  title: b.title,
  tags: b.tags,
  time: [b.from, b.to, b.refresh],
  variables: b.variables.map((v) => [
    text(v.raw, 'name'),
    text(v.raw, 'type'),
    text(v.raw, 'query'),
    text(v.raw, 'current', 'value'),
  ]),
  groups: b.groups
    .filter((g) => g.panels.length > 0)
    .map((g) => ({
      title: g.title ?? '',
      panels: g.panels.map((p) => ({
        id: p.id,
        title: text(p.raw, 'title'),
        type: text(p.raw, 'type'),
        x: p.grid.x,
        w: p.grid.w,
        h: p.grid.h,
        expr: text(rec({ t: (p.raw['targets'] as unknown[])[0] }, 't'), 'expr'),
      })),
    })),
});

describe('reads every form', () => {
  it('as the same board', async () => {
    const want = essence(await read(classic));
    expect(want.groups.map((g) => g.title)).toEqual(['', 'More']);
    expect(want.groups[1]?.panels[0]).toEqual({
      id: '3',
      title: 'Two',
      type: 'stat',
      x: 0,
      w: 12,
      h: 7,
      expr: 'sum(up)',
    });
    for (const form of [
      { dashboard: classic, meta: { folderTitle: 'F' } },
      { dashboard: classic },
      old,
      nested,
    ]) {
      expect(essence(await read(form))).toEqual(want);
    }
    expect(essence(await read(`\ufeff${JSON.stringify(classic)}`))).toEqual(want);
  });

  it('with the folder of the wrapper, and a key by the content without a uid', async () => {
    const r = await readSource(
      JSON.stringify({ dashboard: { ...classic, uid: '' }, meta: { folderTitle: 'Shop' } }),
    );
    expect(r.ok && r.folder).toEqual(['Shop']);
    expect(r.ok && r.key).toBe(r.ok ? `sha:${r.hash}` : '');
    const general = await readSource(
      JSON.stringify({ dashboard: classic, meta: { folderTitle: 'General' } }),
    );
    expect(general.ok && general.folder).toEqual([]);
  });

  it('with a hash of what the board is, not of who saved or looked at it last', async () => {
    const hash = async (v: unknown): Promise<string> => {
      const r = await readSource(JSON.stringify(v));
      return r.ok ? r.hash : '';
    };
    const base = await hash(classic);
    const looked = {
      ...classic,
      id: 9,
      version: 12,
      iteration: 5,
      templating: { list: [{ ...variable, current: { value: 'a' }, options: [{ value: 'a' }] }] },
    };
    expect(await hash(looked)).toBe(base);
    expect(await hash({ dashboard: Object.fromEntries(Object.entries(classic).reverse()) })).toBe(
      base,
    );
    expect(await hash({ ...classic, title: 'Shop 2' })).not.toBe(base);
    const other = structuredClone(nested);
    other.spec.variables[0] = {
      kind: 'CustomVariable',
      spec: { name: 'v', query: 'a,b', current: { value: 'a' } },
    };
    expect(await hash(other)).toBe(await hash(nested));
  });
});

describe('refuses hostile files', () => {
  it('by size and depth, before it parses them', async () => {
    const big = `{"panels":[],"title":"${'x'.repeat(MAX_FILE_BYTES)}"}`;
    expect(await readSource(big)).toEqual({ ok: false, code: 'tooLarge' });
    // Few characters, many bytes.
    expect(
      await readSource(`{"panels":[],"title":"${'€'.repeat(MAX_FILE_BYTES / 3 + 1)}"}`),
    ).toEqual({ ok: false, code: 'tooLarge' });
    const deep = (n: number): string =>
      `{"panels":[],"a":${'['.repeat(n - 1)}${']'.repeat(n - 1)}}`;
    expect(await readSource(deep(MAX_DEPTH + 1))).toEqual({ ok: false, code: 'tooDeep' });
    expect((await readSource(deep(MAX_DEPTH))).ok).toBe(true);
    // Not valid JSON, and deep: the depth is said, for the text never reaches the parser.
    expect(await readSource('['.repeat(1_000_000))).toEqual({ ok: false, code: 'tooDeep' });
    expect(deeperThan(`"${'['.repeat(100)}\\"${'['.repeat(100)}"`, 5)).toBe(false);
  });

  it('that are not JSON, or no board', async () => {
    expect(await readSource('{"panels":')).toEqual({ ok: false, code: 'notJson' });
    for (const s of [
      '[]',
      '3',
      'null',
      '"x"',
      '{}',
      '{"dashboard":[]}',
      '{"spec":{"elements":{}}}',
    ]) {
      expect(await readSource(s), s).toEqual({ ok: false, code: 'notADashboard' });
    }
    const many = JSON.stringify({
      panels: Array.from({ length: 1001 }, (_, id) => ({ id, type: 'text' })),
    });
    expect(await readSource(many)).toEqual({ ok: false, code: 'tooLarge' });
  });

  it('and leaves the prototypes alone', async () => {
    const s =
      '{"title":"x","schemaVersion":1,"panels":5,"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}},"templating":{"__proto__":{"list":[{"name":"a"}]}}}';
    const r = await readSource(s);
    expect(r.ok && r.board.notes.map((n) => [n.code, n.at])).toEqual([['memberType', '/panels']]);
    // A member of the prototype is no member of the file.
    expect(r.ok && r.board.variables).toEqual([]);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});
