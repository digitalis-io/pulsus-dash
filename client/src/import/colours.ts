/**
 * The colours of a source's series, tiles and bars as ours (#888 D4; T28-009, T28 §4.3): each becomes the series
 * colour that is nearest in hue in either theme. White, grey and black are no colour here. Pure.
 */
import type {
  DataVisKind,
  FieldColour,
  FieldMatcher,
  FieldOverride,
  FieldProps,
} from '../api/types';
import { COLOUR_TOKENS, tokensOf, type ColourToken } from '../boards/fields';
import { colourName } from '../i18n/colourNames';
import { seriesPalette } from '../styles/tokens';
import { oklabOf } from '../vis/colourBy';
import { MAX_SUBJECT, normaliseName, portableRegexIssue } from '../vis/fields';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { text } from './json';
import { quoteRegex } from './regex';
import { channels, colourState } from './thresholds';

/** A colour of a file: one of ours, `none` for one without a hue, null for text that isn't one. */
export type NearColour = ColourToken | 'none' | null;

/** The names a file can have for a hue, whatever its shade. */
const NAMED: Readonly<Record<string, NearColour>> = {
  red: 'series-6',
  orange: 'series-2',
  yellow: 'series-8',
  green: 'series-3',
  blue: 'series-1',
  purple: 'series-4',
  text: 'none',
  white: 'none',
  black: 'none',
  gray: 'none',
  grey: 'none',
  transparent: 'none',
};

/** Below this chroma (OKLab) a colour is a grey to the eye. */
const GREY = 0.035;
const degrees = (a: number, b: number): number => (Math.atan2(b, a) * 180) / Math.PI;
const apart = (x: number, y: number): number => Math.abs(((x - y + 900) % 360) - 180);

/** The hues of each of our colours, in both themes. */
const HUES = COLOUR_TOKENS.map((_, i) =>
  [seriesPalette.dark[i], seriesPalette.light[i]].flatMap((hex) => {
    if (hex === undefined) return [];
    const [, a, b] = oklabOf(hex);
    return [degrees(a, b)];
  }),
);

const byte = (v: number): string => Math.min(255, v).toString(16).padStart(2, '0');
const hexOf = (rgb: readonly number[]): string => `#${rgb.map(byte).join('')}`;
function hueOf(rgb: readonly number[]): number {
  const [, a, b] = oklabOf(hexOf(rgb));
  return degrees(a, b);
}

/** What a colour of ours reads as beside others: a trouble by how bad it is, healthy below 0, else 0. */
const READS_AS: Readonly<Partial<Record<ColourToken, number>>> = {
  'series-6': 3,
  'series-2': 2,
  'series-8': 1,
  'series-3': -1,
};
const readsAs = (t: ColourToken): number => READS_AS[t] ?? 0;
const TROUBLE = { ok: 0, watch: 1, degraded: 2, failing: 3 } as const;

/** How bad `source` is, 0 for no trouble; null for a hue that says nothing of it, such as blue. */
function badness(source: string): number | null {
  const { state, sure } = colourState(source);
  return sure ? TROUBLE[state] : null;
}

/** The nearest of ours in hue; one that is healthy in the source never becomes one that reads as trouble. */
export function nearColour(colour: string): NearColour {
  const c = colour.trim().toLowerCase();
  const name = c.replace(/^(super-light|semi-dark|light|dark)-/, '');
  if (Object.hasOwn(NAMED, name)) return NAMED[name] ?? null;
  const rgb = channels(c);
  if (rgb === null) return null;
  const [, a, b] = oklabOf(hexOf(rgb));
  if (Math.hypot(a, b) < GREY) return 'none';
  const hue = hueOf(rgb);
  const healthy = badness(c) === 0;
  const far = HUES.map((of, i) => {
    const t = COLOUR_TOKENS[i];
    if (healthy && t !== undefined && readsAs(t) > 0) return Infinity;
    return Math.min(...of.map((h) => apart(hue, h)));
  });
  return COLOUR_TOKENS[far.indexOf(Math.min(...far))] ?? null;
}

/** Whether the source draws `colour` by value; its schemes are all one ramp here, on a bar gauge (T30-002). */
export const isScheme = (colour: unknown): boolean =>
  text(colour, 'mode').startsWith('continuous-');

