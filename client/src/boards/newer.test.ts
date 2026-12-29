/** unit:board-newer-values (#888, T11-016): a value that this version doesn't know is a newer board's. */
import { describe, expect, it } from 'vitest';
import type { BoardSpec, DataVisKind, PanelSpec } from '../api/types';
import { boardFixtures, LATER, newerCases } from '../test/newerBoards';
import { FIELD_KIND_PROPS } from './fields';
import { listed, unlistedIn } from './listed';
import { drawnBoard, drawnRefresh, isCutPanel, isNewerBoard, isNewerPanel } from './newer';
import { OPTION_VALUES } from './options';
import { stateOf } from '../vis/thresholds';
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

  it('a colour mode of a later version, with a token, a member of its own or neither (T28-004)', () => {
    const colour = (c: object): BoardSpec =>
      one({
        vis: {
          kind: 'line',
          fields: { overrides: [{ match: { by: 'name', name: 'a' }, set: { colour: c } }] },
        },
      });
    for (const c of [
      { mode: 'thresholds' },
      { mode: LATER, token: 'series-1' },
      { mode: LATER, scheme: 'blues' },
      { mode: 'fixed', token: 'series-9' },
    ]) {
      const spec = colour(c);
      expect(isNewerBoard(spec), JSON.stringify(c)).toBe(true);
      // Drawn without it.
      expect(checkBoardSpec(drawnBoard(spec))).toEqual([]);
    }
    // One without what it needs is wrong, not newer.
    expect(isNewerBoard(colour({ mode: 'fixed' }))).toBe(false);
    expect(checkBoardSpec(colour({ mode: 'fixed' }))).toEqual([
      {
        pointer: '/panels/0/vis/fields/overrides/0/set/colour/token',
        messageKey: 'board.json.required',
      },
    ]);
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
        // Unknown is the state of a step that has a later version's.
        const known = structuredClone(p);
        const sets = (known.vis.fields?.overrides ?? []).map((o) => o.set.thresholds);
        for (const t of [known.vis.thresholds, ...sets])
          for (const s of t?.steps ?? []) if ((s.state as string) === 'unknown') s.state = 'watch';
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
        // It lost settings that may change what its values mean: none is judged.
        options: { textMode: 'name', colourMode: 'none' },
        fields: { overrides: [] },
      },
    });
  });

  describe('a cut panel judges nothing', () => {
    const steps = [{ value: 80, state: 'failing', label: '' }];
    const thresholds = { direction: 'above', steps };
    const colour = { mode: 'fixed', token: 'series-3' };
    const other = { match: { by: 'name', name: 'b' }, set: { decimals: 1 } };
    const only = { match: { by: 'name', name: 'a' }, set: { colour } };
    const base = (kind: string) => {
      const takes = FIELD_KIND_PROPS[kind as DataVisKind];
      return {
        kind,
        options: {},
        thresholds,
        fields: {
          defaults: {
            decimals: 1,
            ...(takes?.defaults.includes('colour') === true ? { colour } : {}),
          },
          overrides: [...(takes?.set.includes('colour') === true ? [only] : []), other],
        },
      };
    };
    type Vis = ReturnType<typeof base>;
    const later = { later: 1 };
    const PLACES: [string, (vis: Vis) => object][] = [
      ['the panel', (vis) => ({ ...later, vis })],
      ['the query', (vis) => ({ query: { lang: 'promql', text: 'up', ...later }, vis })],
      ['vis', (vis) => ({ vis: { ...vis, ...later } })],
      ['the options', (vis) => ({ vis: { ...vis, options: later } })],
      [
        'the defaults',
        (vis) => ({
          vis: {
            ...vis,
            fields: { ...vis.fields, defaults: { ...vis.fields.defaults, ...later } },
          },
        }),
      ],
      [
        'an override',
        (vis) => ({
          vis: {
            ...vis,
            fields: {
              ...vis.fields,
              overrides: [
                ...vis.fields.overrides,
                { match: { by: 'name', name: 'c' }, set: { decimals: 2, ...later } },
              ],
            },
          },
        }),
      ],
      ['the thresholds', (vis) => ({ vis: { ...vis, thresholds: { ...thresholds, ...later } } })],
      [
        'a step',
        (vis) => ({
          vis: { ...vis, thresholds: { ...thresholds, steps: [{ ...steps[0], ...later }] } },
        }),
      ],
    ];
    const KINDS = ['stat', 'gauge', 'bargauge', 'pie', 'table'];
    const cases = KINDS.flatMap((k) => PLACES.map(([name, of]) => [k, name, of] as const));

    it.each(cases)('%s, an unknown key in %s', (kind, _name, of) => {
      const vis = base(kind);
      // Without the key it is a board of this version, with the thresholds where the kind has them.
      const whole = one({ vis });
      const takesSteps = checkBoardSpec(whole).length === 0;
      if (!takesSteps) Reflect.deleteProperty(vis, 'thresholds');
      expect(checkBoardSpec(one({ vis }))).toEqual([]);
      const p = drawnBoard(one(of(vis))).panels[0] as PanelSpec;
      expect(isCutPanel(p)).toBe(true);
      expect(checkBoardSpec({ title: 'B', panels: [p], sections: [] })).toEqual([]);
      expect(p.vis).not.toHaveProperty('thresholds');
      expect(JSON.stringify(p.vis)).not.toContain('series-3');
      expect(p.vis.options?.colourMode).toBe(kind === 'stat' ? 'none' : undefined);
      // What is no judgement stays; an override of a colour alone goes with it.
      expect(p.vis.fields?.defaults).toEqual({ decimals: 1 });
      expect(p.vis.fields?.overrides?.[0]).toEqual(other);
    });

    it('a line keeps its lines, and its colours', () => {
      const vis = {
        kind: 'line',
        thresholds,
        fields: { overrides: [only] },
      };
      expect(drawnBoard(one({ vis: { ...vis, later: 1 } })).panels[0]?.vis).toEqual(vis);
    });

    it('a state timeline has no mapping left, unless the key is a mapping’s own', () => {
      const mapping = {
        match: { kind: 'value', value: 0 },
        text: 'Up',
        colour: { role: 'state', state: 'ok' },
      };
      const of = (vis: object, m: object = mapping) =>
        drawnBoard(
          one({ vis: { kind: 'stateTimeline', options: { mappings: [m, mapping] }, ...vis } }),
        ).panels[0]?.vis.options?.mappings;
      expect(of({ later: 1 })).toBeUndefined();
      expect(of({}, { ...mapping, icon: 'x' })).toEqual([mapping, mapping]);
      const unknown = { ...mapping, colour: { role: 'state', state: 'unknown' } };
      expect(of({}, { ...mapping, colour: { ...mapping.colour, later: 1 } })).toEqual([
        unknown,
        mapping,
      ]);
      expect(of({}, { ...mapping, match: { ...mapping.match, later: 1 } })).toEqual([]);
    });
  });

  // Review r2, 6: what is taken out must not make a bad value a good one.
  describe('no value reads healthier than on the stored board', () => {
    const drawnVis = (vis: object) => drawnBoard(one({ vis })).panels[0]?.vis;
    const at = (value: number, colour: object, text = 'x') => ({
      match: { kind: 'value', value },
      text,
      colour,
    });
    const FINE = {
      match: { kind: 'range', from: 0, to: 10 },
      text: 'Fine',
      colour: { role: 'state', state: 'ok' },
    };
    const mapped = (...mappings: object[]) =>
      drawnVis({ kind: 'stateTimeline', options: { mappings } })?.options?.mappings;

    it('a mapping of an unknown state, or an unknown role of its colour, stays and is Unknown', () => {
      const unknown = { role: 'state', state: 'unknown' };
      expect(mapped(at(1, { role: 'state', state: LATER }, 'New trouble'), FINE)).toEqual([
        at(1, unknown, 'New trouble'),
        FINE,
      ]);
      expect(mapped(at(1, { role: LATER, of: 1 }, 'New trouble'), FINE)).toEqual([
        at(1, unknown, 'New trouble'),
        FINE,
      ]);
    });

    it('after a mapping that nobody can match, no other one matches either', () => {
      const before = at(3, { role: 'state', state: 'failing' });
      const later = { ...FINE, match: { kind: LATER } };
      expect(mapped(before, later, FINE)).toEqual([before]);
      expect(mapped(later, FINE)).toEqual([]);
    });

    const STEPS = [
      { value: 1, state: 'watch', label: '' },
      { value: 2, state: 'failing', label: '' },
    ];
    const thresholds = { direction: 'above', steps: STEPS };
    const bytes = { match: { by: 'name', name: 'a' }, set: { unit: { id: 'bytes' } } };
    it.each([
      [
        'a step out of this version’s limits',
        {
          kind: 'stat',
          thresholds: {
            direction: 'above',
            steps: [...STEPS, { value: 1e16, state: 'failing', label: '' }],
          },
        },
      ],
      ['another number', { kind: 'gauge', thresholds, options: { reducer: LATER } }],
      ['another query', { kind: 'stat', thresholds, options: { queryType: LATER } }],
      ['the panel’s unit', { kind: 'gauge', thresholds, unit: { id: LATER } }],
      [
        'the unit of one tile',
        {
          kind: 'gauge',
          thresholds,
          fields: { overrides: [{ ...bytes, set: { unit: { id: LATER }, decimals: 1 } }] },
        },
      ],
      [
        'which tile has a unit of its own',
        { kind: 'gauge', thresholds, fields: { overrides: [{ ...bytes, match: { by: LATER } }] } },
      ],
    ])('%s is unknown: nothing is judged', (_name, vis) => {
      expect(isNewerBoard(one({ vis: { ...vis, later: 1 } }))).toBe(true);
      expect(drawnVis(vis)).not.toHaveProperty('thresholds');
    });

    it('without its thresholds a stat shows no colour of its own either: they went before it', () => {
      const vis = {
        kind: 'stat',
        thresholds,
        unit: { id: LATER },
        fields: { defaults: { colour: { mode: 'fixed', token: 'series-3' } } },
      };
      expect(drawnVis(vis)).toEqual({
        kind: 'stat',
        options: { colourMode: 'none' },
        fields: { defaults: {} },
      });
    });

    it('a look that is unknown leaves the states as they are, and a line its thresholds', () => {
      const look = { kind: 'stat', thresholds, options: { graphMode: LATER } };
      expect(drawnVis(look)?.thresholds).toEqual(thresholds);
      const line = {
        kind: 'line',
        thresholds,
        fields: { overrides: [{ ...bytes, set: { unit: { id: LATER } } }] },
      };
      expect(drawnVis(line)?.thresholds).toEqual(thresholds);
      expect(drawnVis({ ...line, unit: { id: LATER } })?.thresholds).toEqual(thresholds);
    });
  });

  // Plan #423 §3.4 (11): the value mappings of fields on a board of a later version.
  describe('value mappings of a later version', () => {
    const drawnVis = (vis: object) => drawnBoard(one({ vis })).panels[0]?.vis;
    const at = (value: number, rest: object) => ({ match: { kind: 'value', value }, ...rest });
    const ok = { role: 'state', state: 'ok' };
    const failing = { role: 'state', state: 'failing' };
    const unknown = { role: 'state', state: 'unknown' };
    const FINE = at(1, { text: 'UP', colour: ok });
    const DOWN = at(1, { text: 'DOWN', colour: failing });
    const thresholds = {
      direction: 'above',
      steps: [{ value: 80, state: 'failing', label: '' }],
    };
    const name = (n: string) => ({ by: 'name', name: n });
    const panel = (defaults: object[], set?: object, match: object = name('a')) => ({
      kind: 'stat',
      thresholds,
      fields: {
        defaults: { mappings: defaults },
        ...(set === undefined ? {} : { overrides: [{ match, set }] }),
      },
    });

    it('an override that nobody can match takes the mappings of all along', () => {
      const vis = panel([FINE], { mappings: [DOWN] }, { by: LATER });
      expect(drawnVis(vis)).toEqual({
        kind: 'stat',
        options: { colourMode: 'none' },
        fields: { defaults: {}, overrides: [] },
      });
    });

    it('a list ends at a match that nobody knows, and then nothing judges its values', () => {
      for (const match of [{ kind: LATER }, { kind: 'value', value: 0, later: 1 }]) {
        const drawn = drawnVis(panel([DOWN, { ...FINE, match }, FINE]));
        expect(drawn).not.toHaveProperty('thresholds');
        expect(drawn?.fields).toEqual({ defaults: {} });
        const own = drawnVis(panel([FINE], { decimals: 1, mappings: [{ ...FINE, match }] }));
        expect(own).not.toHaveProperty('thresholds');
        expect(own?.fields).toEqual({
          defaults: {},
          overrides: [{ match: name('a'), set: { decimals: 1 } }],
        });
      }
    });

    it('an unknown role or state is Unknown, and the rest stays', () => {
      for (const colour of [
        { role: LATER, of: 1 },
        { role: 'state', state: LATER },
        { ...ok, later: 1 },
      ]) {
        const vis = panel([at(0, { text: 'x', colour }), FINE], { mappings: [DOWN] });
        expect(drawnVis(vis)).toEqual(
          panel([at(0, { text: 'x', colour: unknown }), FINE], { mappings: [DOWN] }),
        );
      }
    });

    it('a key beside a mapping’s members goes alone', () => {
      expect(drawnVis(panel([{ ...FINE, icon: 'x' }]))).toEqual(panel([FINE]));
    });

    it('another number, or a key anywhere else, leaves no mapping', () => {
      const vis = panel([FINE]);
      Reflect.deleteProperty(vis, 'thresholds');
      for (const cut of [{ options: { reducer: LATER } }, { later: 1 }])
        expect(JSON.stringify(drawnVis({ ...vis, ...cut }))).not.toContain('UP');
      expect(JSON.stringify(drawnVis({ ...vis, options: { graphMode: LATER } }))).toContain('UP');
    });

    it('a line keeps its lines, their states too, and loses its mappings only by its fields', () => {
      const line = (more: object, set: object = { decimals: 1 }) => ({
        ...panel([FINE], set),
        kind: 'line',
        ...more,
      });
      expect(drawnVis(line({ later: 1 }))).toEqual(line({}));
      const steps = [{ value: 80, state: LATER, label: '' }];
      const drawn = drawnVis(line({ thresholds: { ...thresholds, steps } }, { later: 1 }));
      expect(drawn?.fields).toEqual({ defaults: {}, overrides: [] });
      expect(drawn?.thresholds?.steps[0]?.state).toBe('unknown');
    });
  });

  // Plan #422 §1: thresholds of a field's own, and their mode, on a board of a later version.
  describe('thresholds of a later version', () => {
    const drawnVis = (vis: object) => drawnBoard(one({ vis })).panels[0]?.vis;
    const steps = (value: number, more: object = {}) => ({
      direction: 'above',
      steps: [{ value, state: 'failing', label: '' }],
      ...more,
    });
    const own = (thresholds: object, more: object = {}, defaults: object = {}) => ({
      kind: 'stat',
      thresholds: steps(80),
      fields: {
        defaults,
        overrides: [{ match: { by: 'name', name: 'a' }, set: { decimals: 1, thresholds } }],
      },
      ...more,
    });
    const NOTHING = {
      kind: 'stat',
      options: { colourMode: 'none' },
      fields: {
        defaults: {},
        overrides: [{ match: { by: 'name', name: 'a' }, set: { decimals: 1 } }],
      },
    };

    it('an unknown state of its own steps is Unknown, and the rest stays', () => {
      const two = (state: string) =>
        steps(0, {
          steps: [
            { value: 80, state, label: '' },
            { value: 90, state: 'failing', label: '' },
          ],
        });
      const spec = one({ vis: own(two(LATER)) });
      expect(isNewerBoard(spec)).toBe(true);
      const vis = drawnBoard(spec).panels[0]?.vis;
      expect(vis).toEqual(own(two('unknown')));
      const t = vis?.fields?.overrides?.[0]?.set.thresholds ?? null;
      expect([stateOf(t, 85), stateOf(t, 95), stateOf(t, 10)]).toEqual([
        'unknown',
        'failing',
        'ok',
      ]);
    });

    it('an unknown mode, or a key beside its steps: neither they nor the panel’s', () => {
      const cuts = [
        steps(10, { mode: LATER }),
        steps(10, { scale: 'log' }),
        steps(10, { steps: [{ value: 1, state: 'failing', label: '', later: 1 }] }),
      ];
      for (const t of cuts) {
        expect(drawnVis(own(t)), JSON.stringify(t)).toEqual(NOTHING);
        // The panel's own, and then those of the field go as well.
        expect(drawnVis(own(steps(10), { thresholds: t })), JSON.stringify(t)).toEqual(NOTHING);
      }
      expect(isNewerBoard(one({ vis: own(steps(10, { mode: LATER })) }))).toBe(true);
    });

    it('percents of a limit that this version doesn’t take judge nothing', () => {
      const vis = (mode: object) => ({
        kind: 'stat',
        unit: { id: 'percent' },
        thresholds: steps(80, mode),
        options: { max: 1e16 },
      });
      const gone = { kind: 'stat', unit: { id: 'percent' }, options: { colourMode: 'none' } };
      expect(drawnVis(vis({ mode: 'percent' }))).toEqual(gone);
      expect(drawnVis(vis({}))).toEqual({ ...vis({}), options: {} });
    });

    it('another reducer, or a key anywhere, leaves no thresholds of a field’s own', () => {
      const alone = own(steps(10));
      Reflect.deleteProperty(alone, 'thresholds');
      expect(drawnVis({ ...alone, options: { reducer: LATER } })).toEqual(NOTHING);
      expect(drawnVis({ ...alone, later: 1 })).toEqual(NOTHING);
      const look = drawnVis({ ...alone, options: { graphMode: LATER } });
      expect(look).toEqual({ ...alone, options: {} });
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
