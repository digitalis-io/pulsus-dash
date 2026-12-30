/**
 * A source board as a board spec with its report (#888; PRN-013, SRF-025, T28-009, ADR-0091). Pure: what it needs to
 * know of the data are questions, which its caller asks the server (`variableQuestions`). It never throws, and
 * what it returns passes the board's own check: a member that doesn't is taken out, with a note.
 */
import type {
  BoardSpec,
  BoardVariable,
  DataPanelSpec,
  FieldError,
  GridPos,
  PanelSpec,
  SectionSpec,
} from '../api/types';
import {
  checkBoardSpec,
  isRfc3339Offset,
  MAX_BOARD_TAGS,
  MAX_PANELS,
  MAX_SECTIONS,
  TAG_PATTERN,
  TZ_NAME,
} from '../boards/spec';
import { referencedVariables } from '../boards/variableRefs';
import { MAX_VARIABLES } from '../boards/variablesSpec';
import { REFRESH_INTERVALS } from '../state/contextSearch';
import { line, list, own, text } from './json';
import { placeAll } from './layout';
import { endsOf } from './mappings';
import { convertPanel, titledPanel, type ConvertedPanel, type Draft } from './panels';
import { durationMs, titleText, type TitleVariables } from './queries';
import type { SourceBoard, SourcePanel } from './read';
import {
  makeReport,
  note,
  ordered,
  verdictOf,
  type ImportReport,
  type Note,
  type PanelReport,
  type VariableReport,
} from './report';
import { mayHoldSecret } from './links';
import { sourceLang, sourceType, sourceVariable, typeName, type SourceTypes } from './sources';
import { textKind } from './texts';
import {
  planVariables,
  type Answers,
  type Force,
  type Forced,
  type PlannedVariable,
  type VariablePlan,
  type VariableQuestion,
} from './variables';

export type { Answers, VariableQuestion } from './variables';

export { CONVERTER } from './report';

export interface ConvertedBoard {
  readonly spec: BoardSpec;
  readonly report: ImportReport;
}

/** The next values to ask the server for; none when `answers` has all that the conversion needs. */
export function variableQuestions(s: SourceBoard, answers: Answers): readonly VariableQuestion[] {
  return planVariables(s.variables, answers, new Map()).questions;
}

/** The plan with every question that has no answer taken as not asked. */
function settled(s: SourceBoard, answers: Answers, forced: Forced): VariablePlan {
  const all = new Map(answers);
  for (;;) {
    const plan = planVariables(s.variables, all, forced);
    if (plan.questions.length === 0) return plan;
    for (const q of plan.questions) all.set(q.name, null);
  }
}

/** One source panel and what became of it. */
interface Item {
  readonly source: SourcePanel;
  panel: ConvertedPanel;
  readonly ids: string[];
}
interface Group {
  readonly title: string | null;
  readonly collapsed: boolean;
  /** Its place in the source. */
  readonly at: string;
  readonly items: readonly Item[];
}

const idText = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 30);

/** Unique panel ids, by the source's. */
class Ids {
  private readonly used = new Set<string>();
  take(base: string): string {
    let id = base;
    for (let n = 2; this.used.has(id); n++) id = `${base}-${String(n)}`;
    this.used.add(id);
    return id;
  }
}

const count = (g: Group): number => g.items.reduce((n, i) => n + i.panel.drafts.length, 0);

/** Groups of at most `MAX_PANELS`, then boards of groups: a board holds 200 panels and 50 sections. */
function boards(groups: readonly Group[]): Group[][] {
  const small = groups.flatMap((g) => {
    if (count(g) <= MAX_PANELS) return [g];
    const out: Group[] = [];
    let items: Item[] = [];
    let n = 0;
    for (const i of g.items) {
      if (n + i.panel.drafts.length > MAX_PANELS) {
        out.push({ ...g, items });
        items = [];
        n = 0;
      }
      items.push(i);
      n += i.panel.drafts.length;
    }
    return [...out, { ...g, items }];
  });
  const out: Group[][] = [[]];
  let panels = 0;
  let sections = 0;
  for (const g of small) {
    const n = count(g);
    const s = g.title === null ? 0 : 1;
    if (panels + n > MAX_PANELS || sections + s > MAX_SECTIONS) {
      out.push([]);
      panels = 0;
      sections = 0;
    }
    out[out.length - 1]?.push(g);
    panels += n;
    sections += s;
  }
  return out;
}