/** The text of a fixed colour: of a property's value, an old file's bare one too; null for a scheme. */
export function fixedColourOf(v: unknown): string | null {
  if (typeof v === 'string') return v;
  const mode = text(v, 'mode');
  return mode === 'fixed' || mode === 'shades' ? text(v, 'fixedColor') : null;
}

/** `colour` as a field's own on a panel of `kind`; null where there is none like it. */
export function ownColour(colour: string, kind: DataVisKind): FieldColour | null {
  const token = nearColour(colour);
  if (token === null || token === 'none' || !tokensOf(kind).includes(token)) return null;
  return { mode: 'fixed', token };
}

/** An override as it is read, with what of it is known of the source. */
export interface Read {
  readonly match: FieldMatcher;
  set: FieldProps;
  /** The colour, or the scheme, of the source that `set.colour` is of. */
  readonly source?: string | undefined;
}

/** What takes away, in the source, the colour that came before: another colour, or a scheme. Null: of no known series. */
export type Clear = FieldMatcher | null;

/** Whether some field can be matched by both; true where that isn't known. */
export function mayMeet(a: Clear, b: Clear): boolean {
  if (a === null || b === null) return true;
  if (a.by === 'query' && b.by === 'query') return a.ref === b.ref;
  if (a.by === 'regex' && b.by === 'name') return mayMeet(b, a);
  if (a.by !== 'name' || a.name === undefined) return true;
  const name = normaliseName(a.name);
  if (b.by === 'name') {
    const other = normaliseName(b.name ?? '');
    // One series can be named by its shown name and by its labels.
    return name === other || isPlainName(name) !== isPlainName(other);
  }
  return b.by !== 'regex' || !isPlainName(name) || (patternTakes(b.pattern, name) ?? true);
}

/** Whether `pattern` takes `name`; null where that isn't known. */
function patternTakes(pattern: string | undefined, name: string): boolean | null {
  if (pattern === undefined || portableRegexIssue(pattern)) return null;
  if (Array.from(name).length > MAX_SUBJECT) return null;
  const program = compileRegex(pattern);
  return program === null ? null : fullMatch(program, name);
}

/** Whether `a` matches every field that `b` does, as far as the two say. */
export function surelyCovers(a: FieldMatcher, b: FieldMatcher): boolean {
  if (a.by === 'type' && a.type === 'number') return true;
  if (b.by !== 'name') return JSON.stringify(a) === JSON.stringify(b);
  const name = normaliseName(b.name ?? '');
  if (a.by === 'name') return normaliseName(a.name ?? '') === name;
  return a.by === 'regex' && isPlainName(name) && patternTakes(a.pattern, name) === true;
}

/** The nearest of ours to `source`, which would be `token`, that is not `taken`; `token` where there is none. */
function nextNearest(
  source: string,
  token: ColourToken,
  kind: DataVisKind,
  taken: ReadonlySet<ColourToken>,
  // A trouble in the source never comes to read as less, nor as more than one step worse; another never as trouble.
  // Our colour says how bad it is only where the source's doesn't.
  bad = badness(source) ?? Math.max(0, readsAs(token)),
): ColourToken {
  const fits = (as: number): boolean => (bad > 0 ? as >= bad && as <= bad + 1 : as <= 0);
  const free = tokensOf(kind).filter((t) => !taken.has(t) && fits(readsAs(t)));
  const rgb = channels(source.trim().toLowerCase());
  // A name is of our own colour for it.
  const from = rgb === null ? (HUES[COLOUR_TOKENS.indexOf(token)] ?? []) : [hueOf(rgb)];
  const far = (t: ColourToken): number =>
    Math.min(
      ...(HUES[COLOUR_TOKENS.indexOf(t)] ?? []).flatMap((h) => from.map((x) => apart(x, h))),
    );
  return (
    free.reduce<ColourToken | null>(
      (best, t) => (best === null || far(t) < far(best) ? t : best),
      null,
    ) ?? token
  );
}

/**
 * `reads` of one panel with the colours of the source told apart where they can be (T28-009): of several that are one of
 * ours, the worst trouble keeps it, else the first, and each other takes the nearest that is free (`nextNearest`), else they
 * share it. So a yellow gives ochre up to an orange. One colour of the source stays one here. A colour that a later
 * override replaces takes no place.
 */
