// unit:line-parts (T09-029): a row of the log page: the text is the line without a terminal's codes, and nothing of it is there twice.
import { render, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { withoutCodes } from './codes';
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
  return {
    line: of('[data-log-line]'),
    lit: of('[data-lit]'),
    text: container.textContent,
  };
};

describe('unit:log-own-time in a row', () => {
  const tsNs = 1_767_229_100_000_000_000n; // 2026-01-01 00:58:20 UTC
  const rowOf = (line: string, how: { text?: string; rangeMs?: number; isShort?: boolean } = {}) =>
    render(
      <LogRowContent
        row={{ ...row, tsNs, line }}
        tz="UTC"
        match={false}
        mute={false}
        level="none"
        rowLabels={[]}
        {...how}
      />,
    ).container;
  const OWN = '2026-01-01T00:58:19.971Z request served';

  it('a line with its own time is the text as written, without the stored time', () => {
    const c = rowOf(OWN);
    expect(c.querySelector('[data-log-time]')).toBeNull();
    expect(c.textContent).toBe(`Unknown level${OWN}`);
  });

  it('a line without one keeps the stored time', () => {
    const c = rowOf('request served');
    expect(c.querySelector('[data-log-time]')).toHaveTextContent('2026-01-01 00:58:20.000');
    expect(rowOf('request served', { rangeMs: 1, isShort: true }).textContent).toBe(
      'Unknown level00:58:20request served',
    );
    expect(rowOf(OWN, { rangeMs: 1, isShort: true }).textContent).toBe(`Unknown level${OWN}`);
  });

  it('a time without a day is enough in a list of one day, not in one of more', () => {
    const line = '00:58:20 INFO request served';
    expect(rowOf(line, { rangeMs: 3_600_000 }).querySelector('[data-log-time]')).toBeNull();
    expect(
      rowOf(line, { rangeMs: 2 * 86_400_000 }).querySelector('[data-log-time]'),
    ).not.toBeNull();
    // Nothing is known of the range.
    expect(rowOf(line).querySelector('[data-log-time]')).not.toBeNull();
  });

  it('a printed JSON line goes by the line, not by its first printed row', () => {
    const line = '{"time":"2026-01-01T00:58:19.971Z","msg":"ready"}';
    const c = rowOf(line, { text: JSON.stringify(JSON.parse(line), null, 2) });
    expect(c.querySelector('[data-log-time]')).toBeNull();
  });
});

describe('unit:line-parts in a row', () => {
  it('the line keeps its text with what is looked for lit, and nothing is said of it twice', () => {
    for (const room of [50, 200, null]) {
      const { line, lit, text } = draw(true, room);
      expect(line?.textContent).toBe(withoutCodes(LINE));
      expect(lit?.textContent).toBe('timeout');
      expect(text.split('timeout')).toHaveLength(2);
    }
  });

  it('in a panel nothing is lit', () => {
    const panel = draw(false, 50);
    expect(panel.lit).toBeNull();
    expect(panel.line?.textContent).toBe(withoutCodes(LINE));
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
