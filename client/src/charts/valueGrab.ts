/**
 * The values of the chart tooltip on screen, as plain text (`C`, `ValueGrabDialog`). A tooltip
 * offers what it shows while it shows (`useValueGrab`); the last one to do so is the one the user
 * points at. Nothing is computed until the key is pressed.
 */
import { useEffect } from 'react';
import { csvCell } from '../data/csv';

export interface GrabRow {
  readonly name: string;
  /** The stored value, in full; not finite = none. */
  readonly value: number;
  /** The value as the tooltip shows it, with its unit. */
  readonly shown: string;
  /** What `value` is counted in; absent or '' = a number. */
  readonly unit?: string;
  /** A series' labels, whole, in the tooltip's order; absent for a row without any. */
  readonly labels?: readonly (readonly [name: string, value: string])[];
  /** What `name` says beside `labels`: a query's letter, how much earlier, the legend's name. */
  readonly own?: string;
  /** A sum of other rows, which is no series. */
  readonly isTotal?: true;
}

export interface Grab {
  /** The chart's title; '' when the tooltip does not know it. */
  readonly title: string;
  /** The instant of the values; null for a mark without one. */
  readonly tMs: number | null;
  readonly timeZone: string;
  readonly rows: readonly GrabRow[];
  /** What the tooltip says beside or instead of rows, a line each. */
  readonly lines: readonly string[];
}

export type GrabFormat = 'json' | 'text' | 'csv';

let current: (() => Grab) | null = null;

/** The values on screen now; null while no tooltip shows. */
export function currentGrab(): Grab | null {
  return current?.() ?? null;
}

/** Offers `get` while it is given: a tooltip passes null while it is hidden. */
export function useValueGrab(get: (() => Grab) | null): void {
  useEffect(() => {
    if (get === null) return undefined;
    current = get;
    return () => {
      if (current === get) current = null;
    };
  });
}

/** What has the focus, also inside a shadow root (the query editor). */
export function focused(): Element | null {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/** Some text is selected, so Ctrl+C is about that. */
export function hasSelectedText(): boolean {
  const el = focused();
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return el.selectionStart !== el.selectionEnd;
  }
  const root = el?.getRootNode();
  // Chromium has a selection for each shadow root; elsewhere it is the document's.
  const own =
    root instanceof ShadowRoot && 'getSelection' in root
      ? (root as unknown as Document).getSelection()
      : document.getSelection();
  return own !== null && own.toString() !== '';
}

/** The value in full; empty when there is none. */
const raw = (v: number): string => (Number.isFinite(v) ? String(v) : '');