const REFRESH_MS = REFRESH_INTERVALS.map((r) => ({ r, ms: durationMs(r) }));

function refreshOf(s: string, notes: Note[]): string | null {
  const ms = durationMs(s);
  if (s === '' || ms === null) return null;
  const next = REFRESH_MS.find((x) => x.ms !== null && x.ms >= ms);
  if (next?.ms !== ms) notes.push(note('boardRefresh', '', { from: s, to: next?.r ?? 'off' }));
  return next?.r ?? null;
}

interface Time {
  readonly time: string;
  readonly same: boolean;
}

/** A time of the source as ours; null when it has no equal here. As the end of a range `now/d` is the day's end. */
function timeOf(s: string, end: boolean): Time | null {
  const t = s.trim();
  if (/^\d{12,14}$/.test(t)) return { time: new Date(Number(t)).toISOString(), same: true };
  if (end && /^now(-\d+[dwMyQ])?\/(fQ|fy|[dwMyQ])$/.test(t)) return { time: 'now', same: false };
  if (/^now(\/d|-[1-9]\d{0,4}[smhdw])?$/.test(t) || isRfc3339Offset(t))
    return { time: t, same: true };
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) {
    const ms = Date.parse(t);
    return Number.isNaN(ms) ? null : { time: new Date(ms).toISOString(), same: false };
  }
  const near: Readonly<Record<string, string>> = {
    'now/w': 'now-7d',
    'now/M': 'now-30d',
    'now-1d/d': 'now-1d',
  };
  if (Object.hasOwn(near, t)) return { time: near[t] ?? 'now', same: false };
  const long = /^now-([1-9]\d?)([My])$/.exec(t);
  if (long !== null)
    return { time: `now-${String(Number(long[1]) * (long[2] === 'M' ? 30 : 365))}d`, same: false };
  return null;
}

/** Whether a range of ours can be empty: `now/d` is now at midnight, so only `now` is always after it. */
function empty(from: string, to: string): boolean {
  const ago = (t: string): number | null =>
    t === 'now' || t === 'now/d' ? 0 : t.startsWith('now-') ? durationMs(t.slice(4)) : null;
  const [a, b] = [ago(from), ago(to)];
  if (from === 'now/d' && to === 'now') return false;
  if (a !== null && b !== null) return a <= b;
  if (a !== null || b !== null) return b === null;
  return Date.parse(from) >= Date.parse(to);
}

function zoneOf(z: string, notes: Note[]): string | null {
  if (z === '' || z === 'browser') return null;
  if (z === 'utc') return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: z });
    if (TZ_NAME.test(z) && z.length <= 64) return z;
  } catch {
    // Not a zone: said below.
  }
  notes.push(note('boardZone', '', { zone: z }));
  return null;
}

function tagsOf(xs: readonly unknown[], notes: Note[]): string[] {
  const words = xs.filter((x): x is string => typeof x === 'string');
  const tags = [
    ...new Set(
      words.map((x) =>
        x
          .toLowerCase()
          .replace(/[^a-z0-9_.:/-]+/g, '-')
          .replace(/^[^a-z0-9]+/, '')
          .slice(0, 64),
      ),
    ),
  ].filter((x) => TAG_PATTERN.test(x));
  if (tags.length > MAX_BOARD_TAGS)
    notes.push(note('boardTags', '', { tags: tags.slice(MAX_BOARD_TAGS).join(', ') }));
  return tags.slice(0, MAX_BOARD_TAGS);
}

/** The query of an annotation as the report has it. None is ever run, so each is a foreign text. */
function annotated(x: SourceBoard['annotations'][number], types: SourceTypes): string {
  if (!mayHoldSecret(x.query)) return line(x.query, 300);
  return `(a query of the source type ${typeName(sourceType([x.datasource], types))}, left out)`;
}

