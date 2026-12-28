/**
 * A stat tile's colours (T22 §4.2). Under `background` the whole tile, the board's panel header
 * included, is filled with its state's or its own colour: just deep enough for white text, but yellow
 * and orange bright under dark text. Otherwise it is a plain card whose figures and trend shine in that
 * hue. Every text keeps at least 4.5:1 (VL-009).
 */
import { statValue, type FrameData, type StatTile } from '../../data/frames';
import { colour } from '../../styles/tokens';
import { coloursOn } from '../../vis/distinctColours';
import type { StatSpec, VisSpec } from '../api';
import type { ThemeColours } from './palette';
import { isLight } from './barFill';
import { CALM_SERIES, seriesColourIndex, settleColours, type Coloured } from './seriesColour';

/** The figures and small text on a solid ground: white, or dark on the two bright warnings. */
const ON_GROUND = colour.light['text-on-tint'];
const ON_BRIGHT = colour.dark['text-on-tint'];

/** A ground and what stands on it. */
export interface Ground {
  readonly colour: string;
  /** The hue at its foot and the light in its corner. */
  readonly foot: string;
  readonly light: string;
  readonly text: string;
}
/** The least contrast of `ON_GROUND` on a ground, with a little room for the glow. */
const MIN_CONTRAST = 4.6;

const channels = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16) / 255,
  parseInt(hex.slice(3, 5), 16) / 255,
  parseInt(hex.slice(5, 7), 16) / 255,
];

function toHsl(hex: string): [number, number, number] {
  const [r, g, b] = channels(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  if (d === 0) return [0, 0, l];
  const h =
    max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, d / (1 - Math.abs(2 * l - 1)), l];
}

