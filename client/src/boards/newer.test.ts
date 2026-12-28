/** unit:board-newer-values (#888, T11-016): a value that this version doesn't know is a newer board's. */
import { describe, expect, it } from 'vitest';
import type { BoardSpec, PanelSpec } from '../api/types';
import { boardFixtures, LATER, newerCases } from '../test/newerBoards';
import { listed, unlistedIn } from './listed';
import { drawnBoard, drawnRefresh, isCutPanel, isNewerBoard, isNewerPanel } from './newer';
import { OPTION_VALUES } from './options';
import { checkBoardSpec } from './spec';

const CASES = newerCases();
const panelsOf = (s: BoardSpec): PanelSpec[] => [
  ...s.panels,
  ...s.sections.flatMap((x) => x.panels),
];
const one = (panel: object, more: object = {}): BoardSpec =>
  ({
    title: 'B',
    panels: [
      {
        id: 'p-1',
        title: 'A',
        grid: { x: 0, y: 0, w: 6, h: 8 },
        query: { lang: 'promql', text: 'up' },
        ...panel,
      },
    ],
    sections: [],
    ...more,
  }) as unknown as BoardSpec;

describe('unit:board-newer-values', () => {
  it('no fixture of any version is newer, and each is drawn as it is', () => {
    const files = boardFixtures();
    expect(files.length).toBeGreaterThan(38);
    for (const [name, spec] of files) {
      expect(isNewerBoard(spec), name).toBe(false);
      const drawn = panelsOf(drawnBoard(spec));
      panelsOf(spec).forEach((p, i) => {
        expect(drawn[i], name).toBe(p);
        expect(isNewerPanel(p), name).toBe(false);
        expect(isCutPanel(p), name).toBe(false);
      });
    }
  });

  it('an unknown value in every member with a list, on every kind that has it', () => {
    expect(CASES.length).toBeGreaterThan(150);
    const missed = CASES.filter((c) => !isNewerBoard(c.spec)).map((c) => c.name);
    expect(missed).toEqual([]);
  });

  it('every list of the options is asked by its rule', () => {
    const asked = new Set<readonly unknown[]>();
    for (const c of CASES) for (const l of unlistedIn(() => checkBoardSpec(c.spec))) asked.add(l);
    // What no fixture has a value of.
    const more = [
      {
        kind: 'table',
        options: { columns: [{ field: 'a', cell: { type: 'gauge', mode: LATER } }] },
      },
      {
        kind: 'table',
        options: { columns: [{ field: 'a', cell: { type: 'colorBackground', mode: LATER } }] },
      },
      {
        kind: 'table',
        options: { columns: [{ field: 'a', cell: { type: 'action', label: 'x', pivot: LATER } }] },
      },
      { kind: 'bargauge', options: { sort: LATER, mode: LATER } },
      { kind: 'table', options: { labels: LATER } },
      { kind: 'geomap', options: { labels: LATER } },
      { kind: 'stat', options: { orientation: LATER } },
    ].map((vis) => one({ vis }));
    for (const spec of more) {
      expect(isNewerBoard(spec), JSON.stringify(spec.panels[0]?.vis)).toBe(true);
      for (const l of unlistedIn(() => checkBoardSpec(spec))) asked.add(l);
    }
    const never = Object.entries(OPTION_VALUES)
      .filter(([, list]) => !asked.has(list))
      .map(([name]) => name);
    expect(never).toEqual([]);
  });

  it('a key, a function of a variable’s query, a base of a log axis', () => {
    expect(isNewerBoard(one({ later: 1, vis: { kind: 'line' } }))).toBe(true);
    const axes = { left: { scale: { kind: 'log', base: 3 } } };
    expect(isNewerBoard(one({ vis: { kind: 'line', axes } }))).toBe(true);
    const variable = (text: string) => ({
      name: 'q',
      label: '',
      kind: 'query',
      query: { lang: 'promql', text },
      multi: false,
      includeAll: false,
      sort: 'none',
      refresh: 'load',
    });
    const board = (text: string) => one({ vis: { kind: 'line' } }, { variables: [variable(text)] });
    expect(isNewerBoard(board('label_values(up, job)'))).toBe(false);
    expect(isNewerBoard(board('later_values(up, job)'))).toBe(true);
    expect(isNewerBoard(board('label_values('))).toBe(false);
  });

  it('a type that is wrong, a number out of its limits, a text too long: not newer', () => {
    const wrong = [
      { title: 'x'.repeat(201), vis: { kind: 'line' } },
      { vis: { kind: 'line', options: { lineWidth: 99 } } },
      { vis: { kind: 'line', options: { drawStyle: 7 } } },
      { vis: { kind: 'stat', options: { min: 5, max: 1 } } },
      { vis: { kind: 'line', unit: { id: 'custom' } } },
      { vis: { kind: 'table', options: { columns: [{ field: 'a', width: 1 }] } } },
      { vis: { kind: 'geomap', options: { size: { min: 30, max: 5 } } } },
      { vis: { kind: 'line', thresholds: { direction: 'above', steps: [] } } },
      { minStep: 'often', vis: { kind: 'line' } },
      { description: '', vis: { kind: 'line' } },
      { vis: { kind: 'line', legendFormat: '' } },
    ];
    for (const p of wrong) {
      const spec = one(p);
      expect(checkBoardSpec(spec), JSON.stringify(p)).not.toEqual([]);
      expect(isNewerBoard(spec), JSON.stringify(p)).toBe(false);
    }
  });

  it('remembers what one check asked, and nothing after it', () => {
    const list = ['a'];
    const outer = unlistedIn(() => {
      expect(unlistedIn(() => listed(list, 'b')).size).toBe(1);
      listed(list, 'a');
    });
    expect(outer.size).toBe(0);
    expect(listed(list, 'b')).toBe(false);
  });
});

