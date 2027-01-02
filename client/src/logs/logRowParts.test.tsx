// unit:line-parts (T09-029): a row of the log page: the text is the line with its codes, and what was found out of sight stands at its end.
import { render, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LinePartsContext, LineRoomContext, litOf } from './lineParts';
import type { LogRow } from './logBuffer';
import { LogRowContent } from './logRow';

const LINE = `\u001b[32m${'x'.repeat(60)}\u001b[0m the request had a timeout`;
const row: LogRow = {
  ord: 0,
  tsNs: 0n,
  level: 0,
  line: LINE,
  wrapUnits: LINE.length,
  breaks: 0,
  stream: { key: 'a', labels: {} },
  metadata: null,
  parsed: null,
};
const draw = (isOn: boolean, room: number | null) => {
  const lit = litOf([{ isPattern: false, anyCase: false, texts: ['timeout'] }]);
  const { container } = render(
    <LinePartsContext.Provider value={{ lit: isOn ? lit : null }}>
      <LineRoomContext.Provider value={room}>
        <LogRowContent row={row} tz="UTC" match={false} mute={false} level="tag" rowLabels={[]} />
      </LineRoomContext.Provider>
    </LinePartsContext.Provider>,
  );
  const of = (s: string) => container.querySelector(s);
  return { line: of('[data-log-line]'), found: of('[data-log-found]'), lit: of('[data-lit]') };
};

describe('unit:line-parts in a row', () => {
  it('the line keeps its text, and the first hit beyond the edge is told, hidden from screen readers', () => {
    const { line, found, lit } = draw(true, 50);
    expect(line?.textContent).toBe(LINE);
    expect(lit?.textContent).toBe('timeout');
    expect(found?.textContent).toBe('…request had a timeout…');
    expect(found?.getAttribute('aria-hidden')).toBe('true');
  });

  it('with room for it, with wrapped lines and in a panel nothing is told', () => {
    expect(draw(true, 200).found).toBeNull();
    expect(draw(true, null).found).toBeNull();
    const panel = draw(false, 50);
    expect([panel.found, panel.lit]).toEqual([null, null]);
    expect(panel.line?.textContent).toBe(LINE);
  });

  it('rows for which there was no time are lit in the end, all of them', async () => {
    const lit = litOf([{ isPattern: true, anyCase: false, texts: ['(a+ )+k|k\\d'] }]);
    const rows = Array.from({ length: 80 }, (_, i) => ({
      ...row,
      ord: i,
      line: `${'aaaaaaa '.repeat(1_500)}k${String(i)}`,
    }));
    const { container } = render(
      <LinePartsContext.Provider value={{ lit }}>
        {rows.map((r) => (
          <LogRowContent
            key={r.ord}
            row={r}
            tz="UTC"
            match={false}
            mute={false}
            level="tag"
            rowLabels={[]}
          />
        ))}
      </LinePartsContext.Provider>,
    );
    const isLit = () =>
      [...container.querySelectorAll('[data-log-line]')].filter((x) =>
        x.querySelector('[data-lit]'),
      ).length;
    expect(isLit()).toBeLessThan(80);
    await waitFor(() => {
      expect(isLit()).toBe(80);
    });
  });
});