/** The members of the board but its panels and variables. */
function head(
  s: SourceBoard,
  notes: Note[],
  types: SourceTypes,
): Omit<BoardSpec, 'panels' | 'sections'> {
  const title = line(s.title, 200) || 'Untitled';
  if (Array.from(s.title.trim()).length > 200) notes.push(note('titleCut', '', {}));
  const from = timeOf(s.from, false);
  const to = timeOf(s.to, true);
  const none = from === null || to === null || empty(from.time, to.time);
  const time = none ? { from: 'now-6h', to: 'now' } : { from: from.time, to: to.time };
  if ((s.from !== '' || s.to !== '') && (none || !from.same || !to.same)) {
    notes.push(
      note('boardTime', '', { from: `${s.from} – ${s.to}`, to: `${time.from} – ${time.to}` }),
    );
  }
  const refresh = refreshOf(s.refresh, notes);
  const timeZone = zoneOf(s.timeZone, notes);
  const tags = tagsOf(s.tags, notes);
  const named = (xs: SourceBoard['links']): string =>
    xs.map((x) => `${x.title}: ${x.target}`).join('; ');
  if (s.links.length > 0)
    notes.push(note('boardLinks', '', { links: named(s.links), count: s.links.length }));
  if (s.settings.length > 0) notes.push(note('boardSettings', '', { what: s.settings.join(', ') }));
  if (s.annotations.length > 0) {
    notes.push(
      note('boardAnnotations', '', {
        queries: s.annotations.map((x) => `${x.title}: ${annotated(x, types)}`).join('; '),
        count: s.annotations.length,
      }),
    );
  }
  return {
    title,
    ...(s.from === '' && s.to === '' ? {} : { time }),
    ...(refresh === null ? {} : { refresh: refresh as NonNullable<BoardSpec['refresh']> }),
    ...(timeZone === null ? {} : { timeZone }),
    ...(tags.length === 0 ? {} : { tags }),
  };
}

/** The minimum step and data intervals of a panel, which can follow a variable. */
function settingsOf(d: Draft): string[] {
  const { query, queries, minStep } = d as Pick<DataPanelSpec, 'query' | 'queries' | 'minStep'>;
  return [minStep, query?.dataInterval, ...(queries ?? []).map((q) => q.dataInterval)].filter(
    (x) => x !== undefined,
  );
}

function textsOf(d: Draft): string[] {
  const { query, queries } = d as Pick<DataPanelSpec, 'query' | 'queries'>;
  return queries?.map((q) => q.text) ?? (query === undefined ? [] : [query.text]);
}

/** The planned variables that some query names, by itself or through another variable. */
function usedVariables(plan: VariablePlan, items: readonly Item[]): Set<string> {
  const names = new Set(
    items.flatMap((i) =>
      i.panel.drafts.flatMap((d) => [...textsOf(d), ...settingsOf(d)].flatMap(referencedVariables)),
    ),
  );
  const used = new Set<string>();
  // A variable only uses those before it.
  for (const v of [...plan.variables].reverse()) {
    if (v.def === null || !names.has(v.def.name)) continue;
    used.add(v.source);
    for (const n of referencedVariables(v.def.query?.text ?? '')) names.add(n);
  }
  return used;
}

/** One board's groups and panels with the titles that they have beside its variables. */
function titled(
  groups: readonly Group[],
  v: TitleVariables,
): { readonly groups: readonly Group[]; readonly notes: readonly Note[] } {
  const notes: Note[] = [];
  const out = groups.map((g): Group => {
    for (const i of g.items) i.panel = titledPanel(i.panel, i.source.at, v);
    if (g.title === null) return g;
    const { text: title, left, filled } = titleText(g.title, v);
    if (left.length > 0) notes.push(note('titleVariable', g.at, { names: left.join(', ') }));
    // A panel has the notes of the variables it uses; a section has only this one.
    if (filled.length > 0) notes.push(note('sectionTitle', g.at, { names: filled.join(', ') }));
    return { ...g, title };
  });
  return { groups: out, notes };
}

/** A data source by its name, one that is chosen by a variable by what the variable has saved; '' for the default. */
function sourceName(ds: unknown, s: SourceBoard): string {
  const v = sourceVariable(ds);
  const name = (x: unknown): string => (typeof x === 'string' ? x : text(x, 'uid'));
  if (v === '') return name(ds);
  const chosen = s.variables.find((x) => text(x.raw, 'name') === v);
  return text(chosen?.raw, 'current', 'value') || `$${v}`;
}

