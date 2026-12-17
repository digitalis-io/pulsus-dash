/** unit:board-languages (#752): the languages a board's panels need, so a Text-only board has none. */
import { describe, expect, it } from 'vitest';
import type { BoardSpec, PanelSpec } from '../api/types';
import { panel } from '../test/boardTestKit';
import { boardLanguages } from './boardLanguages';

const text = (id: string): PanelSpec => ({
  id,
  title: 'Notes',
  grid: { x: 0, y: 0, w: 6, h: 4 },
  vis: { kind: 'text', options: { mode: 'markdown', content: 'x' } },
});

const spec = (panels: PanelSpec[], sections: PanelSpec[][] = []): BoardSpec => ({
  title: 'Board',
  panels,
  sections: sections.map((ps, i) => ({
    id: `s-${String(i)}`,
    title: 'S',
    collapsed: false,
    panels: ps,
  })),
});

describe('unit:board-languages', () => {
  it('a board of widgets only, or of nothing, needs no language', () => {
    expect(boardLanguages(spec([]))).toEqual([]);
    expect(boardLanguages(spec([text('p-1'), text('p-2')]))).toEqual([]);
  });

  it('each data panel language once, sections included, expressions skipped', () => {
    const logs: PanelSpec = {
      ...panel('p-3', 'Logs', '{app="x"}', 'logs'),
      query: { lang: 'logql', text: '{app="x"}' },
    };
    const multi: PanelSpec = {
      ...panel('p-4', 'Ratio', ''),
      query: undefined,
      queries: [
        { ref: 'A', lang: 'promql', text: 'up' },
        { ref: 'B', lang: 'expression', text: '$A * 2' },
      ],
    } as unknown as PanelSpec;
    expect(
      boardLanguages(spec([text('p-1'), panel('p-2', 'Rate', 'up')], [[logs, multi]])),
    ).toEqual(['promql', 'logql']);
  });
});
