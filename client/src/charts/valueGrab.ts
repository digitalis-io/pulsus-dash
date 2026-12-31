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

export type GrabFormat = 'text' | 'csv';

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

/** Columns padded with spaces, the first to the left and the others to the right. */
function columns(rows: readonly (readonly string[])[]): string[] {
  const width = (c: number): number =>
    rows.reduce((w, r) => Math.max(w, Array.from(r[c] ?? '').length), 0);
  const widths = (rows[0] ?? []).map((_, c) => width(c));
  const pad = (s: string, w: number): string => ' '.repeat(Math.max(0, w - Array.from(s).length));
  return rows.map((r) =>
    r
      .map((s, c) => (c === 0 ? s + pad(s, widths[c] ?? 0) : pad(s, widths[c] ?? 0) + s))
      .join('  ')
      .trimEnd(),
  );
}

/** `g` as an aligned table under its title and time, or as CSV with the time in ISO 8601 (UTC). */
export function grabText(g: Grab, format: GrabFormat): string {
  if (format === 'csv' && g.rows.length > 0) {
    const at = g.tMs === null ? null : new Date(g.tMs).toISOString();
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
  const table =
    g.rows.length === 0
      ? []
      : columns([
          ['series', 'value', 'shown'],
          ...g.rows.map((r) => [r.name, raw(r.value), r.shown]),
        ]);
  return [head, table, g.lines]
    .filter((b) => b.length > 0)
    .map((b) => b.join('\n'))
    .join('\n\n');
}
