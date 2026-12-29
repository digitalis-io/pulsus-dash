/**
 * The state timeline's value mappings (T21-011): the subset of VIZ-057 that the state panels use,
 * kept in this one module so the general field configuration (#158) can fold it into its model with
 * the same meaning. A mapping matches a value, a range `from <= v < to`, or no data (`nan`: null,
 * NaN and uncovered time); the first match wins. Booleans arrive as 1 and 0 and match `value`.
 *
 * A `nan` mapping may only relabel no data: its colour is always Unknown, so missing data never
 * looks healthy (the hatch and the Unknown glyph keep the second channel, T02-003).
 */
import { listed } from '../boards/listed';
import type { HealthState, MappedColour, ValueMapping, ValueMatch } from '../engine/api';

/** At most 32 mappings (T21 §5). */
export const MAX_MAPPINGS = 32;
/** A mapping's text: 1 to 64 characters (code points), plain text (T02-019). */
export const MAX_MAPPING_TEXT = 64;
/** The series colours a `series` mapping can name: 0 to 7. */
export const SERIES_COLOURS = 8;
export const HEALTH_STATES: readonly HealthState[] = [
  'ok',
  'watch',
  'degraded',
  'failing',
  'unknown',
];
/** The one colour of a `nan` mapping (T21-011). */
export const NO_DATA_COLOUR: MappedColour = Object.freeze({ role: 'state', state: 'unknown' });

/** The state timeline's options with their defaults (T21 §5 `StateTimelineSpec`). */
export interface StateOptions {
  readonly mappings: readonly ValueMapping[];
  readonly showValues: 'auto' | 'always' | 'never';
  readonly rowHeight: number;
  readonly perPage: number;
}

export const STATE_DEFAULTS: StateOptions = Object.freeze({
  mappings: Object.freeze([]),
  showValues: 'auto',
  rowHeight: 0.9,
  perPage: 20,
});

export const SHOW_VALUES: readonly StateOptions['showValues'][] = ['auto', 'always', 'never'];
export const ROW_HEIGHT_MIN = 0.5;
export const ROW_HEIGHT_MAX = 1;
export const PER_PAGE_MAX = 100;

function matches(m: ValueMatch, v: number | null): boolean {
  if (v === null || !Number.isFinite(v)) return m.kind === 'nan';
  switch (m.kind) {
    case 'value':
      return v === m.value;
    case 'range':
      return m.from <= v && v < m.to;
    case 'nan':
      return false;
  }
}

/**
 * The index of the first mapping that matches `v`, or null. Null, NaN and ±Infinity are no data:
 * only a `nan` mapping matches them.
 */
export function matchMapping(m: readonly ValueMapping[], v: number | null): number | null {
  for (let i = 0; i < m.length; i++) {
    const x = m[i];
    if (x !== undefined && matches(x.match, v)) return i;
  }
  return null;
}

/** Only Go's `unicode.IsSpace` characters (what the server's `strings.TrimSpace` trims). */
export const BLANK =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n);

const MATCH_KINDS = ['value', 'range', 'nan'];
const COLOUR_ROLES = ['state', 'series'];
/**
 * What is wrong with a stored mapping (the board spec's rules pass, the Go `mappingIssue`): the
 * member to point at, or null when it is valid. Its members' types are already checked.
 */
