/**
 * The queries of the PromQL page and which of them is in hand (T09 §4.9): the lists, the functions and the editor are about
 * that one. All that the page asks for is one text for Undo and the browser's Back (`whole`), so each step has all of it.
 */
import { LETTERS, readPromAsks, type PromAsks, type PromQuery } from '../../state/promParams';
import type { Whole } from '../query/useTextQuery';
import { remember } from '../query/remember';
import { reading } from './asked';

export const NOTHING: PromAsks = readPromAsks([]);

export const wholeOf = (a: PromAsks): string =>
  JSON.stringify([a.queries.map((x) => [x.letter, x.text, x.raw, x.hidden]), a.cmp, a.line]);

export function asksOf(whole: string): PromAsks {
  const [queries, cmp, line] = JSON.parse(whole) as [
    [string, string, boolean, boolean][],
    string | null,
    number | null,
  ];
  return {
    queries: queries.map(([letter, text, raw, hidden]) => ({ letter, text, raw, hidden })),
    cmp,
    line,
  };
}

/** The first one alone: it needs no letter. */
export const isAlone = (queries: readonly PromQuery[]): boolean =>
  queries.length < 2 && queries.every((x) => x.letter === 'A' && !x.hidden);

const placeOf = (a: PromAsks, letter: string | undefined): number =>
  a.queries.findIndex((x) => x.letter === letter);

/** Hiding one takes none in hand. Which query is in hand after `was` has become `to`: the one that came or changed, else the one before (`at`). */
export function handAfter(was: PromAsks, to: PromAsks, at: number): number {
  const isNew = to.queries.findIndex((x) => placeOf(was, x.letter) < 0);
  if (isNew >= 0) return isNew;
  const isOther = to.queries.findIndex((x) => {
    const old = was.queries[placeOf(was, x.letter)];
    return old?.text !== x.text || old.raw !== x.raw;
  });
  if (isOther >= 0) return isOther;
  const same = placeOf(to, was.queries[at]?.letter);
  return same >= 0 ? same : Math.min(at, to.queries.length - 1);
}

const change = (a: PromAsks, at: number, make: (x: PromQuery) => PromQuery): PromAsks => ({
  ...a,
  queries: a.queries.map((x, i) => (i === at ? make(x) : x)),
});

/** Query `at` with another text. */
export const withText = (a: PromAsks, at: number, text: string): PromAsks =>
  change(a, at, (x) =>
    x.text === text
      ? x
      : // Drawn as it is, a counter must stand alone.
        { ...x, text, raw: x.raw && reading(text).root?.kind === 'selector' },
  );
export const withRaw = (a: PromAsks, at: number): PromAsks =>
  change(a, at, (x) => ({ ...x, raw: true }));
export const withHidden = (a: PromAsks, at: number, hidden: boolean): PromAsks =>
  change(a, at, (x) => ({ ...x, hidden }));

/** The others keep their letters. */
export function without(a: PromAsks, at: number): PromAsks {
  const queries = a.queries.filter((_, i) => i !== at);
  return { ...a, queries: queries.length === 0 ? NOTHING.queries : queries };
}

/** The letter that another query gets: the next one, else the first that is free; null: there are as many as can be. */
export function nextLetter(a: PromAsks): string | null {
  const last = LETTERS.indexOf(a.queries.at(-1)?.letter ?? '');
  const free = Array.from(LETTERS).filter((l) => placeOf(a, l) < 0);
  return free.find((l) => LETTERS.indexOf(l) > last) ?? free[0] ?? null;
}

/** One more, with this text or as query `of` is. */
export function withQuery(
  a: PromAsks,
  q: { readonly text: string; readonly raw?: boolean },
): PromAsks {
  const letter = nextLetter(a);
  if (letter === null) return a;
  const { text, raw = false } = q;
  const queries = [...a.queries, { letter, text, raw, hidden: false }];
  return { ...a, queries: queries.toSorted((x, y) => (x.letter < y.letter ? -1 : 1)) };
}

/** Which query is in hand. */
export class Hand implements Whole {
  #at = 0;
  /** Of what was asked for lately: the address, and with it what is drawn, follows a moment later. */
  readonly #of = new Map<string, number>();
  readonly #listeners = new Set<() => void>();

  /** The one now, whatever is drawn. */
  get = (): number => this.#at;

  /** The one of `whole`, which may be on its way out. */
  at(whole: string): number {
    return Math.min(this.#of.get(whole) ?? this.#at, asksOf(whole).queries.length - 1);
  }

  /** Another one of `whole`. */
  set(at: number, whole: string): void {
    remember(this.#of, whole, at);
    if (at === this.#at) return;
    this.#at = at;
    for (const l of [...this.#listeners]) l();
  }

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };

  textOf = (whole: string): string => {
    const { queries } = asksOf(whole);
    return queries[Math.min(this.#at, queries.length - 1)]?.text ?? '';
  };

  fieldOf = (whole: string): { readonly is: string; readonly all: readonly string[] } => {
    const all = asksOf(whole).queries.map((x) => x.letter);
    return { is: all[Math.min(this.#at, all.length - 1)] ?? '', all };
  };

  withText = (whole: string, text: string): string => {
    const a = asksOf(whole);
    return wholeOf(withText(a, Math.min(this.#at, a.queries.length - 1), text));
  };

  /** Another tenant: the places in its queries have nothing to do with those before. */
  begin = (whole: string): void => {
    this.#of.clear();
    this.set(0, whole);
  };

  moved = (was: string, to: string): void => {
    if (was === to) return;
    remember(this.#of, was, this.#at);
    this.set(handAfter(asksOf(was), asksOf(to), this.#at), to);
  };
}