function fromHsl(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const ch = (n: number): string => {
    const k = (n + (((h % 360) + 360) % 360) / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
      .toString(16)
      .padStart(2, '0');
  };
  return `${ON_GROUND.slice(0, 1)}${ch(0)}${ch(8)}${ch(4)}`.toUpperCase();
}

/** WCAG contrast of white on `hex`. */
export function whiteOn(hex: string): number {
  const [r, g, b] = channels(hex).map((v) =>
    v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
  ) as [number, number, number];
  return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

/** `hex`'s hue turned by `turn` degrees, saturated, as light as white text on it allows. */
function solid(hex: string, turn = 0): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
  const [h, s] = toHsl(hex);
  const sat = s < 0.12 ? s : Math.max(s, 0.82);
  let l = 0.62;
  while (l > 0.1 && whiteOn(fromHsl(h + turn, sat, l)) < MIN_CONTRAST) l -= 0.01;
  return fromHsl(h + turn, sat, l);
}

/**
 * A series' own colour: the one it was given (chosen, T28-004, or settled among the tiles, `settledTiles`). A total has no labels, so its key says nothing and every total would share
 * one colour: it takes a colour of its panel's title instead, the same on every load. So does a
 * tile on its own, which has nothing beside it to be told apart from.
 */
function ownColour(c: ThemeColours, title: string, x: StatTile, single: boolean): string {
  if (!Number.isFinite(x.value)) return '';
  if (x.colourIndex !== undefined) return c.series[x.colourIndex] ?? '';
  return c.series[calmIndex(title, x, single)] ?? '';
}

/** The usual colour of a tile: a calm one of its key's, or of the title. */
function calmIndex(title: string, x: Coloured, single: boolean): number {
  let h = 0;
  if ((!single && Object.keys(x.labels).length > 0) || title === '') h = seriesColourIndex(x);
  else for (const ch of title) h = (Math.imul(h, 31) + (ch.codePointAt(0) ?? 0)) >>> 0;
  return CALM_SERIES[h % CALM_SERIES.length] ?? 0;
}

/** The tile's hue as light on a plain card: bright on dark, deep on white. */
function neon(hex: string, light: boolean): string {
  if (light) return solid(hex);
  const [h, s] = toHsl(hex);
  return fromHsl(h, s < 0.12 ? s : 1, h > 220 && h < 300 ? 0.72 : 0.58);
}

/** How far a ground's hue turns from its head to its foot: depth without going dark. */
const TURN = 16;

const deep = (hex: string, turn: number): Ground => ({
  colour: solid(hex),
  foot: solid(hex, turn),
  light: ON_GROUND,
  text: ON_GROUND,
});

/** Yellow and orange would have to go brown under white text: they stay bright, under dark text. */
function warm(hex: string, turn: number): Ground {
  const [h] = toHsl(hex);
  return {
    colour: fromHsl(h, 1, 0.56),
    foot: fromHsl(h + turn, 1, 0.52),
    light: ON_GROUND,
    text: ON_BRIGHT,
  };
}

/**
 * The solid ground of `x` under `background`: its state's colour, else its own; null under the other
 * modes and without a value. The warnings are the only bright grounds, and failing the only red one,
 * so problems still stand out (T22-023).
 */
export function groundOf(
  c: ThemeColours,
  spec: Pick<StatSpec, 'colourMode' | 'title' | 'colourOf'>,
  x: StatTile,
  single: boolean,
): Ground | null {
  if ((spec.colourMode ?? 'background') !== 'background') return null;
  if (x.state === 'watch') return warm(c.state.watch, -6);
  if (x.state === 'degraded') return warm(c.state.degraded, -10);
  if (x.state === 'failing') return deep(c.state.failing, TURN / 2);
  const hex =
    x.state === null ? ownColour(c, spec.colourOf ?? spec.title, x, single) : c.state[x.state];
  return hex === '' ? null : deep(hex, TURN);
}

/** The light of a tile without a ground: its state's hue, else its own; empty without a value. */
export function lightOf(c: ThemeColours, spec: StatSpec, x: StatTile, single: boolean): string {
  const state = spec.colourMode === 'none' ? null : x.state;
  const hex =
    state === null ? ownColour(c, spec.colourOf ?? spec.title, x, single) : c.state[state];
  return hex === '' ? '' : neon(hex, isLight(c.background));
}

/**
 * `tiles` with the colour of each, told apart within the calm ones (T22-023, ADR-0095). `title`: `StatSpec.colourOf`,
 * else its title. A level is no colour of its own here, since the calm ones have none for trouble.
 */
export function settledTiles<T extends Coloured>(tiles: readonly T[], title: string): T[] {
  const settled = settleColours(
    tiles,
    CALM_SERIES,
    (x) => calmIndex(title, x, tiles.length < 2),
    (x) => x.colourIndex ?? null,
  );
  return tiles.map((x) => ({ ...x, colourIndex: settled.get(x.key) ?? 0 }));
}

/** The tiles a frame draws: a `stats` frame's, else one stateless tile of the series or scalar. */
export function tilesOf(data: FrameData): readonly StatTile[] {
  if (data.kind === 'stats') return data.tiles;
  const first = data.kind === 'series' ? data.series[0] : undefined;
  return [
    {
      key: first?.key ?? '',
      labels: first?.labels ?? {},
      name: '',
      value: statValue(data),
      state: null,
      baseline: null,
      anomaly: null,
      spark: first === undefined ? null : { timestamps: first.timestamps, values: first.values },
    },
  ];
}

/** The one colour of a single tile's panel, header included; null for a grid or without a value. */
export function panelGround(c: ThemeColours, spec: StatSpec, data: FrameData): Ground | null {
  const [x, second] = tilesOf(data);
  return x === undefined || second !== undefined ? null : groundOf(c, spec, x, true);
}

/**
 * The colours that a chart of `spec` over `data` draws its series or tiles in, by key, for the Inspector's accent;
 * undefined where each has its usual one.
 */
export function drawnColours(
  spec: VisSpec,
  data: FrameData | null,
): Readonly<Record<string, number>> | undefined {
  if (data === null || (spec.kind !== 'stat' && data.kind !== 'stats')) return coloursOn(spec);
  const tiles =
    spec.kind === 'stat'
      ? settledTiles(tilesOf(data), spec.colourOf ?? spec.title)
      : data.kind === 'stats'
        ? data.tiles
        : [];
  return Object.fromEntries(
    tiles.flatMap(({ key, colourIndex: i }) => (i === undefined ? [] : [[key, i] as const])),
  );
}
