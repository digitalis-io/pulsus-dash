/**
 * The field configuration resolver (#421; T28-001, T28-002, T28-003, T28-006, T22-017; board spec
 * v31, the field-config version): one `ResolvedField` per field of a line, stat or table panel from its
 * `vis.fields` defaults and ordered overrides, and the field value format every surface reads
 * (`formatField`, ADR-0071). Pure, the main thread; the engine's `dash-fieldcfg` mirrors it on the
 * shared corpus `api/fixtures/field-config/` (VIZ-057).
 *
 * A field is one series of a line (its shown name, `seriesDisplayName`), one tile, bar or slice of a stat,
 * gauge, bullet, bar gauge, bar chart or pie (its T22-004 name; v39 but for the stat, `tileFields.ts`) or one column of a table (its built-in header, `vis/table/columns.ts`; v36). Matchers read normalised names (U+000A, U+000D, U+2028 and U+2029 as a space):
 * `name` equals the shown name or the label text (`seriesName`, `scalar` for a scalar); `regex`
 * fully matches the shown name with the portable subset (`regexVm.ts`, never `RegExp`; a subject
 * over 256 code points never matches; a pattern that does not compile matches nothing); `type` is
 * the field's type; `query` the ref that produced it. A display name set by an override is never
 * matched (no cycles). Precedence, lowest first: the built-in and panel properties, `defaults`,
 * then every matching override in list order, each property replaced whole.
 */
import type {
  FieldColour,
  FieldConfig,
  FieldMatcher,
  LineStyleOptions,
  PanelVis,
} from '../api/types';
import { seriesName, type Labels, type StatTile } from '../data/frames';
import type { FieldFormat, FieldMapping } from '../engine/api';
import type { Unit } from '../i18n/format';
import type { ExploreResult } from './autovis';
import { SCALAR_KEY } from './framePlan';
import { renderLegendFormat, seriesDisplayName } from './legendFormat';
import { compileRegex, fullMatch, type Program } from './regexVm';
import { overStyle } from './overStyle';
import { dateOf, panelUnits, rated, unitOf } from './units';

export type { FieldFormat, FieldFormats } from '../engine/api';
export { formatField, formatOf } from './fieldFormat';

export type FieldRef = 'A' | 'B' | 'C' | 'D';

/** The ref that produced a field and whether the planner rated it (T22-017). */
export interface FieldSource {
  readonly ref: FieldRef;
  readonly rateApplied: boolean;
}

/** Every field's source: `all`, or a merged panel's per key. */
export interface FieldSources {
  readonly all: FieldSource;
  readonly byKey?: ReadonlyMap<string, FieldSource>;
}

/** One field of a panel's result, as the matchers read it. */
export interface FieldInfo {
  readonly key: string;
  readonly shownName: string;
  readonly labelText: string;
  readonly labels: Labels;
  readonly type: 'number' | 'string' | 'time' | 'boolean';
  /** The settled colour of its mark (`withDistinct`); absent: the field's own. */
  readonly colourIndex?: number;
  /** Only outside the time shown (a store-backed line's flanks): it settles no colour of what is shown. */
  readonly beyond?: boolean;
  /** A table column of no one query has no ref: no `query` matcher selects it. */
  readonly source: { readonly ref: FieldRef | null; readonly rateApplied: boolean };
}

/** A field's resolved properties (F-1's; later parts add theirs). */
export interface ResolvedField {
  readonly key: string;
  readonly unit: Unit;
  /** A table column's number is a time, in these since 1970 (board spec v36); its unit is none then. */
  readonly date?: 'ms' | 's';
  readonly decimals: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly noValue: string | null;
  readonly displayName: string;
  readonly axisPlacement: 'left' | 'right' | 'hidden';
  /** An override set the placement (an explicit side wins over auto-right, T27-006). */
  readonly placementSet: boolean;
  /** The indices of the overrides that matched, in order. */
  readonly matchedBy: readonly number[];
  /** A line series' own style keys (#565): each matching override's over the ones before it. */
  readonly style: LineStyleOptions | null;
  /** 0..7: a colour of its own (board spec v42, T28-004); absent: none. */
  readonly colour?: number;
  /** What its values show (board spec v43, T28-005): the last override's list, else the defaults'; absent: none. */
  readonly mappings?: readonly FieldMapping[];
}

