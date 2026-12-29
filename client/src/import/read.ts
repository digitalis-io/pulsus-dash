/**
 * Reading a source board's file (#888; PRN-013, T18-013): text that anybody may have written, in any age of the
 * format, into one `SourceBoard`. The limits are checked before the text is parsed. The nested form (elements
 * with a layout) is rewritten as the classic one, so that the rest of the converter knows one shape.
 */
import { canonical, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { safeLink, scrub, scrubAll } from './links';
import { note, type Note } from './report';

export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_DEPTH = 64;
export const MAX_SOURCE_PANELS = 1000;
/** A board holds 32; what these use of each other is looked up for every one. */
export const MAX_SOURCE_VARIABLES = 500;

/** A panel as the classic form has it, wherever it came from. Its grid has 24 columns. */
export interface SourcePanel {
  readonly raw: Rec;
  /** Its pointer in the file. */
  readonly at: string;
  readonly id: string;
  readonly grid: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** The variable it is repeated for, else ''. */
  readonly repeat: string;
}

/** The panels above the first row (title null), or a row with its panels. */
export interface SourceGroup {
  readonly title: string | null;
  readonly collapsed: boolean;
  readonly repeat: string;
  readonly at: string;
  readonly panels: readonly SourcePanel[];
}

export interface SourceVariable {
  readonly raw: Rec;
  readonly at: string;
}

export interface SourceAnnotation {
  readonly title: string;
  readonly datasource: unknown;
  /** The text of its query, as it is in the file: nobody may show it before its language is known. */
  readonly query: string;
}

export interface SourceBoard {
  readonly title: string;
  readonly tags: readonly unknown[];
  readonly from: string;
  readonly to: string;
  readonly refresh: string;
  /** The version of the format that it was saved in; null where the file doesn't say. */
  readonly schema: number | null;
  readonly timeZone: string;
  readonly variables: readonly SourceVariable[];
  readonly groups: readonly SourceGroup[];
  /** Links and annotation queries, by title and target. */
  readonly links: readonly { readonly title: string; readonly target: string }[];
  readonly annotations: readonly SourceAnnotation[];
  /** Other settings of the board that say something. */
  readonly settings: readonly string[];
  readonly notes: readonly Note[];
}

export type ReadResult =
  | {
      readonly ok: true;
      readonly board: SourceBoard;
      readonly key: string;
      readonly hash: string;
      readonly folder: readonly string[];
    }
  | { readonly ok: false; readonly code: 'tooLarge' | 'tooDeep' | 'notJson' | 'notADashboard' };

/** Whether brackets nest deeper than `max`: one pass over the text, its strings skipped. */
export function deeperThan(s: string, max: number): boolean {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (quoted) {
      if (c === 0x5c) i++;
      else if (c === 0x22) quoted = false;
    } else if (c === 0x22) quoted = true;
    else if (c === 0x5b || c === 0x7b) {
      depth += 1;
      if (depth > max) return true;
    } else if (c === 0x5d || c === 0x7d) depth -= 1;
  }
  return false;
}

/** A grid place of the source: whole numbers in its 24 columns. */
function place(g: unknown, y: number): SourcePanel['grid'] {
  const n = (k: string, d: number, lo: number, hi: number): number =>
    Math.min(Math.max(Math.round(number(g, k) ?? d), lo), hi);
  const w = n('w', 12, 1, 24);
  return {
    x: Math.min(n('x', 0, 0, 23), 24 - w),
    y: n('y', y, 0, 100_000),
    w,
    h: n('h', 8, 1, 1000),
  };
}

const idOf = (raw: Rec, n: number): string => {
  const id = own(raw, 'id');
  if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) return String(id);
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,30}$/.test(id) ? id : `n${String(n)}`;
};

/** What reading collects: the notes, and how many panels so far. */
class Reading {
  readonly notes: Note[] = [];
  panels = 0;

  wrong(at: string, member: string): void {
    this.notes.push(note('memberType', at, { member }));
  }

