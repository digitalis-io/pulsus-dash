/**
 * Finding a name by words (T09 §4.9): every word asked for must be in it, in its description, or in another word for the
 * same thing. All in the browser, over what it holds, at each key.
 */

/** Words that people use for each other. Of measures only: no label is known here (T09-021). */
const ALIKE = [
  'memory mem ram heap rss',
  'processor cpu cores compute',
  'disk disks filesystem volume storage',
  'network net traffic bandwidth',
  'latency duration seconds slow',
  'errors error failed failures failure',
  'requests request req calls hits',
  'free available left avail',
  'queue pending waiting backlog lag',
  'restarts restart reboot uptime',
].map((l) => l.split(' '));

const OTHERS = new Map<string, readonly string[]>(
  ALIKE.flatMap((l) => l.map((w) => [w, l.filter((x) => x !== w)] as const)),
);

export interface Named {
  readonly name: string;
  /** Its description, and other words that find it. */
  readonly about?: string;
}

/** The word that the source is asked for, which looks for one piece of text: the longest. That all are there is seen to here. */
export const longestOf = (query: string): string =>
  wordsOf(query).reduce((a, b) => (b.length > a.length ? b : a), '');
/** The other words for it, but those that have it in them. */
export const alikeOf = (word: string): readonly string[] =>
  (OTHERS.get(word) ?? []).filter((o) => !o.includes(word));

const lower = new WeakMap<Named, { readonly name: string; readonly about: string }>();
const lowerOf = (x: Named) => {
  let l = lower.get(x);
  if (l === undefined)
    lower.set(x, (l = { name: x.name.toLowerCase(), about: (x.about ?? '').toLowerCase() }));
  return l;
};

export const wordsOf = (query: string): readonly string[] =>
  query.toLowerCase().trim().split(/\s+/).filter(Boolean);

/** Whether `text` has `word` at the start of one of its words. */
function begins(text: string, word: string): boolean {
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1))
    if (i === 0 || !/[a-z0-9]/.test(text[i - 1] ?? '')) return true;
  return false;
}

const MISS = 9;

/** How well one word fits: the less the better. */
function fits(l: { readonly name: string; readonly about: string }, word: string): number {
  if (l.name === word) return 0;
  if (l.name.startsWith(word)) return 1;
  if (begins(l.name, word)) return 2;
  if (l.name.includes(word)) return 3;
  const others = OTHERS.get(word) ?? [];
  if (others.some((o) => begins(l.name, o))) return 4;
  if (word.length > 1 && begins(l.about, word)) return 5;
  return others.some((o) => begins(l.about, o)) ? 6 : MISS;
}

/** Those that fit all words, the best first, else in their order. Without words all of them. */
export function findNames<T extends Named>(all: readonly T[], query: string): readonly T[] {
  const words = wordsOf(query);
  if (words.length === 0) return all;
  const found: { readonly x: T; readonly rank: number }[] = [];
  for (const x of all) {
    const l = lowerOf(x);
    let rank = 0;
    for (const w of words) {
      const f = fits(l, w);
      rank = f === MISS ? Infinity : rank + f;
      if (rank === Infinity) break;
    }
    if (rank < Infinity) found.push({ x, rank });
  }
  return found.sort((a, b) => a.rank - b.rank).map((f) => f.x);
}

export interface Piece {
  readonly text: string;
  readonly hit: boolean;
}

/** `text` in pieces, those that the words are in marked. */
export function marked(text: string, query: string): readonly Piece[] {
  const low = text.toLowerCase();
  // A letter that gets longer in lower case would move the places.
  if (low.length !== text.length) return [{ text, hit: false }];
  const on = new Uint8Array(text.length);
  for (const w of wordsOf(query)) {
    const i = low.indexOf(w);
    if (i >= 0) on.fill(1, i, i + w.length);
  }
  const out: Piece[] = [];
  let from = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i < text.length && on[i] === on[i - 1]) continue;
    out.push({ text: text.slice(from, i), hit: on[from] === 1 });
    from = i;
  }
  return out;
}

const FAMILY = 8;

/** Up to 8 names that begin as this one does for the longest, in two words or more. */
export function familyOf(name: string, all: readonly string[]): readonly string[] {
  const parts = name.split('_');
  for (let n = parts.length - 1; n >= 2; n--) {
    const start = `${parts.slice(0, n).join('_')}_`;
    const found = all.filter((x) => x !== name && x.startsWith(start));
    if (found.length > 0) return found.slice(0, FAMILY);
  }
  return [];
}
