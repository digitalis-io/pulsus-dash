/**
 * The colours of a pie's parts (T22-004, owner decision 2026-12-27): no two share one while the
 * palette's eight last. A part keeps its own colour (`seriesColourIndex`, from its key) where it is
 * free, and the others take the next free one after theirs. Parts are asked in the order of their
 * keys, so neither a value nor the order on screen changes a colour. A level keeps its level's colour, so
 * two parts of one level share it; so does a part whose colour a person chose (T28-004), before a level's; a part in a state colour takes none. Past eight parts (a pie
 * draws six at most, T22-009) a part has its own colour again.
 */
import type { CategoryRow } from '../data/frames';
import { levelColourIndex, seriesColourIndex } from '../engine/canvas2d/seriesColour';

const PALETTE = 8;
type Part = Pick<CategoryRow, 'key' | 'labels' | 'state' | 'colourIndex'>;

/** `rows` in their order, each with its `colourIndex`. */
export function withPartColours<R extends Part>(rows: readonly R[]): (R & Part)[] {
  const taken = new Set<number>();
  const given = new Map<string, number>();
  const give = (r: R, i: number): void => {
    taken.add(i);
    given.set(r.key, i);
  };
  const plain = rows
    .filter((r) => r.state === null)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const free: R[] = [];
  for (const r of plain) {
    const level = r.colourIndex ?? levelColourIndex(r.labels);
    if (level === null) free.push(r);
    else give(r, level);
  }
  const moved: R[] = [];
  for (const r of free) {
    const own = seriesColourIndex(r);
    if (taken.has(own)) moved.push(r);
    else give(r, own);
  }
  for (const r of moved) {
    const own = seriesColourIndex(r);
    let i = own;
    for (let k = 1; k < PALETTE && taken.has(i); k++) i = (own + k) % PALETTE;
    give(r, taken.has(i) ? own : i);
  }
  return rows.map((r) => {
    const colourIndex = given.get(r.key);
    return colourIndex === undefined ? r : { ...r, colourIndex };
  });
}