export function apartColours(reads: readonly Read[], kind: DataVisKind): Read[] {
  const shown = reads.filter(
    (r, i) =>
      r.set.colour !== undefined &&
      !reads.slice(i + 1).some((x) => x.set.colour !== undefined && surelyCovers(x.match, r.match)),
  );
  const named = (r: Read): string => (r.source ?? '').trim().toLowerCase();
  const to = new Map<string, ColourToken>();
  const taken = new Set<ColourToken>();
  const asked: (readonly [string, ColourToken])[] = [];
  for (const r of shown) {
    const token = r.set.colour?.token;
    const source = named(r);
    if (token === undefined || source === '' || to.has(source)) continue;
    to.set(source, token);
    asked.push([source, token]);
  }
  // The worst first, among those that a colour of trouble is the nearest of; the others in the order of the file.
  const rank = ([source, token]: readonly [string, ColourToken]): number =>
    readsAs(token) > 0 ? (badness(source) ?? readsAs(token)) : 0;
  const later = asked
    .sort((a, b) => rank(b) - rank(a))
    .filter(([, token]) => {
      if (taken.has(token)) return true;
      taken.add(token);
      return false;
    });
  for (const [source, token] of later) {
    const next = nextNearest(source, token, kind, taken);
    to.set(source, next);
    taken.add(next);
  }
  return reads.map((r) => {
    const token = r.set.colour === undefined ? undefined : to.get(named(r));
    return token === undefined || token === r.set.colour?.token
      ? r
      : { ...r, set: { ...r.set, colour: { mode: 'fixed', token } } };
  });
}

/** The green of ours, which reads as healthy. */
const HEALTHY: ColourToken = 'series-3';

/**
 * The colours of value mappings that stand for no state, each as one of ours that nobody reads as trouble or as healthy
 * (T22-023), and told apart from each other and from `own`, the colours of the panel's series.
 */
export function mappedTokens(
  sources: readonly string[],
  own: readonly { readonly token: ColourToken; readonly source: string }[],
): ReadonlyMap<string, ColourToken> {
  const as = (source: string, name: string, token: ColourToken): Read => ({
    match: { by: 'name', name },
    set: { colour: { mode: 'fixed', token } },
    source,
  });
  const near = sources.map((s, i) => {
    const token = nearColour(s);
    const from = token === null || token === 'none' ? 'series-1' : token;
    return as(s, `mapped ${String(i)}`, nextNearest(s, from, 'stat', new Set([HEALTHY]), 0));
  });
  // So many that there is nothing to tell apart.
  if (sources.length > 100)
    return new Map(near.map((r) => [r.source ?? '', r.set.colour?.token ?? 'series-1']));
  // The series first, which have theirs already. One of a colour that no mapping can have is in nobody's way.
  const calm = own.filter((x) => x.token !== HEALTHY && tokensOf('stat').includes(x.token));
  const before = [
    ...calm.map((x, i) => as(x.source, `series ${String(i)}`, x.token)),
    as('healthy', 'healthy', HEALTHY),
  ];
  return new Map(
    apartColours([...before, ...near], 'stat')
      .slice(before.length)
      .flatMap(({ source, set: { colour } }) => {
        const token = colour?.token;
        return source === undefined || token === undefined ? [] : [[source, token] as const];
      }),
  );
}

/** `r` without its colour. */
export const uncoloured = ({ match, set }: Read): Read => {
  const rest = { ...set };
  delete rest.colour;
  return { match, set: rest };
};

/** The colours of the source that look the same here: `{count, tokens}`; null when each has one of its own. */
export function sharedColours(
  painted: readonly { readonly token: ColourToken; readonly source: string }[],
): { readonly count: number; readonly tokens: string } | null {
  // A name and its shades are colours of their own in the source.
  const of = (token: ColourToken): number =>
    new Set(painted.filter((x) => x.token === token).map((x) => x.source.trim().toLowerCase()))
      .size;
  const shared = COLOUR_TOKENS.filter((x) => of(x) > 1);
  if (shared.length === 0) return null;
  return {
    count: shared.reduce((n, x) => n + of(x), 0),
    tokens: shared.map((x) => colourName(x).toLowerCase()).join(', '),
  };
}

/** An override to write, and how many series of the file only get their colour from it. */
export interface Joined {
  readonly override: FieldOverride;
  /** 0: it sets more than a colour. */
  readonly colours: number;
  readonly painted: readonly { readonly token: ColourToken; readonly source: string }[];
}

const patternOf = (names: readonly string[]): string =>
  `^(${names.map((n) => quoteRegex(normaliseName(n))).join('|')})$`;