  panel(raw: unknown, at: string, grid: SourcePanel['grid']): SourcePanel | null {
    if (!isRec(raw)) {
      this.wrong(at, 'panel');
      return null;
    }
    // A copy that the source saved of a repeated panel: the original stands for all of them.
    const copyOf = own(raw, 'repeatPanelId');
    if ((typeof copyOf === 'number' || typeof copyOf === 'string') && text(raw, 'repeat') === '') {
      this.notes.push(
        note('repeatCopy', at, { id: idOf(raw, 0), title: line(text(raw, 'title'), 200) }),
      );
      return null;
    }
    this.panels += 1;
    if (this.panels > MAX_SOURCE_PANELS) return null;
    return { raw, at, id: idOf(raw, this.panels), grid, repeat: text(raw, 'repeat') };
  }
}

/** Current files: panels with places, where a row panel starts a group. */
function classicGroups(r: Reading, board: Rec, base: string): SourceGroup[] {
  const groups: { -readonly [K in keyof SourceGroup]: SourceGroup[K] }[] = [
    { title: null, collapsed: false, repeat: '', at: base, panels: [] },
  ];
  const items = list(board, 'panels')
    .map((raw, i) => ({ raw, at: `${base}/panels/${String(i)}`, i }))
    .map((x) => ({ ...x, grid: place(own(x.raw, 'gridPos'), x.i * 8) }));
  // The rows' order is the places', not the list's.
  items.sort((a, b) => a.grid.y - b.grid.y || a.grid.x - b.grid.x || a.i - b.i);
  for (const { raw, at, grid } of items) {
    if (text(raw, 'type') !== 'row') {
      const p = r.panel(raw, at, grid);
      const last = groups[groups.length - 1];
      if (p !== null && last !== undefined) last.panels = [...last.panels, p];
      continue;
    }
    if (own(raw, 'repeatPanelId') !== undefined && text(raw, 'repeat') === '') {
      // A copy of a repeated row; the panels that follow it are copies too, and are left out by themselves.
      const id = idOf(rec({ raw }, 'raw'), 0);
      r.notes.push(note('repeatCopy', at, { id, title: line(text(raw, 'title'), 200) }));
      continue;
    }
    const inner = list(raw, 'panels').flatMap((p, k) => {
      const got = r.panel(p, `${at}/panels/${String(k)}`, place(own(p, 'gridPos'), grid.y + 1));
      return got === null ? [] : [got];
    });
    groups.push({
      title: text(raw, 'title'),
      collapsed: own(raw, 'collapsed') === true || own(raw, 'collapse') === true,
      repeat: text(raw, 'repeat'),
      at,
      panels: inner,
    });
  }
  return groups;
}

/** A row's height in the oldest files, `250px` or a number of px, as rows of the source's grid. */
function oldHeight(v: unknown): number {
  const px = typeof v === 'number' ? v : Number.parseFloat(typeof v === 'string' ? v : '');
  return Math.min(Math.max(Math.ceil((Number.isFinite(px) ? px : 250) / 38), 3), 100);
}

/** The oldest files: rows of panels with a span of 12 columns. */
function oldGroups(r: Reading, board: Rec, base: string): SourceGroup[] {
  const rows = list(board, 'rows');
  // As in the source: when any row shows its title, each row is one; when none does, there are only their panels.
  const titled = rows.some(
    (row) =>
      own(row, 'showTitle') === true || own(row, 'collapse') === true || text(row, 'repeat') !== '',
  );
  const groups: { -readonly [K in keyof SourceGroup]: SourceGroup[K] }[] = [
    { title: null, collapsed: false, repeat: '', at: base, panels: [] },
  ];
  let y = 0;
  rows.forEach((row, i) => {
    const at = `${base}/rows/${String(i)}`;
    if (!isRec(row)) {
      r.wrong(at, 'row');
      return;
    }
    if (typeof own(row, 'repeatRowId') === 'number' && text(row, 'repeat') === '') {
      r.notes.push(
        note('repeatCopy', at, {
          id: String(number(row, 'repeatRowId')),
          title: line(text(row, 'title'), 200),
        }),
      );
      return;
    }
    if (titled) {
      groups.push({
        title: text(row, 'title'),
        collapsed: own(row, 'collapse') === true || own(row, 'collapsed') === true,
        repeat: text(row, 'repeat'),
        at,
        panels: [],
      });
      y = 0;
    }
    const h = oldHeight(own(row, 'height'));
    let x = 0;
    let deepest = h;
    let top = y;
    list(row, 'panels').forEach((p, k) => {
      const w = Math.min(Math.max(Math.round((number(p, 'span') ?? 12) * 2), 1), 24);
      const own1 = own(p, 'height') === undefined ? h : oldHeight(own(p, 'height'));
      if (x + w > 24) {
        x = 0;
        top += deepest;
        deepest = own1;
      }
      deepest = Math.max(deepest, own1);
      const got = r.panel(p, `${at}/panels/${String(k)}`, { x, y: top, w, h: own1 });
      const last = groups[groups.length - 1];
      if (got !== null && last !== undefined) last.panels = [...last.panels, got];
      x += w;
    });
    y = top + deepest;
  });
  return groups;
}