/** The sources of metrics and of logs that a panel's queries read, by name. */
function readsOf(
  p: SourcePanel,
  s: SourceBoard,
  plan: VariablePlan,
): Record<'promql' | 'logql', Set<string>> {
  const out = { promql: new Set<string>(), logql: new Set<string>() };
  const whole = own(p.raw, 'datasource');
  for (const t of list(p.raw, 'targets')) {
    if (own(t, 'hide') === true || text(t, 'expr').trim() === '') continue;
    const ds = own(t, 'datasource') ?? whole;
    const lang = sourceLang([ds, whole], plan.sources);
    if (lang === 'promql' || lang === 'logql') out[lang].add(sourceName(ds, s));
    // Without a stated language a query is of either.
    else if (lang === null) {
      out.promql.add(sourceName(ds, s));
      out.logql.add(sourceName(ds, s));
    }
  }
  return out;
}

/** The source of metrics that most panels read, and how many there are. */
function mainSource(reads: readonly ReadonlySet<string>[]): { name: string; count: number } {
  const n = new Map<string, number>();
  for (const r of reads) for (const name of r) n.set(name, (n.get(name) ?? 0) + 1);
  const best = [...n].reduce((a, b) => (b[1] > a[1] ? b : a), ['', 0]);
  return { name: best[0], count: n.size };
}

/** What a refused panel becomes: a text with its queries. */
function refusedPanel(p: ConvertedPanel, at: string, error: string): ConvertedPanel {
  const queries = [...new Set([...p.queries, ...p.drafts.flatMap(textsOf)])];
  const content = ['# This panel could not be converted.', ...queries]
    .join('\n\n')
    .slice(0, 15_000);
  const about = p.drafts[0]?.description;
  return {
    ...p,
    title: line(p.title, 200),
    drafts: [
      {
        title: line(p.title, 200),
        ...(about === undefined ? {} : { description: about }),
        vis: { kind: 'text', options: { mode: 'code', content, language: 'plaintext' } },
      },
    ],
    notes: ordered([...p.notes, note('refused', at, { error })]),
    queries,
  };
}

/** The spec of one board, and which item each of its panels is of, by pointer. */
function assemble(
  top: Omit<BoardSpec, 'panels' | 'sections'>,
  groups: readonly Group[],
  variables: readonly BoardVariable[],
): { spec: BoardSpec; at: Map<string, Item> } {
  const ids = new Ids();
  const at = new Map<string, Item>();
  const place = (g: Group, base: string): PanelSpec[] => {
    const parts = g.items.flatMap((item) =>
      item.panel.drafts.map((draft, part) => ({ item, draft, part })),
    );
    const grids: GridPos[] = placeAll(
      parts.map((x) => ({ from: x.item.source.grid, min: x.item.panel.min, part: x.part })),
    );
    for (const i of g.items) i.ids.length = 0;
    return parts.map(({ item, draft }, k) => {
      const id = ids.take(`p${idText(item.source.id)}`);
      item.ids.push(id);
      at.set(`${base}/${String(k)}`, item);
      return { ...draft, id, grid: grids[k] ?? { x: 0, y: k * 4, w: 12, h: 4 } } as PanelSpec;
    });
  };
  const panels: PanelSpec[] = [];
  const sections: SectionSpec[] = [];
  for (const g of groups) {
    if (g.title === null) panels.push(...place(g, '/panels'));
    else {
      const n = sections.length;
      sections.push({
        id: ids.take(`s${String(n + 1)}`),
        title: line(g.title, 200),
        collapsed: g.collapsed,
        panels: place(g, `/sections/${String(n)}/panels`),
      });
    }
  }
  return {
    spec: {
      ...top,
      ...(variables.length === 0 ? {} : { variables: [...variables] }),
      panels,
      sections,
    },
    at,
  };
}

const TOP_MEMBERS = ['time', 'refresh', 'timeZone', 'tags'] as const;
/** The rounds of repair by pointer; after them whatever is refused becomes a text or goes. */
const REPAIRS = 3;

interface Attempt {
  readonly plan: VariablePlan;
  readonly used: ReadonlySet<string>;
  readonly items: readonly Item[];
  readonly parts: readonly { readonly spec: BoardSpec; readonly items: readonly Item[] }[];
  readonly notes: readonly Note[];
}

