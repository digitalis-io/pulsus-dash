/** What the map says in one sentence (plan §B, T23-047): who stands out, and who waits for it. Kinds and boxes; `words.ts` has the words. */
import { LEAST } from '../needs';
import { failures, isBad, isSurelyBad, type MapBox, type MapData, type MapLine } from './boxes';

export type Said =
  | {
      readonly t: 'look';
      readonly box: MapBox;
      /** Those in need of a look that wait for it, each for the one before. */
      readonly waits: readonly MapBox[];
      /** Where nobody is known to have taken the calls: whom they may have been to. */
      readonly maybe: readonly MapBox[];
      /** All others that need one. */
      readonly more: number;
      /** It is only slow, while many calls to another fail, as those who made them say: the worst of them. */
      readonly lost: MapBox | null;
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
      /** Nor do the calls from any one place, but all that go to a box together, as those who made them say. */
      readonly t: 'seen';
      readonly box: MapBox;
      readonly more: number;
    }
  | {
      readonly t: 'nothing';
      /** Boxes that fail often in few calls, by their own account or their callers'; else such kinds of call. */
      readonly few: number;
      readonly lines: number;
      /** Boxes that calls which failed may have been to. */
      readonly maybe: number;
    };

const WAITS = 3;
const KINDS = ['failed', 'slow', 'untold'] as const;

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
    const [seen, ...others] = boxes
      .filter((b) => (b.seen?.count ?? 0) >= LEAST)
      .sort((a, b) => failures(b) - failures(a));
    if (seen !== undefined) return { t: 'seen', box: seen, more: others.length };
    return {
      t: 'nothing',
      few: boxes.filter((b) => b.few || b.seen !== null).length,
      lines: lines.filter(isBad).length,
      maybe: boxes.filter((b) => (b.untold?.failed ?? 0) > 0).length,
    };
  }
  const between = lines.filter((l) => l.from !== l.to && look.has(l.from) && look.has(l.to));
  // What surely fails comes before what is slow, and that before what may fail.
  const worst = KINDS.find((k) => [...look.values()].some((b) => b.look === k));
  const alike = [...look.values()].filter((b) => b.look === worst);
  const isIn = new Set(alike.map((b) => b.key));
  const calls = new Set(between.filter((l) => isIn.has(l.to)).map((l) => l.from));
  const ends = alike.filter((b) => !calls.has(b.key));
  // All of them in a ring: each calls another that stands out.
  const [box] = (ends.length > 0 ? ends : alike).sort(
    (a, b) =>
      failures(b) - failures(a) || (b.rate ?? 0) - (a.rate ?? 0) || (a.key < b.key ? -1 : 1),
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
  const [lost] =
    worst === 'failed'
      ? []
      : boxes
          .filter((b) => !told.has(b) && b.look === null && (b.seen?.count ?? 0) >= LEAST)
          .sort((a, b) => failures(b) - failures(a));
  return {
    t: 'look',
    box,
    waits,
    maybe,
    lost: lost ?? null,
    more: [...look.values()].filter((b) => !told.has(b)).length,
  };
}