/** `2026-12-22 14:05:10.000 +01:00`: the wall clock in `tz` with its offset, so it reads and parses. */
export function grabTime(ms: number, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).formatToParts(ms);
  const p = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((x) => x.type === type)?.value ?? '';
  const offset = p('timeZoneName').replace('GMT', '').replace('\u2212', '-');
  return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}:${p('second')}.${p('fractionalSecond')} ${offset === '' ? '+00:00' : offset}`;
}

type Row = readonly string[];
const widthOf = (s: string): number => Array.from(s).length;

/** Columns padded with spaces, those in `right` to the right; a line break in a cell as `\n`. */
function columns(cells: readonly Row[], right: ReadonlySet<number>): string[] {
  const rows = cells.map((r) =>
    r.map((s) => s.replace(/[\n\r]/g, (c) => (c === '\n' ? '\\n' : '\\r'))),
  );
  const widths = (rows[0] ?? []).map((_, c) =>
    rows.reduce((w, r) => Math.max(w, widthOf(r[c] ?? '')), 0),
  );
  return rows.map((r) =>
    r
      .map((s, c) => {
        const pad = ' '.repeat(Math.max(0, (widths[c] ?? 0) - widthOf(s)));
        return right.has(c) ? pad + s : s + pad;
      })
      .join('  ')
      .trimEnd(),
  );
}
const pairs = (rows: readonly Row[]): string[] => columns(rows, new Set());

/** The name to say beside the labels; a row without labels has only its name. */
const ownName = (r: GrabRow): string => (r.labels === undefined ? r.name : (r.own ?? ''));

/** The letters in a line of the window at its widest. */
export const LINE_MAX = 88;

/** What the text calls its own: a label of such a name says that it is one. */
const OWN = new Set(['series', 'value', 'shown', 'total']);
const labelHead = (n: string): string => (OWN.has(n) ? `${n} (label)` : n);

/** `table`, or where a line of it is longer than `across`, `body` as a block a row under `head`'s names. */
function tableOrBlocks(
  table: string[],
  head: Row,
  body: readonly Row[],
  across: number,
): string[][] {
  if (table.every((l) => widthOf(l) <= across)) return [table];
  return body.map((b) => pairs(head.flatMap((h, c) => (b[c] ? [[h, b[c]]] : []))));
}

/** Several series: what all share once, then a table of what tells them apart, or a block for each. */
function severalText(rows: readonly GrabRow[], across: number): string[][] {
  const maps = rows.map((r) => new Map(r.labels));
  const labelled = maps.filter((m) => m.size > 0);
  const names = [...new Set(rows.flatMap((r) => (r.labels ?? []).map(([n]) => n)))];
  const isShared = (n: string): boolean =>
    labelled.length > 1 && labelled.every((m) => m.get(n) === labelled[0]?.get(n));
  const shared = names.filter(isShared);
  const differ = names.filter((n) => !isShared(n));
  const hasNames = rows.some((r) => ownName(r) !== '');
  const head = [...(hasNames ? ['series'] : []), ...differ.map(labelHead), 'value', 'shown'];
  const body = rows.map((r, i) => [
    ...(hasNames ? [ownName(r)] : []),
    ...differ.map((n) => maps[i]?.get(n) ?? ''),
    raw(r.value),
    r.shown,
  ]);
  const table = columns([head, ...body], new Set([head.length - 2, head.length - 1]));
  const once = pairs(shared.map((n) => [labelHead(n), labelled[0]?.get(n) ?? '']));
  return [once, ...tableOrBlocks(table, head, body, across)];
}

function totalsText(rows: readonly GrabRow[], across: number): string[][] {
  const body = rows.map((r) => [r.name, raw(r.value), r.shown]);
  return tableOrBlocks(columns(body, new Set([1, 2])), ['total', 'value', 'shown'], body, across);
}

/** One series: a line for each thing said of it. */
function oneText(r: GrabRow): string[][] {
  const name = ownName(r);
  const lines = pairs([
    ...(name === '' ? [] : [['series', name]]),
    ...(raw(r.value) === '' ? [] : [['value', raw(r.value)]]),
    ['shown', r.shown],
    ...(r.labels ?? []).map(([n, v]) => [labelHead(n), v]),
  ]);
  const at = lines.length - (r.labels?.length ?? 0);
  return [lines.slice(0, at), lines.slice(at)];
}

/** An object, a member a line, in the order given: as an object's own, names like `7` would come first. */
function object(members: readonly (readonly [string, string])[], pad: string): string {
  const inner = members.map(([k, v]) => `${pad}  ${JSON.stringify(k)}: ${v}`);
  return `{\n${inner.join(',\n')}\n${pad}}`;
}
function array(items: readonly string[], pad: string): string {
  return `[\n${items.map((x) => `${pad}  ${x}`).join(',\n')}\n${pad}]`;
}

/** JSON has no infinities: they are told by their names; no value is null. */
const jsonNumber = (v: number): string =>
  Number.isFinite(v) || Number.isNaN(v) ? JSON.stringify(v) : v > 0 ? '"+Inf"' : '"-Inf"';

function rowMembers(r: GrabRow, pad: string): (readonly [string, string])[] {
  const name = ownName(r);
  const labels = (r.labels ?? []).map(([k, v]) => [k, JSON.stringify(v)] as const);
  return [
    ...(name === ''
      ? []
      : [[r.isTotal === true ? 'name' : 'series', JSON.stringify(name)] as const]),
    ['value', jsonNumber(r.value)],
    ...(r.unit ? [['unit', JSON.stringify(r.unit)] as const] : []),
    ...(labels.length === 0 ? [] : [['labels', object(labels, `${pad}  `)] as const]),
  ];
}

/** The series, and the sums of them, which a reader that adds the series up must not count. */
const split = (g: Grab): { series: GrabRow[]; totals: GrabRow[] } => ({
  series: g.rows.filter((r) => r.isTotal !== true),
  totals: g.rows.filter((r) => r.isTotal === true),
});

function grabJson(g: Grab): string {
  const { series, totals } = split(g);
  const [one] = series;
  const list = (rows: readonly GrabRow[]): string =>
    array(
      rows.map((r) => object(rowMembers(r, '    '), '    ')),
      '  ',
    );
  const time = g.tMs === null ? [] : [['time', JSON.stringify(isoTime(g.tMs))] as const];
  const lines = g.lines.map((l) => JSON.stringify(l));
  return object(
    [
      ...time,
      ...(series.length === 1 && one !== undefined
        ? rowMembers(one, '')
        : [['series', list(series)] as const]),
      ...(totals.length === 0 ? [] : [['totals', list(totals)] as const]),
      ...(lines.length === 0 ? [] : [['notes', array(lines, '  ')] as const]),
    ],
    '',
  );
}

const isoTime = (ms: number): string => new Date(ms).toISOString();

/**
 * `g` as JSON, as text under its title and time, or as CSV; JSON and CSV have the time in
 * ISO 8601 (UTC). Without rows it is its lines, whatever the format. Text is a table where that
 * is no wider than `across` letters.
 */
export function grabText(g: Grab, format: GrabFormat, across = LINE_MAX): string {
  const [one] = g.rows;
  if (format === 'json' && one !== undefined) return grabJson(g);
  if (format === 'csv' && one !== undefined) {
    const at = g.tMs === null ? null : isoTime(g.tMs);
    const head = [...(at === null ? [] : ['time']), 'series', 'value', 'shown'];
    const body = g.rows.map((r) => [
      ...(at === null ? [] : [at]),
      csvCell(r.name),
      raw(r.value),
      csvCell(r.shown),
    ]);
    return [head, ...body].map((r) => r.join(',')).join('\n');
  }
  const head = [g.title, g.tMs === null ? '' : grabTime(g.tMs, g.timeZone)].filter((s) => s !== '');
  const { series, totals } = split(g);
  const [first] = series;
  const values =
    first === undefined ? [] : series.length === 1 ? oneText(first) : severalText(series, across);
  return [head, ...values, ...totalsText(totals, across), g.lines]
    .filter((b) => b.length > 0)
    .map((b) => b.join('\n'))
    .join('\n\n');
}

const FORMAT_KEY = 'pulsus-dash.grabFormat';

/** The format chosen last; JSON at first. */
export function keptFormat(): GrabFormat {
  try {
    const f = localStorage.getItem(FORMAT_KEY);
    return f === 'text' || f === 'csv' ? f : 'json';
  } catch {
    return 'json';
  }
}

export function keepFormat(f: GrabFormat): void {
  try {
    localStorage.setItem(FORMAT_KEY, f);
  } catch {
    // Blocked: it is JSON again after a reload.
  }
}