/** A regex subject over this many code points never matches. */
export const MAX_SUBJECT = 256;
/** The longest pattern, code points (R1). */
export const MAX_PATTERN = 200;
/** The largest repeat bound (R5). */
const MAX_REPEAT = 16;

const TERMINATORS = ['\n', '\r', ' ', ' '] as const;

/** `s` with each line terminator (U+000A, U+000D, U+2028, U+2029) as a space. */
export function normaliseName(s: string): string {
  let out = s;
  for (const t of TERMINATORS) if (out.includes(t)) out = out.replaceAll(t, ' ');
  return out;
}

/** The number of code points of `s`. */
function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i += 1;
    }
    n += 1;
  }
  return n;
}

/** The escapes of the subset outside a class (R3), and inside one. */
const ESCAPES = new Set('dDwWtfv^$\\.*+?()[]{}|/');
const CLASS_ESCAPES = new Set('dwtfv^$\\.*+?()[]{}|/-');
const isTerminator = (c: string): boolean => (TERMINATORS as readonly string[]).includes(c);

/** `{n}`, `{n,}` or `{n,m}` at `cps[i]` with n ≤ m ≤ 16 and no leading zero: its length, or 0. */
function repeatLength(cps: readonly string[], i: number): number {
  let j = i + 1;
  const num = (): number | null => {
    const from = j;
    while (j < cps.length && (cps[j] ?? '') >= '0' && (cps[j] ?? '') <= '9') j += 1;
    const len = j - from;
    if (len === 0 || len > 3 || (len > 1 && cps[from] === '0')) return null;
    return Number(cps.slice(from, j).join(''));
  };
  const n = num();
  if (n === null || n > MAX_REPEAT) return 0;
  if (cps[j] === ',') {
    j += 1;
    if (cps[j] !== '}') {
      const m = num();
      if (m === null || m > MAX_REPEAT || m < n) return 0;
    }
  }
  return cps[j] === '}' ? j + 1 - i : 0;
}

/** The end of the class starting at `cps[i]` (`[`), or -1 when R3 or R4 refuses it. */
function classEnd(cps: readonly string[], i: number): number {
  let j = i + 1;
  if (cps[j] === '^') j += 1;
  if (cps[j] === ']') return -1;
  for (; j < cps.length; j++) {
    const c = cps[j] ?? '';
    if (isTerminator(c) || c === '[') return -1;
    if (c === '\\') {
      if (!CLASS_ESCAPES.has(cps[j + 1] ?? '')) return -1;
      j += 1;
      continue;
    }
    if (c === ']') return j + 1;
    if ((c === '&' || c === '-' || c === '~') && cps[j + 1] === c) return -1;
  }
  // Unclosed: the compile refuses it (R7).
  return cps.length;
}

/** Whether R1 to R6 refuse `p` (the server's `portableSyntax`). */
function syntaxIssue(p: string): boolean {
  const cps = Array.from(p);
  if (cps.length === 0 || cps.length > MAX_PATTERN) return true;
  // Per open group: whether it holds a quantifier (R6).
  const groups: boolean[] = [];
  let quantifiedGroup = false;
  for (let i = 0; i < cps.length;) {
    const c = cps[i] ?? '';
    if (isTerminator(c)) return true;
    let closed = false;
    switch (c) {
      case '\\':
        if (!ESCAPES.has(cps[i + 1] ?? '')) return true;
        i += 2;
        break;
      case '[': {
        const end = classEnd(cps, i);
        if (end < 0) return true;
        i = end;
        break;
      }
      case ']':
      case '}':
        return true;
      case '(':
        if (cps[i + 1] === '?') {
          if (cps[i + 2] !== ':') return true;
          i += 3;
        } else i += 1;
        groups.push(false);
        break;
      case ')': {
        const q = groups.pop();
        if (q === true && groups.length > 0) groups[groups.length - 1] = true;
        quantifiedGroup = q === true;
        closed = q !== undefined;
        i += 1;
        break;
      }
      case '*':
      case '+':
      case '?':
      case '{': {
        const len = c === '{' ? repeatLength(cps, i) : 1;
        if (len === 0) return true;
        if (quantifiedGroup) return true;
        if (groups.length > 0) groups[groups.length - 1] = true;
        i += len;
        if (cps[i] === '?') i += 1;
        break;
      }
      default:
        i += 1;
    }
    if (!closed) quantifiedGroup = false;
  }
  return false;
}

