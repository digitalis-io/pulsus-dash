/**
 * The colours of a source's series, tiles and bars as ours (#888 D4; T28-009, T28 §4.3): each becomes the series
 * colour that is nearest in hue in either theme. White, grey and black are no colour here. Pure.
 */
import type { DataVisKind, FieldColour, FieldMatcher, FieldOverride } from '../api/types';
import { COLOUR_TOKENS, tokensOf, type ColourToken } from '../boards/fields';
import { colourName } from '../i18n/colourNames';
import { seriesPalette } from '../styles/tokens';
import { oklabOf } from '../vis/colourBy';
import { normaliseName, portableRegexIssue } from '../vis/fields';
import { text } from './json';
import { quoteRegex } from './regex';
import { channels } from './thresholds';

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

export function nearColour(colour: string): NearColour {
  const c = colour.trim().toLowerCase();
  const name = c.replace(/^(super-light|semi-dark|light|dark)-/, '');
  if (Object.hasOwn(NAMED, name)) return NAMED[name] ?? null;
  const rgb = channels(c);
  if (rgb === null) return null;
  const [, a, b] = oklabOf(`#${rgb.map(byte).join('')}`);
  if (Math.hypot(a, b) < GREY) return 'none';
  const hue = degrees(a, b);
  const far = HUES.map((of) => Math.min(...of.map((h) => apart(hue, h))));
  return COLOUR_TOKENS[far.indexOf(Math.min(...far))] ?? null;
}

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

/** The colours that a panel has taken, to say which of the source's look the same here. */
export class Shared {
  private readonly of = new Map<ColourToken, Set<string>>();

  add(source: string, c: FieldColour): void {
    const had = this.of.get(c.token) ?? new Set();
    // A name and its shades are colours of their own in the source.
    had.add(source.trim().toLowerCase());
    this.of.set(c.token, had);
  }

  /** `{count, tokens}`: so many colours of the source are these of ours; null when each has its own. */
  args(): { readonly count: number; readonly tokens: string } | null {
    const shared = COLOUR_TOKENS.filter((x) => (this.of.get(x)?.size ?? 0) > 1);
    if (shared.length === 0) return null;
    return {
      count: shared.reduce((n, x) => n + (this.of.get(x)?.size ?? 0), 0),
      tokens: shared.map((x) => colourName(x).toLowerCase()).join(', '),
    };
  }
}

/** Whether `o` sets a colour alone, on one name. */
const namesColour = (o: FieldOverride): boolean =>
  o.match.by === 'name' && Object.keys(o.set).length === 1 && o.set.colour !== undefined;

const patternOf = (names: readonly string[]): string =>
  `^(${names.map((n) => quoteRegex(normaliseName(n))).join('|')})$`;

/** The matchers of `names`, whole and escaped, so none takes a name that contains one. */
function matchersOf(names: readonly string[]): FieldMatcher[] {
  const runs: string[][] = [];
  for (const name of names) {
    const last = runs.at(-1);
    if (last !== undefined && !portableRegexIssue(patternOf([...last, name]))) last.push(name);
    else runs.push([name]);
  }
  return runs.map((run) =>
    run.length === 1
      ? { by: 'name', name: run[0] ?? '' }
      : { by: 'regex', pattern: patternOf(run) },
  );
}

/**
 * `overrides` with the names that only get a colour together, those of one colour in one override, or in several
 * where they don't fit in one pattern. Only neighbours are joined, so what wins stays the same.
 */
export function joinColours(overrides: readonly FieldOverride[]): FieldOverride[] {
  const out: FieldOverride[] = [];
  let run = new Map<string, FieldColour>();
  const close = (): void => {
    for (const token of new Set([...run.values()].map((x) => x.token))) {
      const names = [...run].filter(([, x]) => x.token === token).map(([name]) => name);
      for (const match of matchersOf(names))
        out.push({ match, set: { colour: { mode: 'fixed', token } } });
    }
    run = new Map();
  };
  for (const o of overrides) {
    if (namesColour(o) && o.match.name !== undefined && o.set.colour !== undefined) {
      // The later one of a name wins.
      run.set(o.match.name, o.set.colour);
      continue;
    }
    close();
    out.push(o);
  }
  close();
  return out;
}
