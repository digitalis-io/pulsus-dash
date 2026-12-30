/**
 * How the series of one chart are told apart by colour (T02-005, ADR-0095). Pure, and apart from the renderers, which only
 * read the outcome: from the spec of a time chart (`seriesColourOf`), else from the mark.
 */
import { levelColourIndex, seriesColourIndex } from '../engine/canvas2d/seriesColour';

const PALETTE: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7];

/** What a colour is settled for: a series, tile, bar or slice of one chart. */
export interface Coloured {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
  /** One that a person or the panel's fields chose: it never moves. */
  readonly colourIndex?: number;
  /** Outside the time shown: it changes no colour of what is. */
  readonly beyond?: boolean;
  /** Its colour is its value's: it takes none of the others'. */
  readonly byValue?: true;
}

/** A colour that never moves: a chosen one, else a level's. */
const fixedIndex = (x: Coloured): number | null => x.colourIndex ?? levelColourIndex(x.labels);

/**
 * The colour of each of `xs`, the series of one chart, by key (T02-005, ADR-0095): no two look alike by accident while
 * the palette lasts. The `fixed` ones stay, alike or not. Every other keeps its `usual` colour where that is free, and
 * else takes the next free one after it. They are asked in the order of their keys, so that the same series have the same
 * colours whatever their values and their order. Past the palette the rest have their usual colour.
 * Two of one key are one series.
 */
export function settleColours(
  xs: readonly Coloured[],
  palette: readonly number[] = PALETTE,
  usual: (x: Coloured) => number = seriesColourIndex,
  fixed: (x: Coloured) => number | null = fixedIndex,
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  const taken = new Set<number>();
  const seen = new Set<string>();
  const give = (x: Coloured, i: number): void => {
    taken.add(i);
    out.set(x.key, i);
  };
  // What is shown first: what lies beyond it goes round that.
  for (const beyond of [false, true]) {
    const free: Coloured[] = [];
    for (const x of xs) {
      if ((x.beyond === true || x.byValue === true) !== beyond || seen.has(x.key)) continue;
      seen.add(x.key);
      const i = fixed(x);
      if (i === null) free.push(x);
      else give(x, i);
    }
    free.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const rest = free.splice(palette.filter((i) => !taken.has(i)).length);
    const moved = free.filter((x) => {
      const i = usual(x);
      if (taken.has(i)) return true;
      give(x, i);
      return false;
    });
    for (const x of moved) {
      const at = palette.indexOf(usual(x));
      const next = palette.map((_, k) => palette[(at + k) % palette.length] ?? 0);
      give(x, next.find((i) => !taken.has(i)) ?? usual(x));
    }
    for (const x of rest) out.set(x.key, usual(x));
  }
  return out;
}