/** The kind of a nested query or panel: `group` in the current form, `kind` in the one before it. */
function groupOf(o: unknown, generic: string): string {
  const k = text(o, 'kind');
  return k === generic || k === '' ? text(o, 'group') : k;
}

/** An element of the nested form as a classic panel. */
function elementPanel(el: unknown): Rec {
  const s = rec(el, 'spec');
  if (text(el, 'kind') === 'LibraryPanel') {
    return { id: own(s, 'id'), title: text(s, 'title'), libraryPanel: rec(s, 'libraryPanel') };
  }
  const data = rec(s, 'data', 'spec');
  const vis = rec(s, 'vizConfig');
  const timing = rec(data, 'queryOptions');
  return {
    id: own(s, 'id'),
    title: text(s, 'title'),
    description: text(s, 'description'),
    links: list(s, 'links'),
    type: groupOf(vis, 'VizConfig'),
    options: rec(vis, 'spec', 'options'),
    fieldConfig: rec(vis, 'spec', 'fieldConfig'),
    interval: text(timing, 'interval') || text(timing, 'minInterval'),
    maxDataPoints: own(timing, 'maxDataPoints') ?? null,
    timeFrom: own(timing, 'timeFrom') ?? null,
    timeShift: own(timing, 'timeShift') ?? null,
    targets: list(data, 'queries').map((q) => {
      const qs = rec(q, 'spec');
      const inner = rec(qs, 'query');
      const type = groupOf(inner, 'DataQuery');
      return {
        ...rec(inner, 'spec'),
        refId: text(qs, 'refId'),
        hide: own(qs, 'hidden') === true,
        datasource: {
          type,
          uid: text(inner, 'datasource', 'name') || text(qs, 'datasource', 'uid'),
        },
      };
    }),
    transformations: list(data, 'transformations').map((t) => {
      const ts = rec(t, 'spec');
      const id = text(ts, 'id') || groupOf(t, 'Transformation');
      return { id, disabled: own(ts, 'disabled') === true, options: rec(ts, 'options') };
    }),
  };
}

/** The most columns of an automatic layout. */
const AUTO_COLUMNS = 3;

/** The groups of a nested layout. A layout inside a row or a tab continues its parent's titles. */
function layoutGroups(
  r: Reading,
  elements: Rec,
  layout: unknown,
  at: string,
  into: Omit<SourceGroup, 'panels'>,
): SourceGroup[] {
  const kind = text(layout, 'kind');
  const s = rec(layout, 'spec');
  const element = (item: unknown, itemAt: string, grid: SourcePanel['grid']): SourcePanel[] => {
    const is = rec(item, 'spec');
    const name = text(is, 'element', 'name');
    const el = own(elements, name);
    if (el === undefined) {
      r.wrong(itemAt, `element ${line(name, 100)}`);
      return [];
    }
    const repeat = text(is, 'repeat', 'value') || text(is, 'repeat', 'spec', 'value');
    const p = r.panel(
      { ...elementPanel(el), ...(repeat === '' ? {} : { repeat }) },
      `/spec/elements/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`,
      grid,
    );
    return p === null ? [] : [p];
  };
  if (kind === 'RowsLayout' || kind === 'TabsLayout') {
    const key = kind === 'RowsLayout' ? 'rows' : 'tabs';
    if (key === 'tabs') r.notes.push(note('tabs', at));
    return list(s, key).flatMap((x, i) => {
      const xs = rec(x, 'spec');
      const title = text(xs, 'title');
      const inTitle = into.title ?? '';
      const next = {
        title: inTitle === '' ? title : `${inTitle} / ${title}`,
        collapsed: own(xs, 'collapse') === true,
        repeat: text(xs, 'repeat', 'value') || into.repeat,
        at: `${at}/spec/${key}/${String(i)}`,
      };
      return layoutGroups(r, elements, own(xs, 'layout'), `${next.at}/spec/layout`, next);
    });
  }
  const items = list(s, 'items');
  if (kind === 'AutoGridLayout' || kind === 'ResponsiveGridLayout') {
    const per = Math.min(
      Math.max(Math.round(number(s, 'maxColumnCount') ?? AUTO_COLUMNS), 1),
      AUTO_COLUMNS,
    );
    const w = 24 / per;
    return [
      {
        ...into,
        panels: items.flatMap((x, i) =>
          element(x, `${at}/spec/items/${String(i)}`, {
            x: (i % per) * w,
            y: Math.floor(i / per) * 9,
            w,
            h: 9,
          }),
        ),
      },
    ];
  }
  if (kind !== 'GridLayout') r.wrong(at, 'layout');
  const groups: { -readonly [K in keyof SourceGroup]: SourceGroup[K] }[] = [
    { ...into, panels: [] },
  ];
  items.forEach((x, i) => {
    const xs = rec(x, 'spec');
    const itemAt = `${at}/spec/items/${String(i)}`;
    if (text(x, 'kind') === 'GridLayoutRow') {
      // The first releases of the nested form had rows inside the grid.
      const title = text(xs, 'title');
      groups.push({
        title,
        collapsed: own(xs, 'collapsed') === true,
        repeat: text(xs, 'repeat', 'value'),
        at: itemAt,
        panels: list(xs, 'elements').flatMap((e, k) =>
          element(e, `${itemAt}/spec/elements/${String(k)}`, nestedPlace(e)),
        ),
      });
      return;
    }
    const last = groups[groups.length - 1];
    if (last !== undefined) last.panels = [...last.panels, ...element(x, itemAt, nestedPlace(x))];
  });
  return groups;
}

