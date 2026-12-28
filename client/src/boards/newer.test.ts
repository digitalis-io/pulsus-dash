/** unit:board-newer-values (#888, T11-016): a value that this version doesn't know is a newer board's. */
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSpec, PanelSpec } from '../api/types';
import { isNewerBoard, isNewerPanel } from './newer';
import { checkBoardSpec } from './spec';

const DIR = join(process.cwd(), '..', 'api', 'fixtures', 'board-spec');
const read = (name: string): BoardSpec =>
  JSON.parse(readFileSync(join(DIR, name), 'utf8')) as BoardSpec;

/** A board with every member whose value is one of a list; `change` puts a new one in. */
const board = (change: (b: Record<string, any>) => void): BoardSpec => {
  const spec = {
    title: 'B',
    refresh: '30s',
    variables: [
      {
        name: 'q',
        label: 'Q',
        kind: 'query',
        query: { lang: 'promql', text: 'label_values(up, job)' },
        multi: true,
        includeAll: true,
        allMode: 'listed',
        sort: 'none',
        refresh: 'load',
      },
    ],
    panels: [
      {
        id: 'p-1',
        title: 'A',
        grid: { x: 0, y: 0, w: 6, h: 8 },
        query: { lang: 'promql', text: 'topk(5, up)', rankBy: 'max' },
        vis: {
          kind: 'line',
          unit: { id: 'bytes' },
          legend: { mode: 'list', placement: 'right', value: 'last' },
          thresholds: { direction: 'above', steps: [{ value: 1, state: 'watch', label: '' }] },
          axes: { right: { placement: 'hidden' } },
          fields: {
            overrides: [{ match: { by: 'name', name: 'a' }, set: { axisPlacement: 'left' } }],
          },
        },
      },
      {
        id: 'p-2',
        title: 'B',
        grid: { x: 6, y: 0, w: 6, h: 8 },
        query: { lang: 'promql', text: 'up' },
        vis: { kind: 'stat', options: { sort: 'label' } },
      },
    ],
    sections: [],
  };
  change(spec);
  return spec as unknown as BoardSpec;
};
const F = 'future';

describe('unit:board-newer-values', () => {
  const changes: Record<string, (b: Record<string, any>) => void> = {
    'a key': (b) => (b['panels'][0].later = 1),
    'the kind of a panel': (b) => (b['panels'][0].vis = { kind: F }),
    'the kind of a variable': (b) => (b['variables'][0].kind = F),
    'what All means': (b) => (b['variables'][0].allMode = F),
    'the sort of a variable': (b) => (b['variables'][0].sort = F),
    'the refresh of a variable': (b) => (b['variables'][0].refresh = F),
    'the legend': (b) => (b['panels'][0].vis.legend = { mode: F }),
    'the place of the legend': (b) => (b['panels'][0].vis.legend.placement = F),
    'the value of the legend': (b) => (b['panels'][0].vis.legend.value = F),
    'the place of an axis': (b) => (b['panels'][0].vis.axes.right.placement = F),
    'an override’s matcher': (b) => (b['panels'][0].vis.fields.overrides[0].match = { by: F }),
    'an override’s axis': (b) => (b['panels'][0].vis.fields.overrides[0].set.axisPlacement = F),
    'a unit': (b) => (b['panels'][0].vis.unit.id = F),
    'a state': (b) => (b['panels'][0].vis.thresholds.steps[0].state = F),
    'a direction': (b) => (b['panels'][0].vis.thresholds.direction = F),
    'a sort': (b) => (b['panels'][1].vis.options.sort = F),
    'a language': (b) => (b['panels'][0].query = { lang: F, text: 'x' }),
    'a rank': (b) => (b['panels'][0].query.rankBy = F),
    'the refresh': (b) => (b['refresh'] = '7s'),
  };

  it('a board of this version isn’t newer', () => {
    const now = board(() => undefined);
    expect(checkBoardSpec(now)).toEqual([]);
    expect(isNewerBoard(now)).toBe(false);
  });

  it.each(Object.entries(changes))('%s', (_name, change) => {
    expect(isNewerBoard(board(change))).toBe(true);
  });

  it('what a person got wrong is none', () => {
    expect(isNewerBoard(board((b) => (b['panels'][0].title = 'x'.repeat(201))))).toBe(false);
    expect(isNewerBoard(board((b) => (b['panels'][0].vis.unit = { id: 'custom' })))).toBe(false);
  });

  it('no fixture of any version is', () => {
    const files = readdirSync(DIR).filter((f) => /^v\d+-.*\.json$/.test(f));
    expect(files.length).toBeGreaterThan(38);
    for (const f of files) {
      const spec = read(f);
      expect(isNewerBoard(spec), f).toBe(false);
      for (const p of [...spec.panels, ...spec.sections.flatMap((s) => s.panels)])
        expect(isNewerPanel(p), f).toBe(false);
    }
  });

  it('a panel that can’t be drawn: its kind, or the language of a query', () => {
    const of = (more: object): PanelSpec =>
      ({ id: 'p', title: '', grid: {}, vis: { kind: 'line' }, ...more }) as unknown as PanelSpec;
    const q = (lang: string) => ({ ref: 'A', lang, text: 'x' });
    expect(isNewerPanel(of({ query: q('promql') }))).toBe(false);
    expect(isNewerPanel(of({ queries: [q('logql'), q('expression')] }))).toBe(false);
    expect(isNewerPanel(of({ vis: { kind: F } }))).toBe(true);
    expect(isNewerPanel(of({ query: q(F) }))).toBe(true);
    expect(isNewerPanel(of({ queries: [q('promql'), q(F)] }))).toBe(true);
  });
});
