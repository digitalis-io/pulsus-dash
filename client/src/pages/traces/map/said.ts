/** What the map says in one sentence (plan §B, T23-047): who stands out, and who waits for it. Kinds and boxes; `words.ts` has the words. */
import { failures, isSurelyBad, type MapBox, type MapData, type MapLine } from './boxes';

export type Said =
  | {
      readonly t: 'look';
      readonly box: MapBox;
      /** Those in need of a look that wait for it, each for the one before. */
      readonly waits: readonly MapBox[];
      /** Where nobody is known to have taken the calls: whom they may have been to. */
      readonly maybe: readonly MapBox[];
      /** Others that wait for nobody who stands out. */
      readonly more: number;
    }
  | {
      /** No box does, but calls fail, as those who made them say. */
      readonly t: 'calls';
      readonly line: MapLine;
      readonly from: MapBox;
      readonly to: MapBox;
      /** Other lines that do. */
      readonly more: number;
    }
  | {
      readonly t: 'nothing';
      /** There is a day before to compare with. */
      readonly compared: boolean;
      /** Boxes that fail much of few calls. */
      readonly few: number;
    };

const WAITS = 3;

export function saidOf({ boxes, lines }: MapData): Said {
  const look = new Map(boxes.filter((b) => b.look !== null).map((b) => [b.key, b]));
  if (look.size === 0) {
    const bad = lines
      .filter(isSurelyBad)
      .sort((a, b) => b.failed * (b.rate ?? 0) - a.failed * (a.rate ?? 0) || b.count - a.count);
    const [line] = bad;
    const [from, to] = [line?.from, line?.to].map((k) => boxes.find((b) => b.key === k));
    if (line !== undefined && from !== undefined && to !== undefined)
      return { t: 'calls', line, from, to, more: bad.length - 1 };
    return {
      t: 'nothing',
      compared: boxes.some((b) => b.usual !== null),
      few: boxes.filter((b) => b.few).length,
    };
  }
  const between = lines.filter((l) => l.from !== l.to && look.has(l.from) && look.has(l.to));
  const calls = new Set(between.map((l) => l.from));
  const ends = [...look.values()].filter((b) => !calls.has(b.key));
  // All of them in a ring: each calls another that stands out.
  const first = ends.length > 0 ? ends : [...look.values()];
  const isSure = (b: MapBox): number => (b.look === 'untold' ? 0 : 1);
  const [box] = first.sort(
    (a, b) =>
      isSure(b) - isSure(a) ||
      failures(b) - failures(a) ||
      (b.rate ?? 0) - (a.rate ?? 0) ||
      (a.key < b.key ? -1 : 1),
  );
  if (box === undefined) throw new Error('no box');
  const waits: MapBox[] = [];
  let at: MapBox | undefined = box;
  while (at !== undefined && waits.length < WAITS) {
    const { key }: MapBox = at;
    const [by]: MapLine[] = between
      .filter((l) => l.to === key && (l.waited ?? 0) > 0)
      .filter((l) => l.from !== box.key && !waits.some((w) => w.key === l.from))
      .sort((a, b) => b.count - a.count || (a.from < b.from ? -1 : 1));
    const next: MapBox | undefined = by === undefined ? undefined : look.get(by.from);
    if (next !== undefined) waits.push(next);
    at = next;
  }
  const maybe =
    box.recorded || box.value !== null
      ? []
      : boxes.filter((b) => (b.untold?.failed ?? 0) > 0).sort((a, b) => failures(b) - failures(a));
  const told = new Set([box, ...waits, ...maybe]);
  return { t: 'look', box, waits, maybe, more: first.filter((b) => !told.has(b)).length };
}
