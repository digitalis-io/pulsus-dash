/** `unit:version-fold` (SRF-023): which saves are one row, and what was written in Personal. */
import { describe, expect, it } from 'vitest';
import type { BoardHistoryEvent, BoardVersionInfo } from '../../../api/boardHistory';
import { rowsOf, writtenInPersonal, type Row } from './fold';

const T0 = Date.UTC(2026, 10, 19, 12);
const ADA = { kind: 'user', id: 'a', name: 'Ada' } as const;
const BEN = { kind: 'user', id: 'b', name: 'Ben' } as const;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Saved `s` seconds after T0. */
const v = (version: number, s: number, more: Partial<BoardVersionInfo> = {}): BoardVersionInfo => ({
  version,
  createdAt: new Date(T0 + s * 1000).toISOString(),
  author: ADA,
  schemaVersion: 1,
  private: false,
  others: more.private !== true,
  source: 'ui',
  ...more,
});
const moved = (version: number, more: Partial<BoardHistoryEvent> = {}): BoardHistoryEvent => ({
  kind: 'move',
  version,
  at: new Date(T0).toISOString(),
  author: ADA,
  ...more,
});
const name = (r: Row): string =>
  r.kind === 'event'
    ? r.event.kind
    : r.kind === 'version'
      ? String(r.version.version)
      : r.saves.map((x) => x.version).join('+');
const rows = (versions: BoardVersionInfo[], events: BoardHistoryEvent[] = [], live = 99) =>
  rowsOf(versions, events, live, dayOf).map(name);

describe('unit:version-fold', () => {
  it('folds saves that are each at most 5 minutes after the one before', () => {
    expect(rows([v(4, 600), v(3, 300), v(2, 0)])).toEqual(['4+3+2']);
    expect(rows([v(4, 601), v(3, 300), v(2, 0)])).toEqual(['4', '3+2']);
  });

  it('and at most one hour in all', () => {
    const each = Array.from({ length: 14 }, (_, i) => v(20 - i, (13 - i) * 300));
    expect(rows(each)).toEqual(['20+19+18+17+16+15+14+13+12+11+10+9+8', '7']);
  });

  it.each<[string, Partial<BoardVersionInfo>]>([
    ['a note', { message: 'why' }],
    ['an import', { source: 'import', importName: 'a.json' }],
    ['a restore', { source: 'restore', restoredFrom: 1 }],
    ['one that is bare', { source: undefined as never }],
    ['another person’s', { author: BEN }],
    ['one that another way made', { source: 'api' }],
  ])('never folds %s', (_, more) => {
    expect(rows([v(4, 20), v(3, 10, more), v(2, 0)])).toEqual(['4', '3', '2']);
  });

  it('never folds the live version and the first one', () => {
    expect(rows([v(4, 30), v(3, 20), v(2, 10), v(1, 0)], [], 4)).toEqual(['4', '3+2', '1']);
  });

  it('never folds over a move, a day or a version that is not there', () => {
    expect(rows([v(4, 20), v(3, 10), v(2, 0)], [moved(3)])).toEqual(['4', 'move', '3+2']);
    const midnight = 12 * 3600;
    expect(rows([v(4, midnight + 5), v(3, midnight - 5), v(2, midnight - 9)])).toEqual([
      '4',
      '3+2',
    ]);
    expect(rows([v(5, 20), v(3, 10), v(2, 0)])).toEqual(['5', '3+2']);
  });

  it('what happened stands above the version the board had, also when that one doesn’t show', () => {
    const events = [moved(4), moved(2, { kind: 'undelete' }), moved(2, { kind: 'delete' })];
    expect(rows([v(5, 9000), v(3, 6000), v(1, 0)], events)).toEqual([
      '5',
      'move',
      '3',
      'undelete',
      'delete',
      '1',
    ]);
  });

  it('every version is in exactly one row, whatever pages it came in', () => {
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 200; run++) {
      let s = 0;
      const all = Array.from({ length: 30 }, (_, i) => {
        s += next(700);
        return v(i + 1, s, {
          author: next(4) === 0 ? BEN : ADA,
          ...(next(6) === 0 ? { message: 'x' } : {}),
        });
      }).reverse();
      const cut = 1 + next(29);
      const folded = (versions: BoardVersionInfo[]) => rowsOf(versions, [], 30, dayOf);
      const numbers = (r: readonly Row[]) =>
        r.flatMap((x) =>
          x.kind === 'saves'
            ? x.saves.map((y) => y.version)
            : x.kind === 'version'
              ? [x.version.version]
              : [],
        );
      expect(numbers(folded(all))).toEqual(all.map((x) => x.version));
      // The next page adds to the last row at most.
      const first = folded(all.slice(0, cut)).map(name).slice(0, -1);
      expect(folded(all).map(name).slice(0, first.length)).toEqual(first);
    }
  });
});

describe('unit:version-fold: written in Personal', () => {
  const mine = { private: true };
  it('names one’s own, but for what was live when the board was shared', () => {
    // Of a move from before the events were kept there is none: the server says who sees the version.
    const all = [v(4, 30), v(3, 20, { ...mine, others: true }), v(2, 10, mine), v(1, 0, mine)];
    expect(writtenInPersonal(all, 4, false)).toEqual({ mine: [[1, 2]], hidden: [] });
    expect(writtenInPersonal(all.slice(1), 3, false).mine).toEqual([[1, 2]]);
  });

  it('names the numbers that are not there, of what the list has come to', () => {
    const bare = v(3, 0, { private: true, others: true, source: undefined as never });
    const all = [v(8, 30), v(6, 20), v(5, 10), bare];
    expect(writtenInPersonal(all, 8, false)).toEqual({
      mine: [],
      hidden: [
        [1, 2],
        [4, 4],
        [7, 7],
      ],
    });
    expect(writtenInPersonal(all, 8, true).hidden).toEqual([
      [4, 4],
      [7, 7],
    ]);
  });
});