function nestedPlace(item: unknown): SourcePanel['grid'] {
  const s = rec(item, 'spec');
  return place({ x: own(s, 'x'), y: own(s, 'y'), w: own(s, 'width'), h: own(s, 'height') }, 0);
}

const VARIABLE_KINDS: Readonly<Record<string, string>> = {
  QueryVariable: 'query',
  CustomVariable: 'custom',
  TextVariable: 'textbox',
  ConstantVariable: 'constant',
  IntervalVariable: 'interval',
  DatasourceVariable: 'datasource',
  AdhocVariable: 'adhoc',
  GroupByVariable: 'groupby',
  SwitchVariable: 'switch',
};
const NESTED_HIDE: Readonly<Record<string, number>> = {
  hideLabel: 1,
  hideVariable: 2,
  inControlsMenu: 0,
};
const NESTED_SORT: Readonly<Record<string, number>> = {
  alphabeticalAsc: 1,
  alphabeticalDesc: 2,
  numericalAsc: 3,
  numericalDesc: 4,
  alphabeticalCaseInsensitiveAsc: 5,
  alphabeticalCaseInsensitiveDesc: 6,
  naturalAsc: 7,
  naturalDesc: 8,
};
const NESTED_REFRESH: Readonly<Record<string, number>> = {
  onDashboardLoad: 1,
  onTimeRangeChanged: 2,
};

/** A variable of the nested form as a classic one. */
function nestedVariable(v: unknown): Rec {
  const s = rec(v, 'spec');
  const kind = VARIABLE_KINDS[text(v, 'kind')] ?? text(v, 'kind');
  const query = own(s, 'query');
  const as = (t: Readonly<Record<string, number>>, k: string): number => t[text(s, k)] ?? 0;
  const out: Record<string, unknown> = {
    ...s,
    type: kind,
    hide: as(NESTED_HIDE, 'hide'),
    sort: as(NESTED_SORT, 'sort'),
    refresh: as(NESTED_REFRESH, 'refresh'),
  };
  if (kind === 'query' && isRec(query)) {
    out['datasource'] = {
      type: groupOf(query, 'DataQuery'),
      uid: text(query, 'datasource', 'name'),
    };
    const q = rec(query, 'spec');
    // The one-string form is kept in a member of its own.
    out['query'] =
      typeof own(q, '__legacyStringValue') === 'string' ? own(q, '__legacyStringValue') : q;
  }
  if (kind === 'datasource') out['query'] = text(s, 'pluginId');
  if (kind === 'adhoc') out['filters'] = list(s, 'filters');
  return out;
}