/**
 * Whether the portable rules refuse `p` (T28-002; the server's `portableRegexIssue`): R1 to R6
 * (length, flags and lookaround, escapes, class syntax, repeats, nested repeats), then R7, the
 * compile (`compileRegex` null).
 */
export function portableRegexIssue(p: string): boolean {
  return syntaxIssue(p) || compileRegex(p) === null;
}

/** Each override's program (regex) or normalised name (name), per field configuration. */
interface Compiled {
  readonly programs: readonly (Program | null)[];
  readonly names: readonly (string | null)[];
}

const compiled = new WeakMap<FieldConfig, Compiled>();

/** `cfg`'s matchers compiled once (T28-008: regexes compiled once per spec). */
function compiledOf(cfg: FieldConfig): Compiled {
  let c = compiled.get(cfg);
  if (c === undefined) {
    const overrides = cfg.overrides ?? [];
    c = {
      programs: overrides.map((o) => {
        const pattern = o.match.by === 'regex' ? o.match.pattern : undefined;
        return pattern === undefined || portableRegexIssue(pattern) ? null : compileRegex(pattern);
      }),
      names: overrides.map((o) =>
        o.match.by === 'name' && o.match.name !== undefined ? normaliseName(o.match.name) : null,
      ),
    };
    compiled.set(cfg, c);
  }
  return c;
}

/** A field's source by key. */
export function sourceOf(s: FieldSources, key: string): FieldSource {
  return s.byKey?.get(key) ?? s.all;
}

/** A line's fields: one per series (its shown name) or the scalar (named `scalar`). */
export function lineFieldInfos(
  r: ExploreResult,
  legendFormat: string | null,
  s: FieldSources,
): readonly FieldInfo[] {
  if (r.kind === 'scalar') {
    return [
      {
        key: SCALAR_KEY,
        shownName: 'scalar',
        labelText: 'scalar',
        labels: {},
        type: 'number',
        source: sourceOf(s, SCALAR_KEY),
      },
    ];
  }
  if (r.kind !== 'series') return [];
  return r.series.map((x) => ({
    key: x.key,
    shownName: seriesDisplayName(x, legendFormat),
    labelText: seriesName(x.labels),
    labels: x.labels,
    type: 'number',
    source: sourceOf(s, x.key),
  }));
}

/** One field per tile, bar or slice, by its T22-004 name; a scalar's label text is `scalar`. */
export function tileFieldInfos(
  tiles: readonly (Pick<StatTile, 'key' | 'labels' | 'name'> & { readonly colourIndex?: number })[],
  s: FieldSources,
): readonly FieldInfo[] {
  return tiles.map((x) => ({
    key: x.key,
    shownName: x.name,
    labelText: x.key === SCALAR_KEY ? 'scalar' : seriesName(x.labels),
    labels: x.labels,
    type: 'number',
    source: sourceOf(s, x.key),
    ...(x.colourIndex === undefined ? {} : { colourIndex: x.colourIndex }),
  }));
}

/** Whether a field configuration sets anything (absent, `{}` and no overrides do not). */
export function fieldsActive(cfg: FieldConfig | undefined): cfg is FieldConfig {
  if (cfg === undefined) return false;
  return (cfg.overrides?.length ?? 0) > 0 || Object.keys(cfg.defaults ?? {}).length > 0;
}

