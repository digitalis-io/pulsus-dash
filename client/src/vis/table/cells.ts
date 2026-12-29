/**
 * What a table cell shows (T22-025, VIZ-040; #414): a pure description, `CellContent`, that every
 * renderer draws the same way. The DOM grid (`charts/table/cells.tsx`) renders it as React; the
 * GPU text grid (#419) as M8 text and M9 glyphs; the chart cells of #416 add their own kinds. This
 * part has `auto`, `colorText`, `colorBackground`, `state` and `link`; a stored type of a later part shows as `auto`
 * until it lands. No cell executes markup (T02-019): text is text, and a link's URL is built by
 * substitution with each value URL-encoded, kept only when it is http(s) or relative.
 */
import type { State } from '../../data/frames';
import type { VisOptions } from '../../api/types';
import { formatLogTime, formatValue } from '../../i18n/format';
import { formatField, mappedText } from '../fieldFormat';
import { numberBeside } from '../mappedLooks';
import { t } from '../../i18n/t';
import type { FieldMapping, TimeWindow } from '../../engine/api';
import {
  cellLook,
  cellNumber,
  cellState,
  cellText,
  type TableField,
  type TableModel,
} from './model';

export type CellOption = NonNullable<NonNullable<VisOptions['columns']>[number]['cell']>;
export type CellType = CellOption['type'];
export type Align = 'left' | 'right' | 'center';

/** The cell types this part draws; any other stored type draws as `auto` (#416, #417). */
export const DRAWN_CELLS: ReadonlySet<CellType> = new Set<CellType>([
  'auto',
  'colorText',
  'colorBackground',
  'state',
  'link',
]);

/** A `colorBackground` fill (T22-025): the state, and `basic` (its colour) or `gradient` (the ramp). */
export interface CellTint {
  readonly state: State;
  readonly mode: 'basic' | 'gradient';
}

export type CellContent =
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly align: Align;
      /** Tabular digits (numbers and times). */
      readonly numeric: boolean;
      /** `colorText`: the text in the state colour with the glyph; null for plain text. */
      readonly state: State | null;
      /** 0..7: the series colour that a value mapping gives the text (T28-005); null for none. */
      readonly colourIndex: number | null;
      /** `colorBackground` (T22-025): the cell's fill; null for none. */
      readonly tint: CellTint | null;
    }
  | { readonly kind: 'state'; readonly state: State | null; readonly align: Align }
  | {
      readonly kind: 'link';
      readonly text: string;
      /** Null when the built URL is refused (not http(s) or relative): plain text. */
      readonly href: string | null;
      readonly align: Align;
    };

export interface CellContext {
  readonly timeZone: string;
  readonly window: TimeWindow | null;
}

/** `YYYY-MM-DD HH:mm:ss` in `tz` (T22-025 `auto` time). */
export function tableTime(ms: number, tz: string): string {
  return formatLogTime(ms, tz).slice(0, 19);
}

/** The moments whose year has four digits in every zone: a number outside them is no date to read. */
const FIRST_MS = Date.parse('1000-01-02T00:00:00Z');
const LAST_MS = Date.parse('9999-12-30T00:00:00Z');

/** A number that is a time (board spec v36), in the zone; the plain number when it is out of reach. */
function dateText(v: number, base: 'ms' | 's', tz: string): string {
  const ms = base === 's' ? v * 1000 : v;
  return ms >= FIRST_MS && ms <= LAST_MS ? tableTime(ms, tz) : formatValue(v, { kind: 'plain' });
}

/**
 * A cell's text as shown: what a value mapping says (T28-005), else a number in its column's format, a time in the zone, a string as it is; the
 * column's no-value text in an empty cell.
 */
export function displayText(m: TableModel, f: TableField, row: number, tz: string): string {
  const none = f.format?.noValue ?? '';
  if (f.type === 'number') {
    const v = cellNumber(m, f.id, row);
    if (Number.isNaN(v)) return none;
    if (f.format === undefined) return formatValue(v, f.unit ?? { kind: 'none' });
    if (f.format.date === null) return formatField(v, f.format);
    return mappedText(v, f.format) ?? dateText(v, f.format.date, tz);
  }
  if (f.type === 'time') {
    const v = cellNumber(m, f.id, row);
    return Number.isNaN(v) ? none : tableTime(v, tz);
  }
  const mapped = m.texts?.get(f.id)?.[m.str.get(f.id)?.[row] ?? 0];
  return (mapped ?? cellText(m, f.id, row)) || none;
}

/** What stands after a mapped number in the Inspector, `· 0`, or its date; null without a mapped text. */
export function besideText(f: TableField, v: number, tz: string): string | null {
  if (f.type !== 'number' || f.format === undefined) return null;
  const { date } = f.format;
  if (date === null) return numberBeside(v, f.format);
  return mappedText(v, f.format) === null ? null : `· ${dateText(v, date, tz)}`;
}

/** The inferred alignment: numbers and times right, strings left (an explicit `align` wins). */
export function alignOf(f: TableField, align: 'auto' | Align = 'auto'): Align {
  if (align !== 'auto') return align;
  return f.type === 'number' || f.type === 'time' ? 'right' : 'left';
}

// eslint-disable-next-line no-control-regex -- a URL with a control character is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;