export function mappingIssue(m: unknown): 'match' | 'text' | 'colour' | null {
  if (!isRecord(m) || !isRecord(m['match']) || !isRecord(m['colour'])) return 'match';
  const x = m['match'];
  const has = (k: string): boolean => k in x;
  const kind = x['kind'];
  if (!listed(MATCH_KINDS, kind)) return 'match';
  if (kind === 'value') {
    if (!finite(x['value']) || has('from') || has('to')) return 'match';
  } else if (kind === 'range') {
    const from = x['from'];
    const to = x['to'];
    if (typeof from !== 'number' || typeof to !== 'number' || !finite(from) || !finite(to)) {
      return 'match';
    }
    if (!(from < to) || has('value')) return 'match';
  } else if (kind === 'nan') {
    if (has('value') || has('from') || has('to')) return 'match';
  } else {
    return 'match';
  }
  const text = m['text'];
  if (typeof text !== 'string') return 'text';
  const n = Array.from(text).length;
  if (n < 1 || n > MAX_MAPPING_TEXT || BLANK.test(text)) return 'text';
  const c = m['colour'];
  if (!listed(COLOUR_ROLES, c['role'])) return 'colour';
  if (c['role'] === 'state') {
    if (!listed(HEALTH_STATES, c['state']) || 'index' in c) {
      return 'colour';
    }
    // T21-011: a nan mapping may only relabel no data.
    if (kind === 'nan' && c['state'] !== 'unknown') return 'colour';
  } else if (c['role'] === 'series') {
    const i = c['index'];
    if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= SERIES_COLOURS) {
      return 'colour';
    }
    if ('state' in c || kind === 'nan') return 'colour';
  } else {
    return 'colour';
  }
  return null;
}

/** The import report's note for a recoloured no-data mapping (T21 §4.5). */
export const NO_DATA_NOTE = 'no-data colour kept as Unknown';

/**
 * A standard panel's special mapping as a state timeline mapping (T21 §4.5; #158's import calls
 * it): null and NaN become a `nan` mapping that keeps its text, with the colour replaced by Unknown
 * and the report note; true and false become `value` 1 and 0 with their colour.
 */
export function importSpecialMapping(
  match: 'null' | 'nan' | 'true' | 'false',
  text: string,
  colour: MappedColour,
): { mapping: ValueMapping; note: string | null } {
  if (match === 'true' || match === 'false') {
    return {
      mapping: { match: { kind: 'value', value: match === 'true' ? 1 : 0 }, text, colour },
      note: null,
    };
  }
  const kept = colour.role === 'state' && colour.state === 'unknown';
  return {
    mapping: { match: { kind: 'nan' }, text, colour: NO_DATA_COLOUR },
    note: kept ? null : NO_DATA_NOTE,
  };
}

/** A stored mapping (board spec v18, the OpenAPI `ValueMapping`), valid by the rules pass. */
export interface StoredMapping {
  readonly match: {
    readonly kind: 'value' | 'range' | 'nan';
    readonly value?: number;
    readonly from?: number;
    readonly to?: number;
  };
  readonly text: string;
  readonly colour: {
    readonly role: 'state' | 'series';
    readonly state?: HealthState;
    readonly index?: number;
  };
}

/** The seam's mapping of a valid stored one (`mappingIssue` null). */
export function seamMapping(m: StoredMapping): ValueMapping {
  const x = m.match;
  const match: ValueMatch =
    x.kind === 'value'
      ? { kind: 'value', value: x.value ?? NaN }
      : x.kind === 'range'
        ? { kind: 'range', from: x.from ?? NaN, to: x.to ?? NaN }
        : { kind: 'nan' };
  const c = m.colour;
  const colour: MappedColour =
    c.role === 'state'
      ? { role: 'state', state: c.state ?? 'unknown' }
      : { role: 'series', index: c.index ?? 0 };
  return { match, text: m.text, colour };
}

/** The stored form of a seam mapping (the editor's save). */
export function storedMapping(m: ValueMapping): StoredMapping {
  const c = m.colour;
  return {
    match: m.match,
    text: m.text,
    colour:
      c.role === 'state' ? { role: 'state', state: c.state } : { role: 'series', index: c.index },
  };
}

/**
 * A panel's state timeline options with the defaults (T21 §5): absent keys are the defaults; a
 * stored value the rules pass refuses never reaches here.
 */
export function stateOptions(
  o:
    | {
        readonly mappings?: readonly StoredMapping[];
        readonly showValues?: StateOptions['showValues'];
        readonly rowHeight?: number;
        readonly perPage?: number;
      }
    | undefined,
): StateOptions {
  return {
    mappings: o?.mappings?.map(seamMapping) ?? STATE_DEFAULTS.mappings,
    showValues: o?.showValues ?? STATE_DEFAULTS.showValues,
    rowHeight: o?.rowHeight ?? STATE_DEFAULTS.rowHeight,
    perPage: o?.perPage ?? STATE_DEFAULTS.perPage,
  };
}