/**
 * Whether `cfg` sets nothing but colours and value mappings (T28-004, T28-005): then every unit, decimal and axis
 * stays as without a configuration (ADR-0094).
 */
export function looksOnly(cfg: FieldConfig | undefined): boolean {
  const all = [cfg?.defaults ?? {}, ...(cfg?.overrides ?? []).map((o) => o.set)];
  return all.every((set) => Object.keys(set).every((k) => k === 'colour' || k === 'mappings'));
}

/**
 * Whether matcher `m` selects field `f`, of normalised names `shown` (`shownLong`: over 256 code
 * points) and `label`; `name` and `prog` are the matcher's compiled forms.
 */
function selects(
  m: FieldMatcher,
  name: string | null,
  prog: Program | null,
  f: FieldInfo,
  shown: string,
  shownLong: boolean,
  label: string,
  table: boolean,
): boolean {
  switch (m.by) {
    case 'name':
      return name !== null && (name === shown || name === label);
    case 'regex':
      // A table's column goes by its label text too: over time that is its series'.
      return (
        prog !== null &&
        ((!shownLong && fullMatch(prog, shown)) ||
          (table && codePoints(label) <= MAX_SUBJECT && fullMatch(prog, label)))
      );
    case 'type':
      return m.type === f.type;
    case 'query':
      return m.ref === f.source.ref;
    default:
      return false;
  }
}

/**
 * What the fields of a kind are: a line's series, a stat's tiles, a table's columns; the tiles of a gauge
 * or bullet, the bars of a bar gauge or bar chart, the slices of a pie (#565).
 */
export type FieldsKind = 'line' | 'stat' | 'table' | 'tiles' | 'bars' | 'slices';
export function fieldsKindOf(kind: PanelVis['kind']): FieldsKind {
  switch (kind) {
    case 'stat':
    case 'table':
      return kind;
    case 'gauge':
    case 'bullet':
      return 'tiles';
    case 'bargauge':
    case 'barchart':
      return 'bars';
    case 'pie':
      return 'slices';
    default:
      return 'line';
  }
}

/** The index, 0..7, of a stored colour; undefined for none, or one that only a newer version knows. */
function colourIndexOf(c: FieldColour | undefined): number | undefined {
  const i = /^series-([1-8])$/.exec(c?.token ?? '')?.[1];
  return i === undefined ? undefined : Number(i) - 1;
}

/**
 * Every field's resolved properties (T28-001): the panel unit (`panelUnits`, rated per the field's
 * own ref, T22-017), a stat's `options.min`/`max`, then `defaults` (min and max on a line only),
 * then each matching override in order; an override's unit is rated when its field's ref was; a
 * display name renders its `{{label}}`s on the field's labels; the axis placement is a line's, as is
 * the style, whose keys merge one by one (T28 §6, #565); the colour is a stat's default one, then the last override's
 * (T28-004), and none on a table, a gauge or a bullet; the value mappings are the last override's whole, else the
 * defaults' (T28-005).
 */