/** One conversion of the whole board with what is known of its variables; more in `forced` when some must go. */
function attempt(s: SourceBoard, answers: Answers, forced: Map<string, Force>): Attempt | null {
  const plan = settled(s, answers, forced);
  const notes: Note[] = [...s.notes];
  const groups = s.groups.map((g): Group => ({
    title: g.title,
    collapsed: g.title !== null && g.collapsed,
    at: g.at,
    items: g.panels.map((source): Item => ({
      source,
      panel: convertPanel(source, {
        plans: plan.plans,
        sources: plan.sources,
        rowRepeat: g.repeat,
        ends: endsOf(s.schema),
      }),
      ids: [],
    })),
  }));
  const items = groups.flatMap((g) => g.items);
  const narrow = items.flatMap((i) => i.panel.narrow).filter((name) => !forced.has(name));
  if (narrow.length > 0) {
    for (const name of narrow) forced.set(name, 'label');
    return null;
  }
  const used = usedVariables(plan, items);
  const kept = plan.variables.filter((v) => used.has(v.source));
  // What a text box is follows from every use that the board has of it.
  const typed = [...items.flatMap((i) => i.panel.typed), ...kept.flatMap((v) => v.typed)];
  let again = false;
  for (const name of new Set(typed.map((u) => u.name))) {
    const v = plan.plans.get(name);
    if (v?.typed === undefined) continue;
    const places = new Set(typed.filter((u) => u.name === name).map((u) => u.place));
    const kind = textKind(v.value ?? '', places);
    // What stood beside it can be written in by now: then it goes too, and never the other way.
    if (kind === v.typed || (forced.has(name) && kind !== 'text')) continue;
    forced.set(name, kind);
    again = true;
  }
  if (again) return null;
  if (kept.length > MAX_VARIABLES) {
    for (const v of kept.slice(MAX_VARIABLES)) forced.set(v.source, 'text');
    return null;
  }
  const defs = kept.flatMap((v) => (v.def === null ? [] : [v.def]));
  const top: Record<string, unknown> = { ...head(s, notes, plan.sources) };
  const split = boards(groups);
  const parts: { spec: BoardSpec; items: Item[] }[] = [];
  split.forEach((part, k) => {
    const title = top['title'] as string;
    const named =
      split.length === 1 ? title : `${Array.from(title).slice(0, 190).join('')} (${String(k + 1)})`;
    const texts = new Set<string>();
    let own1 = defs;
    let has = used;
    if (split.length > 1) {
      // A part has the variables that it uses itself.
      const mine = usedVariables(
        plan,
        part.flatMap((g) => g.items),
      );
      has = mine;
      own1 = kept.filter((v) => mine.has(v.source)).flatMap((v) => (v.def === null ? [] : [v.def]));
      notes.push(note('boardPart', '', { part: k + 1, parts: split.length }));
    }
    const said = titled(part, { plans: plan.plans, kept: has });
    notes.push(...said.notes);
    let got = assemble(
      { ...(top as Omit<BoardSpec, 'panels' | 'sections'>), title: named },
      said.groups,
      own1,
    );
    for (let round = 0; ; round++) {
      const errors = checkBoardSpec(got.spec);
      if (errors.length === 0) break;
      const before = forced.size;
      for (const e of errors)
        repair(e, got.at, own1, kept, forced, top, notes, texts, round >= REPAIRS);
      if (forced.size > before) return;
      if (round > REPAIRS + 2) {
        got = { spec: { title: named, panels: [], sections: [] }, at: new Map() };
        break;
      }
      got = assemble(
        { ...(top as Omit<BoardSpec, 'panels' | 'sections'>), title: named },
        said.groups,
        own1,
      );
    }
    parts.push({ spec: got.spec, items: part.flatMap((g) => g.items) });
  });
  if (parts.length < split.length) return null;
  return { plan, used, items, parts, notes };
}

/** Takes out what an error of the board's check points at. */
function repair(
  e: FieldError,
  at: ReadonlyMap<string, Item>,
  defs: readonly BoardVariable[],
  kept: readonly PlannedVariable[],
  forced: Map<string, Force>,
  top: Record<string, unknown>,
  notes: Note[],
  texts: Set<string>,
  last: boolean,
): void {
  const variable = /^\/variables\/(\d+)/.exec(e.pointer);
  if (variable !== null) {
    const def = defs[Number(variable[1])];
    const v = kept.find((x) => x.def === def);
    if (v !== undefined) forced.set(v.source, 'open');
    return;
  }
  const panel = /^(?:\/sections\/\d+)?\/panels\/\d+/.exec(e.pointer)?.[0] ?? '';
  const item = at.get(panel);
  if (item !== undefined) {
    if (texts.has(item.source.at) && !last) return;
    texts.add(item.source.at);
    item.panel = refusedPanel(
      item.panel,
      item.source.at,
      `${e.messageKey} ${e.pointer.slice(panel.length)}`.trim(),
    );
    return;
  }
  const member = TOP_MEMBERS.find((m) => e.pointer === `/${m}` || e.pointer.startsWith(`/${m}/`));
  if (member !== undefined && member in top) {
    Reflect.deleteProperty(top, member);
    notes.push(note('boardMember', '', { member, error: e.messageKey }));
  }
}