/**
 * The URL of a link template (T22-025): `${__value}` (the shown text), `${__value.raw}` (the raw
 * value), `${<field>}` (another cell of the row), `${__from}`, `${__to}` (ms), each URL-encoded;
 * an unknown name is empty. Null unless the result is http(s) or relative: another scheme
 * (`javascript:`), a network path (`//host`) or a control character is refused.
 */
export function linkHref(
  template: string,
  vars: (name: string) => string | undefined,
): string | null {
  const url = template
    .replace(/\$\{([^}]*)\}/g, (_w, name: string) => encodeURIComponent(vars(name) ?? ''))
    .trim();
  if (url === '' || CONTROL.test(url) || url.startsWith('//') || url.startsWith('\\')) return null;
  const scheme = SCHEME.exec(url)?.[1];
  if (scheme !== undefined && !/^https?$/i.test(scheme)) return null;
  return url;
}

/** A label template: as `linkHref`'s substitution, not encoded. */
function labelText(template: string, vars: (name: string) => string | undefined): string {
  return template.replace(/\$\{([^}]*)\}/g, (_w, name: string) => vars(name) ?? '');
}

/** The fill of a `colorBackground` cell in `state` (T22-025); null without a state. */
export function tintOf(cell: CellOption | null, state: State | null): CellTint | null {
  if (state === null) return null;
  return { state, mode: cell?.mode === 'gradient' ? 'gradient' : 'basic' };
}

/**
 * The row fill of row `row` (T22-025 `colorBackground` with `row`): the first shown column whose
 * cell colours its row, by that cell's state; null when none does or it has no state.
 */
export function rowTint(
  m: TableModel,
  columns: readonly { readonly field: TableField; readonly cell: CellOption | null }[],
  row: number,
): CellTint | null {
  for (const c of columns) {
    if (c.cell?.type !== 'colorBackground' || c.cell.row !== true) continue;
    const t = tintOf(c.cell, cellState(m, c.field.id, row));
    if (t !== null) return t;
  }
  return null;
}

/** What cell (`field`, `row`) shows with `cell` (absent: `auto`). */
export function cellContent(
  m: TableModel,
  f: TableField,
  row: number,
  cell: CellOption | null,
  align: 'auto' | Align,
  ctx: CellContext,
): CellContent {
  const type: CellType = cell !== null && DRAWN_CELLS.has(cell.type) ? cell.type : 'auto';
  const text = displayText(m, f, row, ctx.timeZone);
  const a = alignOf(f, align);
  const numeric = f.type === 'number' || f.type === 'time';
  const look = cellLook(m, f.id, row);
  const colourIndex = typeof look === 'number' ? look : null;
  const plain = { kind: 'text', text, align: a, numeric, colourIndex } as const;
  switch (type) {
    case 'state': {
      const state = cellState(m, f.id, row);
      const at = align === 'auto' ? 'left' : a;
      // A mapped colour in place of the state: its text with the swatch, or the cell would read as no data.
      if (state === null && colourIndex !== null) return { ...plain, align: at, state, tint: null };
      return { kind: 'state', state, align: at };
    }
    case 'colorText':
      return { ...plain, state: cellState(m, f.id, row), tint: null };
    case 'colorBackground': {
      const state = cellState(m, f.id, row);
      return { ...plain, state, tint: tintOf(cell, state) };
    }
    case 'link': {
      const vars = (name: string): string | undefined => {
        if (name === '__value') return text;
        if (name === '__value.raw') return cellText(m, f.id, row);
        if (name === '__from') return ctx.window === null ? undefined : String(ctx.window.fromMs);
        if (name === '__to') return ctx.window === null ? undefined : String(ctx.window.toMs);
        return m.fields.some((x) => x.id === name) ? cellText(m, name, row) : undefined;
      };
      // A no-value text is no value to link to.
      const missing = text !== '' && cellText(m, f.id, row) === '';
      const href = missing ? null : linkHref(cell?.url ?? '', vars);
      const label = cell?.label === undefined ? text : labelText(cell.label, vars);
      return { kind: 'link', text: label, href, align: a };
    }
    default:
      // A state or a colour that a mapping chose shows, as `colorText` has it; one by thresholds asks for that type.
      return { ...plain, state: look === 'state' ? cellState(m, f.id, row) : null, tint: null };
  }
}

/** The text a cell copies and exports (`Copy as TSV`, `Export CSV`): the raw value. */
export function rawText(m: TableModel, f: TableField, row: number, tz: string): string {
  if (f.type === 'time') {
    const v = cellNumber(m, f.id, row);
    return Number.isNaN(v) ? '' : tableTime(v, tz);
  }
  return cellText(m, f.id, row);
}

/**
 * `Needs thresholds` when `type` shows states and the column can have none: neither by the panel's thresholds nor by its
 * `mappings` (T28-005). A series colour is something to show in a coloured cell, but no state for a State one.
 */
export function cellNote(
  type: CellType,
  thresholds: boolean,
  mappings: readonly FieldMapping[] = [],
): string | null {
  if (type !== 'colorText' && type !== 'state' && type !== 'colorBackground') return null;
  const shows = mappings.some(({ colour: c }) =>
    type === 'state' ? c?.role === 'state' : c !== undefined,
  );
  return thresholds || shows ? null : t('table.cell.needsThresholds');
}