export function resolveFields(
  vis: PanelVis,
  kind: FieldsKind,
  fields: readonly FieldInfo[],
): readonly ResolvedField[] {
  const cfg = vis.fields;
  const overrides = cfg?.overrides ?? [];
  const c = cfg === undefined ? null : compiledOf(cfg);
  const d = cfg?.defaults;
  const line = kind === 'line';
  const table = kind === 'table';
  // A table's numbers have the units of any value, never a heatmap's bounds.
  const drawn = kind === 'stat' ? kind : 'line';
  const unitBy = [panelUnits(vis, drawn, false).value, panelUnits(vis, drawn, true).value] as const;
  const coloured = !table && kind !== 'tiles';
  const own = line ? d : kind === 'stat' ? vis.options : undefined;
  const baseMin = own?.min ?? null;
  const baseMax = own?.max ?? null;
  // A name that is a column's id is that column's alone, whatever others have as a label text.
  const ids = new Set(table ? fields.map((f) => normaliseName(f.key)) : []);
  return fields.map((f): ResolvedField => {
    const rate = f.source.rateApplied;
    let unit = unitBy[rate ? 1 : 0];
    let date = null as 'ms' | 's' | null;
    let decimals = d?.decimals ?? null;
    let min = baseMin;
    let max = baseMax;
    let noValue = d?.noValue ?? null;
    let displayName = f.shownName;
    let axisPlacement: ResolvedField['axisPlacement'] = 'left';
    let placementSet = false;
    let style: LineStyleOptions | null = null;
    let colour = kind === 'stat' ? colourIndexOf(d?.colour) : undefined;
    let mappings = d?.mappings;
    const matchedBy: number[] = [];
    if (overrides.length > 0) {
      const shown = normaliseName(f.shownName);
      const shownLong = shown.length > MAX_SUBJECT && codePoints(shown) > MAX_SUBJECT;
      const label = normaliseName(f.labelText);
      overrides.forEach((o, i) => {
        const name = c?.names[i] ?? null;
        if (name !== null && ids.has(name) && normaliseName(f.key) !== name) return;
        if (!selects(o.match, name, c?.programs[i] ?? null, f, shown, shownLong, label, table))
          return;
        matchedBy.push(i);
        const s = o.set;
        if (s.unit !== undefined) {
          date = table ? dateOf(s.unit) : null;
          // A date is no amount: never per second.
          unit = rate && date === null ? rated(unitOf(s.unit)) : unitOf(s.unit);
        }
        if (s.decimals !== undefined) decimals = s.decimals;
        if (s.min !== undefined) min = s.min;
        if (s.max !== undefined) max = s.max;
        if (s.noValue !== undefined) noValue = s.noValue;
        if (s.displayName !== undefined) displayName = renderLegendFormat(s.displayName, f.labels);
        if (line && s.axisPlacement !== undefined) {
          axisPlacement = s.axisPlacement;
          placementSet = true;
        }
        if (line && s.style !== undefined) style = overStyle(style, s.style);
        if (coloured) colour = colourIndexOf(s.colour) ?? colour;
        mappings = s.mappings ?? mappings;
      });
    }
    return {
      key: f.key,
      unit,
      ...(date === null ? {} : { date }),
      decimals,
      min,
      max,
      noValue,
      displayName,
      axisPlacement,
      placementSet,
      matchedBy,
      style,
      ...(colour === undefined ? {} : { colour }),
      ...(mappings === undefined || mappings.length === 0 ? {} : { mappings }),
    };
  });
}

/** How many fields each override matches, in override order (the editor's "matches N", F-6). */
export function overrideMatchCounts(
  vis: PanelVis,
  fields: readonly FieldInfo[],
): readonly number[] {
  const counts = (vis.fields?.overrides ?? []).map(() => 0);
  for (const f of resolveFields(vis, fieldsKindOf(vis.kind), fields)) {
    for (const i of f.matchedBy) counts[i] = (counts[i] ?? 0) + 1;
  }
  return counts;
}

/**
 * The dimension of a unit (T27-006 auto-configuration): what a raw value means. Bytes and bits
 * (any prefix) each split by per second; time by base; percent; percentunit; none and plain
 * together; a suffix by its text. Units of one dimension share an axis.
 */
export function unitDimension(u: Unit): string {
  switch (u.kind) {
    case 'bytes':
    case 'bits':
      return `${u.kind}${u.perSecond === true ? '/s' : ''}`;
    case 'time':
      return `time:${u.base}`;
    case 'none':
    case 'plain':
      return 'number';
    case 'suffix':
      return `suffix:${u.suffix}`;
    default:
      return u.kind;
  }
}

/** A resolved field's value format. */
export function fieldFormatOf(f: ResolvedField): FieldFormat {
  const { unit, decimals, noValue, mappings } = f;
  return { unit, decimals, noValue, ...(mappings === undefined ? {} : { mappings }) };
}