describe('unit:board-newer-values: what is drawn', () => {
  it('every panel is one that this version’s rules allow, or says that it can’t be drawn', () => {
    let cut = 0;
    let gone = 0;
    for (const c of CASES) {
      const before = JSON.stringify(c.spec);
      const drawn = drawnBoard(c.spec);
      expect(JSON.stringify(c.spec), c.name).toBe(before);
      panelsOf(drawn).forEach((p, i) => {
        const was = panelsOf(c.spec)[i];
        expect([p.id, p.title, p.grid], c.name).toEqual([was?.id, was?.title, was?.grid]);
        if (isNewerPanel(p)) {
          gone++;
          return;
        }
        if (isCutPanel(p)) cut++;
        const steps = p.vis.thresholds?.steps.map((s) =>
          (s.state as string) === 'unknown' ? { ...s, state: 'watch' as const } : s,
        );
        const th = p.vis.thresholds;
        const known =
          steps === undefined || th === undefined
            ? p
            : { ...p, vis: { ...p.vis, thresholds: { ...th, steps } } };
        const alone = { title: 'B', panels: [known], sections: [] };
        expect(checkBoardSpec(alone), c.name).toEqual([]);
      });
    }
    // Most are drawn without the one setting; only a kind, a language or a query is worth the panel.
    expect(cut).toBeGreaterThan(130);
    expect(gone).toBeGreaterThan(5);
    expect(gone).toBeLessThan(45);
  });

  it('keeps the rest of the panel', () => {
    const vis = {
      kind: 'stat',
      unit: { id: 'bytes' },
      options: { graphMode: LATER, textMode: 'name' },
      thresholds: {
        direction: 'above',
        steps: [
          { value: 1, state: LATER, label: 'new' },
          { value: 2, state: 'failing', label: '' },
        ],
      },
      fields: { overrides: [{ match: { by: LATER }, set: { decimals: 1 } }] },
    };
    const p = drawnBoard(one({ later: 1, vis })).panels[0];
    expect(p).toEqual({
      id: 'p-1',
      title: 'A',
      grid: { x: 0, y: 0, w: 6, h: 8 },
      query: { lang: 'promql', text: 'up' },
      vis: {
        kind: 'stat',
        unit: { id: 'bytes' },
        options: { textMode: 'name' },
        thresholds: {
          direction: 'above',
          steps: [
            { value: 1, state: 'unknown', label: 'new' },
            { value: 2, state: 'failing', label: '' },
          ],
        },
        fields: { overrides: [] },
      },
    });
  });

  it('a panel is not drawn from some of its queries', () => {
    const q = (ref: string, lang = 'promql') => ({ ref, lang, text: 'up' });
    const three = { query: undefined, queries: [q('A'), q('B'), q('F')], vis: { kind: 'line' } };
    const spec = JSON.parse(JSON.stringify(one(three))) as BoardSpec;
    expect(isNewerPanel(drawnBoard(spec).panels[0] as PanelSpec)).toBe(true);
  });

  it('a refresh that it doesn’t know is none', () => {
    const vis = { kind: 'line' };
    expect(drawnRefresh(one({ vis }, { refresh: '30s' }))).toBe('30s');
    expect(drawnRefresh(one({ vis }, { refresh: '7s' }))).toBeUndefined();
    expect(drawnRefresh(one({ vis }))).toBeUndefined();
  });
});