/** Whether `name` can go into a pattern: a set of labels is matched by a name alone, which reads the labels too. */
const isPlainName = (name: string): boolean => !/[{}]/.test(name);

/**
 * `reads` with the names that only get a colour together (`join`: the names here are the source's), those of one
 * colour in one anchored, escaped pattern, or in several where they don't fit in one, so none takes a name that
 * contains one. Only neighbours are joined, so what wins stays the same.
 */
export function joinColours(reads: readonly Read[], join: boolean): Joined[] {
  const out: Joined[] = [];
  let run = new Map<string, Read>();
  const paintedOf = (of: readonly Read[]): Joined['painted'] =>
    of.flatMap(({ set: { colour }, source }) =>
      colour?.token === undefined || source === undefined ? [] : [{ token: colour.token, source }],
    );
  const close = (): void => {
    const all = [...run];
    run = new Map();
    // By value is a colour like another one.
    const idOf = (r: Read): string | undefined => r.set.colour?.token ?? r.set.colour?.mode;
    for (const id of new Set(all.map(([, r]) => idOf(r)))) {
      const groups: [string, Read][][] = [];
      for (const x of all.filter(([, r]) => idOf(r) === id)) {
        const last = groups.at(-1);
        const names = [...(last ?? []), x].map(([name]) => name);
        if (last !== undefined && !portableRegexIssue(patternOf(names))) last.push(x);
        else groups.push([x]);
      }
      for (const g of groups) {
        const names = g.map(([name]) => name);
        const match: FieldMatcher =
          names.length === 1
            ? { by: 'name', name: names[0] ?? '' }
            : { by: 'regex', pattern: patternOf(names) };
        const colour = g[0]?.[1].set.colour;
        if (colour === undefined) continue;
        const set: FieldProps = { colour };
        out.push({
          override: { match, set },
          colours: g.length,
          painted: paintedOf(g.map(([, r]) => r)),
        });
      }
    }
  };
  for (const r of reads) {
    const alone = Object.keys(r.set).length === 1 && r.set.colour !== undefined;
    const { name } = r.match;
    if (join && alone && r.match.by === 'name' && name !== undefined && isPlainName(name)) {
      // The later one of a name wins.
      run.set(name, r);
      continue;
    }
    close();
    out.push({
      override: { match: r.match, set: r.set },
      colours: alone ? 1 : 0,
      painted: paintedOf([r]),
    });
  }
  close();
  return out;
}

/**
 * `all` cut to `max`: what only gives a colour goes first, the earliest of it first, then the last of the rest. An
 * earlier colour that would come out where one is cut goes as well, so a field has the colour that it should or none.
 * `free`: the first is the panel's own and takes no room. `colours`: how many series lost theirs; `cut`: the
 * overrides left out.
 */
export function cutOverrides(
  all: readonly Joined[],
  max: number,
  free = false,
): {
  readonly kept: readonly Joined[];
  /** Whether the first of `all` is still there. */
  readonly first: boolean;
  readonly colours: number;
  readonly cut: number;
} {
  const items: (Joined | null)[] = [...all];
  let colours = 0;
  let cut = 0;
  /** Takes away the colours before `at` that show where `match` had one. */
  const uncover = (at: number, match: FieldMatcher): void => {
    for (let j = at - 1; j >= 0; j--) {
      const e = items[j];
      if (e == null || e.override.set.colour === undefined) continue;
      if (!mayMeet(match, e.override.match)) continue;
      colours += Math.max(e.colours, 1);
      const { set } = uncoloured(e.override);
      items[j] =
        Object.keys(set).length === 0
          ? null
          : { override: { match: e.override.match, set }, colours: 0, painted: [] };
      uncover(j, e.override.match);
    }
  };
  const from = free ? 1 : 0;
  const room = (): number => items.filter((x, i) => x !== null && i >= from).length;
  while (room() > max) {
    const only = items.findIndex((x, i) => i >= from && x !== null && x.colours > 0);
    const at = only >= 0 ? only : items.findLastIndex((x) => x !== null);
    const e = items[at];
    if (e == null) break;
    items[at] = null;
    cut += 1;
    colours += e.colours;
    if (e.override.set.colour !== undefined) uncover(at, e.override.match);
  }
  return {
    kept: items.filter((x) => x !== null),
    first: items[0] != null,
    colours,
    cut,
  };
}