function titled(
  xs: readonly unknown[],
  target: (x: unknown) => string,
): { title: string; target: string }[] {
  return xs.filter(isRec).map((x) => ({
    title: line(text(x, 'title') || text(x, 'name') || text(x, 'type'), 200),
    target: line(target(x), 300),
  }));
}

/** The links of a board, without what gives access. */
function boardLinks(r: Reading, board: Rec, at: string): SourceBoard['links'] {
  const links = list(board, 'links');
  if (links.some((x) => safeLink(text(x, 'url')).secret || scrub(text(x, 'title')).secret))
    r.notes.push(note('linkCredentials', at));
  return titled(links, (x) => safeLink(text(x, 'url')).text || list(x, 'tags').join(', '));
}

/** Annotation queries but the built-in one, which every board has. */
function annotationsOf(xs: readonly unknown[]): SourceAnnotation[] {
  return xs
    .filter((x) => isRec(x) && own(x, 'builtIn') !== 1 && own(x, 'builtIn') !== true)
    .map((x) => ({
      title: line(text(x, 'title') || text(x, 'name') || text(x, 'type'), 200),
      // The nested form has it at the query.
      datasource: own(x, 'datasource') ?? {
        type: groupOf(rec(x, 'query'), 'DataQuery'),
        uid: text(x, 'query', 'datasource', 'name'),
      },
      query:
        text(x, 'expr') ||
        text(x, 'query') ||
        text(x, 'query', 'spec', 'expr') ||
        text(x, 'target', 'expr') ||
        text(x, 'rawQuery'),
    }));
}

/** Settings of a board that have no place here, when they are set. */
function settingsOf(b: Rec, time: Rec): string[] {
  const out: string[] = [];
  if ((number(b, 'graphTooltip') ?? 0) > 0) out.push('graphTooltip');
  const sync = text(b, 'cursorSync');
  if (sync !== '' && sync !== 'Off') out.push('cursorSync');
  if (own(b, 'liveNow') === true) out.push('liveNow');
  for (const k of ['weekStart', 'fiscalYearStartMonth', 'nowDelay']) {
    const v = own(time, k) ?? own(b, k);
    if ((typeof v === 'string' && v !== '' && v !== 'browser') || (typeof v === 'number' && v > 0))
      out.push(k);
  }
  return out;
}

/** The nested form: elements by name, and a layout that places them. */
function nestedBoard(r: Reading, s: Rec): SourceBoard {
  const time = rec(s, 'timeSettings');
  return {
    title: text(s, 'title'),
    tags: list(s, 'tags'),
    from: text(time, 'from'),
    to: text(time, 'to'),
    refresh: text(time, 'autoRefresh'),
    // This form is of releases that read an open end as open.
    schema: 42,
    timeZone: text(time, 'timezone'),
    variables: list(s, 'variables').map((v, i) => ({
      raw: nestedVariable(v),
      at: `/spec/variables/${String(i)}`,
    })),
    groups: layoutGroups(r, rec(s, 'elements'), own(s, 'layout'), '/spec/layout', {
      title: null,
      collapsed: false,
      repeat: '',
      at: '/spec',
    }),
    links: boardLinks(r, s, '/spec/links'),
    annotations: annotationsOf(list(s, 'annotations').map((a) => rec(a, 'spec'))),
    settings: settingsOf(s, time),
    notes: r.notes,
  };
}

function classicBoard(r: Reading, d: Rec, base: string): SourceBoard {
  for (const k of ['panels', 'rows', 'tags', 'links'] as const) {
    const v = own(d, k);
    if (v !== undefined && v !== null && !Array.isArray(v)) r.wrong(`${base}/${k}`, k);
  }
  if (own(d, 'time') !== undefined && !isRec(own(d, 'time'))) r.wrong(`${base}/time`, 'time');
  const groups =
    own(d, 'rows') !== undefined && list(d, 'panels').length === 0
      ? oldGroups(r, d, base)
      : classicGroups(r, d, base);
  const refresh = own(d, 'refresh');
  const when = (k: string): string => {
    const v = own(rec(d, 'time'), k);
    return typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
  };
  return {
    title: text(d, 'title'),
    tags: list(d, 'tags'),
    from: when('from'),
    to: when('to'),
    refresh: typeof refresh === 'string' ? refresh : '',
    schema: number(d, 'schemaVersion'),
    timeZone: text(d, 'timezone'),
    variables: list(d, 'templating', 'list').flatMap((raw, i) => {
      const at = `${base}/templating/list/${String(i)}`;
      if (isRec(raw)) return [{ raw, at }];
      r.wrong(at, 'variable');
      return [];
    }),
    groups,
    links: boardLinks(r, d, `${base}/links`),
    annotations: annotationsOf(list(d, 'annotations', 'list')),
    settings: settingsOf(d, rec(d, 'timepicker')),
    notes: r.notes,
  };
}