const NOISE = new Set(['minStepDropped']);

/** The board, or the boards when it has more panels than one holds, each with its report. */
export function convertBoard(s: SourceBoard, answers: Answers): readonly ConvertedBoard[] {
  const forced = new Map<string, Force>();
  let got = attempt(s, answers, forced);
  for (let k = 0; got === null && k <= 2 * s.variables.length + 1; k++)
    got = attempt(s, answers, forced);
  if (got === null) {
    // Every variable given up: nothing is left that the check could refuse in one.
    for (const v of s.variables) forced.set(text(v.raw, 'name'), 'open');
    got = attempt(s, answers, forced);
  }
  if (got === null) return [];
  const { plan, used, items, parts } = got;

  // Saved filters apply to every query of their source there, and to none here.
  const reads = new Map(items.map((i) => [i, readsOf(i.source, s, plan)]));
  for (const v of plan.variables) {
    if (!v.notes.some((n) => n.code === 'varAdhocSet')) continue;
    const raw = s.variables.find((x) => x.at === v.at)?.raw;
    const ds = own(raw, 'datasource');
    const [lang, name] = [sourceLang([ds], plan.sources), ds == null ? '' : sourceName(ds, s)];
    for (const [i, r] of reads) {
      const read = [...(lang === 'logql' ? [] : r.promql), ...(lang === 'promql' ? [] : r.logql)];
      if (i.panel.kind !== 'text' && read.some((x) => name === '' || x === '' || x === name))
        i.panel = { ...i.panel, uses: [...new Set([...i.panel.uses, v.source])] };
    }
  }
  const main = {
    promql: mainSource([...reads.values()].map((r) => r.promql)),
    logql: mainSource([...reads.values()].map((r) => r.logql)),
  };

  const unsure = new Set<string>();
  const variables = plan.variables.map((v): VariableReport => {
    const direct = items.filter((i) => i.panel.uses.includes(v.source)).length;
    const dropped = v.def !== null && !used.has(v.source);
    const notes = dropped
      ? [note('varUnused', v.at)]
      : ordered([
          ...v.notes,
          ...v.uses.filter((u) => unsure.has(u)).map((name) => note('variable', v.at, { name })),
        ]);
    const verdict = verdictOf(notes);
    if (verdict !== 'exact') unsure.add(v.source);
    return { name: v.source, verdict, notes, panels: direct };
  });

  const board: Note[] = [...got.notes];
  for (const code of NOISE) {
    if (items.some((i) => i.panel.notes.some((n) => n.code === code)))
      board.push(note(code as 'minStepDropped', ''));
  }
  if (
    items.some((i) =>
      i.panel.drafts.some((d) => textsOf(d).some((q) => /\$\{?__(rate_)?interval\b/.test(q))),
    )
  ) {
    board.push(note('stepFollowsWidth', ''));
  }
  if (main.promql.count > 1) board.push(note('sources', '', { count: main.promql.count }));

  const reportOf = (i: Item): PanelReport => {
    const names = i.panel.uses.filter((u) => unsure.has(u));
    const notes = ordered([
      ...i.panel.notes.filter((n) => !NOISE.has(n.code)),
      ...names.map((name) => note('variable', i.source.at, { name })),
      ...(['promql', 'logql'] as const).flatMap((lang) =>
        [...(reads.get(i)?.[lang] ?? [])]
          .filter((name) => name !== main[lang].name)
          .map((name) => note('otherSource', i.source.at, { name: name || 'the default one' })),
      ),
    ]);
    return {
      source: i.source.id,
      title: i.panel.title,
      kind: i.panel.kind,
      target: [...i.ids],
      verdict: verdictOf(notes),
      notes,
      ...(i.panel.queries.length === 0 ? {} : { queries: i.panel.queries }),
    };
  };
  return parts.map((p) => ({
    spec: p.spec,
    report: makeReport(board, variables, p.items.map(reportOf)),
  }));
}
