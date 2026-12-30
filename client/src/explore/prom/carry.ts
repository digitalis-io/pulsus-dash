/**
 * What a press was about, found again in the text that the presses before it left. An edit names steps and sides by their
 * number in the text that somebody saw; when its turn comes, the thing itself is looked for: where it stands now, after
 * everything that was written meanwhile, or else as the only one of its kind before and after.
 */
import type { PromEdit, Splice } from '../../editor/lang/promql/edit';
import type { PromReading, Selector, Span, Step } from '../../editor/lang/promql/read';
import { reading } from './asked';

/** What a press wrote. */
export interface Change {
  readonly before: string;
  readonly after: string;
  /** In the text before. */
  readonly splices: readonly Splice[];
}

/** The number that a step or a side has now; null: it is gone. */
export interface Carry {
  readonly step: (n: number) => number | null;
  readonly side: (n: number) => number | null;
}

/** Edits for the text as it reads when their turn comes; null: what they are about is gone. */
export type Make = (r: PromReading, to: Carry) => readonly PromEdit[] | null;

/** Where a piece of the text stands after a change; null when it was written over. */
function moved({ from, to }: Span, splices: readonly Splice[]): number | null {
  let by = 0;
  for (const s of splices) {
    if (s.to <= from) by += s.insert.length - (s.to - s.from);
    else if (s.from < to) return null;
  }
  return from + by;
}

const letter = (x: Span): Span => ({ from: x.from, to: x.from + 1 });

/** The word or sign that a step is. */
function placeOf(s: Step): Span {
  const { node: n } = s;
  if (n.kind === 'selector') return letter((s.what === 'offset' ? n.offset : n.at) ?? n.core);
  return n.kind === 'hand' ? letter(n) : n.nameAt;
}

function stepAfter(n: number, c: Change): number | null {
  const [before, after] = [reading(c.before).steps, reading(c.after).steps];
  const step = before[n];
  if (step === undefined) return null;
  const isLike = (s: Step) => s.fn === step.fn && s.what === step.what;
  const at = moved(placeOf(step), c.splices);
  const same = after.find((s) => isLike(s) && placeOf(s).from === at);
  if (same !== undefined) return same.index;
  const alike = after.filter(isLike);
  return alike.length === 1 && before.filter(isLike).length === 1
    ? (alike[0]?.index ?? null)
    : null;
}

function sideAfter(n: number, c: Change): number | null {
  const [before, after] = [reading(c.before).selectors, reading(c.after).selectors];
  // A press puts no side in the place of another; it changes one, adds one or takes one out.
  if (before.length === after.length) return n < after.length ? n : null;
  const placeOfSide = (s: Selector) => letter(s.nameAt ?? s.core);
  const side = before[n];
  const at = side === undefined ? null : moved(placeOfSide(side), c.splices);
  return after.find((s) => placeOfSide(s).from === at)?.index ?? null;
}

/** From the text that was seen to the one now, by what was written in between. */
export function carryOf(trail: readonly Change[], seen: string, now: string): Carry {
  const from = seen === now ? trail.length : trail.findLastIndex((c) => c.before === seen);
  const way = from < 0 ? null : trail.slice(from);
  const by = (one: (n: number, c: Change) => number | null) => (n: number) =>
    way === null
      ? null
      : way.reduce<number | null>((at, c) => (at === null ? null : one(at, c)), n);
  return { step: by(stepAfter), side: by(sideAfter) };
}

/** The same edits for the text now. Of several steps those that are left are meant. */
export const carried =
  (edits: readonly PromEdit[]): Make =>
  (_r, to) => {
    const out: PromEdit[] = [];
    const drops: number[] = [];
    for (const e of edits) {
      if (e.do === 'drop') {
        const step = to.step(e.step);
        if (step !== null) drops.push(step);
      } else if (e.do === 'move' || e.do === 'set') {
        const step = to.step(e.step);
        if (step === null) return null;
        out.push({ ...e, step });
      } else if ('at' in e) {
        const at = to.side(e.at);
        if (at === null) return null;
        out.push({ ...e, at });
      } else out.push(e);
    }
    // The last first: the numbers of the others stay.
    for (const step of drops.toSorted((a, b) => b - a)) out.push({ do: 'drop', step });
    return out.length === 0 ? null : out;
  };