/** What changes with each save, or with who looked at it last: no part of a board's content. */
const TOP = new Set(['id', 'version', 'iteration']);
function volatile(path: readonly string[]): boolean {
  if (path.length === 1) return TOP.has(path[0] ?? '');
  const [a, b, , d, e] = path;
  if (path.length === 4 && a === 'templating' && b === 'list')
    return d === 'current' || d === 'options';
  return (
    path.length === 4 &&
    a === 'variables' &&
    path[2] === 'spec' &&
    (d === 'current' || d === 'options') &&
    e === undefined
  );
}

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

const classic = (o: unknown): boolean =>
  Array.isArray(own(o, 'panels')) ||
  Array.isArray(own(o, 'rows')) ||
  (isRec(o) && typeof own(o, 'schemaVersion') === 'number');
const nested = (o: unknown): boolean => isRec(own(o, 'elements')) && isRec(own(o, 'layout'));

/** The board object of a file and its pointer: bare, under `dashboard`, or under `spec`. */
function find(v: unknown): { board: Rec; at: string; nested: boolean } | null {
  for (const [o, base] of [
    [v, ''],
    [own(v, 'dashboard'), '/dashboard'],
  ] as const) {
    for (const [b, at] of [
      [own(o, 'spec'), `${base}/spec`],
      [o, base],
    ] as const) {
      if (!isRec(b)) continue;
      if (nested(b)) return { board: b, at, nested: true };
      if (classic(b)) return { board: b, at, nested: false };
    }
  }
  return null;
}

/** The board with at most `MAX_SOURCE_VARIABLES`, and its title and tags without credentials. */
function bounded(b: SourceBoard): SourceBoard {
  const over = b.variables.length - MAX_SOURCE_VARIABLES;
  const names = scrubAll({ title: b.title, tags: b.tags });
  const groups = b.groups.map((g) => {
    const title = scrubAll(g.title);
    return title.secret ? { ...g, title: title.value } : g;
  });
  const secret = names.secret || groups.some((g, i) => g !== b.groups[i]);
  return {
    ...b,
    ...names.value,
    groups,
    variables: b.variables.slice(0, MAX_SOURCE_VARIABLES),
    notes: [
      ...b.notes,
      ...(over > 0 ? [note('variablesCut', '', { count: over, max: MAX_SOURCE_VARIABLES })] : []),
      ...(secret ? [note('linkCredentials', '')] : []),
    ],
  };
}

/** Reads one file. Whatever it holds, it answers. */
export async function readSource(source: string): Promise<ReadResult> {
  const s = source.startsWith('\ufeff') ? source.slice(1) : source;
  if (s.length > MAX_FILE_BYTES || new TextEncoder().encode(s).length > MAX_FILE_BYTES) {
    return { ok: false, code: 'tooLarge' };
  }
  if (deeperThan(s, MAX_DEPTH)) return { ok: false, code: 'tooDeep' };
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    return { ok: false, code: 'notJson' };
  }
  const found = find(v);
  if (found === null) return { ok: false, code: 'notADashboard' };
  const r = new Reading();
  const board = found.nested ? nestedBoard(r, found.board) : classicBoard(r, found.board, found.at);
  if (r.panels > MAX_SOURCE_PANELS) return { ok: false, code: 'tooLarge' };
  const hash = await sha256(canonical(found.board, volatile));
  const holder = own(v, 'dashboard') !== undefined ? own(v, 'dashboard') : v;
  const uid = line(
    text(found.board, 'uid') || text(holder, 'metadata', 'name') || text(v, 'metadata', 'name'),
    190,
  );
  const folder = line(text(v, 'meta', 'folderTitle'), 100);
  return {
    ok: true,
    board: bounded(board),
    key: uid === '' ? `sha:${hash}` : `uid:${uid}`,
    hash,
    folder: folder === '' || folder === 'General' ? [] : [folder],
  };
}
