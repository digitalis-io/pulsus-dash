/**
 * One source panel as one or more of ours (#888 M2, M5; VIZ-056, VIZ-060, VIZ-062). Nothing is lost silently: what
 * has no place is in a note, and a panel without an equivalent is a text panel with its query, in its place.
 */
import type {
  FieldConfig,
  FieldDefaults,
  FieldOverride,
  DataPanelSpec,
  DataVisKind,
  FieldMatcher,
  FieldProps,
  PanelQueryRef,
  PanelSpec,
  PanelVis,
  QueryLang,
  VisOptions,
} from '../api/types';
import { FIELD_KINDS, MAX_FIELD_OVERRIDES, PERCENT_KINDS } from '../boards/fields';
import { cutText } from '../boards/shownTitle';
import { MAX_DESCRIPTION, MAX_QUERY_BYTES } from '../boards/spec';
import { logPanelPath } from '../boards/logPath';
import { referencedVariables } from '../boards/variableRefs';
import { MAX_PANEL_QUERIES, QUERY_REFS, type QueryRef } from '../boards/panelQueries';
import { DEFAULT_INTERVAL_MS, intervalMs } from '../boards/stepInterval';
import { ladderUp, LOG_LADDER_MS, PROM_LADDER_MS } from '../data/step';
import { convertImportedText } from '../security/sanitise/importText';
import { portableRegexIssue, unitDimension } from '../vis/fields';
import { percentOf } from '../vis/thresholds';
import { panelApplies, unitOf } from '../vis/units';
import { isLegendFormat } from '../vis/legendFormat';
import { importBoardList } from './boardList';
import { fixedColourOf, nearColour } from './colours';
import { coloursSome, importFieldConfig, type RefPlace } from './fieldConfig';
import { clean, flag, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { modernise, type Modern } from './legacy';
import { sizesFor } from './lineStyle';
import {
  barChartOptions,
  barGaugeOptions,
  gaugeOptions,
  histogramOptions,
  chartLegendOf,
  legendOf,
  lineOptions,
  logOptions,
  Notes,
  pieOptions,
  stateOptions,
  statOptions,
  type Options,
} from './options';
import { promShape } from './promShape';
import {
  convertText,
  duration,
  durationMs,
  fillIn,
  legendParts,
  looksLikeLogs,
  MAX_LEGEND_PARTS,
  PACK_LEGEND,
  oneForm,
  packed,
  rankOf,
  stepMacros,
  type StepExtras,
  type VarPlans,
  proseText,
  titleText,
  type TitleVariables,
} from './queries';
import type { SourcePanel } from './read';
import { quoteRegex } from './regex';
import type { TextUse } from './texts';
import { mayHoldSecret, safeLink, scrub, scrubAll, scrubQuery } from './links';
import { withoutAbsent } from './names';
import { note, ordered, type Note } from './report';
import { catalogueOf, unread, unreadOld } from './settings';
import { blanked, referenceAt, scan } from './refs';
import {
  runsHere,
  sourceLang,
  sourceType,
  typeName,
  type SourceLang,
  type SourceTypes,
} from './sources';
import { tablePlan } from './tables';
import {
  isPale,
  lostArgs,
  mappingsIn,
  mapsColour,
  needsRanges,
  type Ends,
  withoutLists,
} from './mappings';
import {
  colourSteps,
  fieldThresholds,
  listSteps,
  oneColour,
  type ThresholdResult,
} from './thresholds';

export interface PanelContext {
  readonly plans: VarPlans;
  readonly sources: SourceTypes;
  /** The variable that the panel's row is repeated for, else ''. */
  readonly rowRepeat: string;
  /** What an open end of a range of values is in the file. */
  readonly ends: Ends;
}

/** A panel without its id and place. */
export type Draft =
  Omit<DataPanelSpec, 'id' | 'grid'> | (Omit<PanelSpec, 'id' | 'grid'> & { query?: never });

export interface ConvertedPanel {
  /** The kind in the source. */
  readonly kind: string;
  /** The title of the source, as are those of the drafts, until `titledPanel`. */
  readonly title: string;
  /** Its description in the source, until `titledPanel` gives it to the first of the drafts. */
  readonly about: string;
  /** The variables whose values its queries have for good. */
  readonly pinned: ReadonlySet<string>;
  readonly drafts: readonly Draft[];
  /** The fewest rows its kind can be read in. */
  readonly min: number;
  readonly notes: readonly Note[];
  /** The original texts of queries that were changed or have no place. */
  readonly queries: readonly string[];
  /** The source variables it uses. */
  readonly uses: readonly string[];
  /** Those whose All must need its label, or the store refuses the log query. */
  readonly narrow: readonly string[];
  /** Where it uses the text variables. */
  readonly typed: readonly TextUse[];
}

const KINDS: Readonly<Record<string, DataVisKind>> = {
  timeseries: 'line',
  stat: 'stat',
  gauge: 'gauge',
  bargauge: 'bargauge',
  barchart: 'barchart',
  histogram: 'histogram',
  piechart: 'pie',
  table: 'table',
  'table-old': 'table',
  logs: 'logs',
  heatmap: 'heatmap',
  'state-timeline': 'stateTimeline',
  'status-history': 'stateTimeline',
};
/** The most queries of a panel that are converted. */
const MAX_SOURCE_QUERIES = 100;
/** A source that asks for so few points reduces others than a panel here does. */
const FEW_POINTS = 50;
/** Kinds that show the points over time, so that an instant query is not theirs. */
const OVER_TIME: readonly DataVisKind[] = ['line', 'heatmap', 'stateTimeline'];

/** A minimum step of the source. */
interface MinStep {
  /** Its value now. */
  readonly ms: number;
  /** As the board has it: a duration, or the variable. */
  readonly text: string;
  /** The source variables it follows. */
  readonly uses: readonly string[];
}

interface Query {
  readonly ref: string;
  readonly lang: SourceLang | null;
  /** The file, or the text itself, says its language. */
  readonly sure: boolean;
  /** It has a text; else `text` says what it is. */
  readonly readable: boolean;
  readonly text: string;
  /** A credential was taken out of its text. */
  readonly secret: boolean;
  /** The type of its source, when its text was left out since it may hold a credential. */
  readonly leftOut: string | null;
  /** Members that nothing reads. */
  readonly rest: readonly string[];
  readonly hidden: boolean;
  readonly legend: string;
  readonly instant: boolean;
  readonly extras: StepExtras;
  /** Its own minimum step, and the panel's. */
  readonly own: MinStep | null;
  readonly panels: MinStep | null;
  readonly raw: Rec;
}

const TEXTS = ['expr', 'rawSql', 'rawSQL', 'query', 'expression', 'target', 'queryText'];
/** The text of a query of any language: what a person would look for in the panel. */
function textOf(t: Rec): string {
  for (const k of TEXTS) {
    const s = text(t, k);
    if (s.trim() !== '') return s;
  }
  const profile = [text(t, 'profileTypeId'), text(t, 'labelSelector')].filter((s) => s !== '');
  return profile.join(' ');
}

/** Members of a query that say nothing of what it asks, and what editors and other sources leave in one. */
const QUERY_IDLE = new Set(
  (
    'refId datasource hide key format legendFormat instant range interval intervalFactor editorMode exemplar queryType ' +
    'step resolution intervalMs maxDataPoints requestId utcOffsetSec hinting legendLink useBackend fullMetaSearch ' +
    'includeNullMetadata disableTextWrap metric target groupBy select tags policy resultFormat orderByTime ' +
    'measurement dsType rawQuery textEditor spanSelector maxLines direction expr query timeShift $$hashKey'
  ).split(' '),
);
/** Those that a query with a text of its own has besides, and that can change its answer. */
const LEFT_IN_QUERY = (t: Rec): string[] =>
  Object.entries(t)
    .filter(([k, v]) => !QUERY_IDLE.has(k) && v !== null && v !== '' && v !== false)
    .filter(
      ([, v]) =>
        !(Array.isArray(v) && v.length === 0) && !(isRec(v) && Object.keys(v).length === 0),
    )
    .map(([k]) => k);

/** A name that is hardly anything else than one. */
const NAME = /^[A-Za-z_$][\w.$-]{0,40}$/;

/**
 * What is said of a query without a text: the type of its source and the names of its members. Never a value: some
 * sources keep headers, parameters and passwords in the query, under names that nobody knows here.
 */
function described(t: Rec, type: string): string {
  const names = LEFT_IN_QUERY(t);
  const known = names.filter((k) => NAME.test(k)).slice(0, 40);
  const more = names.length - known.length;
  const list1 = [...known, ...(more > 0 ? [`${String(more)} more`] : [])].join(', ');
  return `A query of the source type "${type}". Its values are not copied; it sets: ${list1}`;
}

function queriesOf(raw: Rec, kind: string, c: PanelContext): Query[] {
  const step = (written: string): { min: MinStep | null; unsure?: string; uses: string[] } => {
    const s = clean(written)
      .trim()
      .replace(/^>=?\s*/, '');
    if (s === '') return { min: null, uses: [] };
    // One variable that the board has, with a duration that the setting takes: it stays one.
    const one = oneForm(s, (n) => c.plans.has(n)).text;
    const r = one.startsWith('$') ? referenceAt(one, 0) : null;
    const v = r !== null && r.to === one.length ? c.plans.get(r.name) : undefined;
    const now = v?.as === 'variable' && !v.several ? intervalMs(v.value ?? '') : null;
    if (r !== null && v !== undefined && now !== null)
      return { min: { ms: now, text: `$${v.name}`, uses: [r.name] }, uses: [r.name] };
    const got = fillIn(s, c.plans);
    const ms = durationMs(got.text);
    return {
      min:
        ms === null ? null : { ms, text: duration(Math.ceil(ms / 1000) * 1000), uses: got.filled },
      uses: [...got.filled],
      ...(ms === null || got.filled.length + got.left.length > 0 ? { unsure: s } : {}),
    };
  };
  const seen = new Set<string>();
  return list(raw, 'targets')
    .filter(isRec)
    .flatMap((t, i): Query[] => {
      const written = clean(textOf(t));
      const readable = written.trim() !== '';
      const rest = LEFT_IN_QUERY(t);
      // The editor leaves a query that nobody has written: it asks nothing.
      if (!readable && rest.length === 0) return [];
      const from = [own(t, 'datasource'), own(raw, 'datasource')];
      const stated = sourceLang(from, c.sources);
      const guessed = stated === null ? guess(t, written, kind) : { lang: stated, sure: true };
      const both = own(t, 'instant') === true && own(t, 'range') !== true;
      let ref = text(t, 'refId') || String.fromCharCode(65 + (i % 26));
      // Old files have a letter twice: what names it means the first.
      if (seen.has(ref)) ref = `${ref}-${String(i)}`;
      seen.add(ref);
      const [mine, panels] = [step(text(t, 'interval')), step(text(raw, 'interval'))];
      const unsure = mine.unsure ?? (mine.min === null ? panels.unsure : undefined);
      const { lang } = guessed;
      const type = typeName(sourceType(from, c.sources));
      const leftOut = readable && !runsHere(lang) && mayHoldSecret(written);
      const safe = runsHere(lang) ? scrubQuery(written, lang) : { text: written, secret: false };
      const said = leftOut
        ? `A query of the source type "${type}", left out as a whole: it may hold a password or a token`
        : safe.text;
      return [
        {
          ref,
          lang: guessed.lang,
          sure: guessed.sure,
          readable,
          text: readable ? said : described(t, type),
          secret: readable && safe.secret,
          leftOut: leftOut ? type : null,
          rest: readable ? rest.filter((k) => !TEXTS.includes(k) && NAME.test(k)) : [],
          hidden: flag(t, 'hide'),
          legend: text(t, 'legendFormat') === '__auto' ? '' : scrub(text(t, 'legendFormat')).text,
          instant: both || text(t, 'queryType') === 'instant',
          extras: {
            factor: number(t, 'intervalFactor') ?? 1,
            points: number(raw, 'maxDataPoints'),
            ...(unsure === undefined ? {} : { unsure }),
            log:
              guessed.lang === 'logql' &&
              (text(t, 'step').trim() !== '' || (number(t, 'resolution') ?? 1) !== 1),
          },
          own: mine.min,
          panels: panels.min,
          raw: t,
        },
      ];
    });
}

/** Whether the board's settings take it: from 15 s to 1 d. */
const inRange = (ms: number): boolean => ms >= DEFAULT_INTERVAL_MS && ms <= 86_400_000;
const usable = (x: MinStep | null): x is MinStep => x !== null && inRange(x.ms);

/** What a query speaks whose data source the file doesn't tell. */
function guess(t: Rec, s: string, kind: string): { lang: SourceLang | null; sure: boolean } {
  if (text(t, 'rawSql') !== '' || text(t, 'rawSQL') !== '') return { lang: 'sql', sure: true };
  if (text(t, 'profileTypeId') !== '') return { lang: 'profiles', sure: true };
  if (text(t, 'expr') === '') return { lang: null, sure: true };
  if (kind === 'logs') return { lang: 'logql', sure: true };
  const { logs, sure } = looksLikeLogs(s);
  return { lang: logs ? 'logql' : 'promql', sure };
}

/** A math expression over refs as ours, or null: only refs, numbers and `+ - * /`. */
function mathOf(expression: string, refs: ReadonlyMap<string, QueryRef>): string | null {
  const unknown: string[] = [];
  const out = expression.replace(
    /\$\{([A-Za-z0-9_ -]+)\}|\$([A-Za-z0-9_]+)/g,
    (_w, a?: string, b?: string) => {
      const r = refs.get(a ?? b ?? '');
      if (r === undefined) unknown.push(a ?? b ?? '');
      return r ?? '';
    },
  );
  return unknown.length === 0 && /^[\sA-D0-9.()+\-*/]+$/.test(out) && /[A-D]/.test(out)
    ? out.trim()
    : null;
}
const refsIn = (expression: string): string[] =>
  [...expression.matchAll(/\$\{([A-Za-z0-9_ -]+)\}|\$([A-Za-z0-9_]+)/g)].map(
    (m) => m[1] ?? m[2] ?? '',
  );

/** A query ready for a panel. */
interface Ready {
  readonly source: Query;
  readonly text: string;
  readonly legend: string;
}

/** A panel's worth of queries: at most four, with where each of the source's went. */
interface Part {
  readonly refs: readonly PanelQueryRef[];
  readonly where: RefPlace;
  /** The source's refs in it, by ours. */
  readonly sources: ReadonlyMap<string, QueryRef>;
}

const size = (s: string): number => new TextEncoder().encode(s).length;
const letter = (i: number): QueryRef => QUERY_REFS.find((_r, k) => k === i) ?? 'A';

function entry(q: Ready, ref: QueryRef, lang: QueryLang): PanelQueryRef {
  return {
    ref,
    lang,
    text: q.text,
    ...(q.legend === '' ? {} : { legendFormat: q.legend }),
    ...rankOf(q.text, lang),
  };
}

function direct(qs: readonly Ready[], lang: QueryLang): Part {
  // A panel keeps the source's letters when they are ours.
  const own1 = qs.map((q) => QUERY_REFS.find((r) => r === q.source.ref));
  const keep = qs.length > 1 && own1.every((r, i) => r !== undefined && own1.indexOf(r) === i);
  const sources = new Map(qs.map((q, i) => [q.source.ref, keep ? (own1[i] ?? 'A') : letter(i)]));
  return {
    refs: qs.map((q) => entry(q, sources.get(q.source.ref) ?? 'A', lang)),
    sources,
    where: (r) => {
      const ref = sources.get(r);
      return ref === undefined ? null : { by: 'query', ref };
    },
  };
}

/** Where a packed query's series are: under their name, or a pattern of its template. */
function packedPlace(legend: string): FieldMatcher | null {
  const parts = legendParts(legend);
  if (parts.every((p) => 'text' in p)) return { by: 'name', name: legend };
  const pattern = parts.map((p) => ('text' in p ? quoteRegex(p.text) : '.*')).join('');
  return portableRegexIssue(pattern) ? null : { by: 'regex', pattern };
}

/** More than four queries in four refs, or null when they can't be: each has a legend, which becomes a label. */
function pack(qs: readonly Ready[]): Part | null {
  if (qs.some((q) => q.legend === '' || legendParts(q.legend).length > MAX_LEGEND_PARTS))
    return null;
  const per = Math.ceil(qs.length / MAX_PANEL_QUERIES);
  const refs: PanelQueryRef[] = [];
  const sources = new Map<string, QueryRef>();
  for (let i = 0; i * per < qs.length; i++) {
    const own1 = qs.slice(i * per, (i + 1) * per);
    const joined = own1
      .map((q, k) =>
        packed(
          q.text,
          q.legend,
          `${q.source.ref}${sources.has(q.source.ref) ? `-${String(k)}` : ''}`,
        ),
      )
      .join('\nor\n');
    if (size(joined) > MAX_QUERY_BYTES) return null;
    for (const q of own1) sources.set(q.source.ref, letter(i));
    refs.push({
      ref: letter(i),
      lang: 'promql',
      text: joined,
      legendFormat: PACK_LEGEND,
      ...rankOf(joined, 'promql'),
    });
  }
  return {
    refs,
    sources,
    where: (r) => {
      const q = qs.find((x) => x.source.ref === r);
      return q === undefined ? null : packedPlace(q.legend);
    },
  };
}

/** The queries of a part as the panel's members. */
function queryMembers(part: Part): Pick<DataPanelSpec, 'query' | 'queries'> {
  const only = part.refs[0];
  if (part.refs.length !== 1 || only === undefined) return { queries: [...part.refs] };
  const { text: s, lang, rankBy, dataInterval } = only;
  return {
    query: {
      lang: lang === 'logql' ? 'logql' : 'promql',
      text: s,
      ...(rankBy === undefined ? {} : { rankBy }),
      ...(dataInterval === undefined ? {} : { dataInterval }),
    },
  };
}

/** What a panel that can't be converted was, and its queries, as a text panel. */
function asText(title: string, was: string, queries: readonly string[], sql: boolean): Draft {
  const mark = sql ? '--' : '#';
  const content = [`${mark} ${was}`, ...queries].join('\n\n');
  const cut = size(content) <= 60_000 ? content : `${content.slice(0, 15_000)}\n\n(cut)`;
  return {
    title,
    vis: {
      kind: 'text',
      options: { mode: 'code', content: cut, language: sql ? 'sql' : 'plaintext' },
    },
  };
}

const ORIGIN = 'http://localhost';

function textPanel(raw: Rec, title: string, n: Notes, plans: VarPlans): Draft {
  const o = Object.keys(rec(raw, 'options')).length > 0 ? rec(raw, 'options') : raw;
  const code = text(o, 'mode') === 'code';
  const got = fillIn(clean(text(o, 'content')), plans);
  if (got.filled.length > 0) n.say('textVariable', { names: [...new Set(got.filled)].join(', ') });
  const as = convertImportedText(got.text, code ? 'code' : 'markdown', ORIGIN);
  let content = got.text;
  if (as.ok) {
    content = as.content;
    if (as.notes.some((x) => x.kind === 'htmlNotRendered')) n.say('textHtml');
    if (as.notes.some((x) => x.kind !== 'htmlNotRendered')) n.say('textFrames');
  }
  const safe = scrub(content);
  if (safe.secret) n.say('linkCredentials');
  content = safe.text;
  if (size(content) > 65_536) {
    n.say('textCut');
    content = content.slice(0, 16_000);
  }
  return { title, vis: { kind: 'text', options: { mode: code ? 'code' : 'markdown', content } } };
}

/** Notes of a panel's own members that have no place here, whatever its kind. */
function general(raw: Rec, n: Notes): void {
  const from = text(raw, 'timeFrom');
  const shift = text(raw, 'timeShift');
  if (from !== '' || shift !== '')
    n.say('panelTime', { time: [from, shift].filter((x) => x !== '').join(', ') });
  const links = [...list(raw, 'links'), ...list(raw, 'options', 'dataLinks')].filter(isRec);
  if (links.length > 0)
    n.say('panelLinks', {
      titles: links
        .map((l) => `${text(l, 'title')} ${safeLink(text(l, 'url')).text}`.trim())
        .join(', '),
    });
  const own1 = [...links, ...list(raw, 'fieldConfig', 'defaults', 'links')];
  const secret = own1.some(
    (l) => safeLink(text(l, 'url')).secret || scrub(text(l, 'title')).secret,
  );
  if (secret || scrub(text(raw, 'description')).secret) n.say('linkCredentials');
  if (isRec(own(raw, 'alert'))) n.say('panelAlert', { name: text(raw, 'alert', 'name') });
}

/** The metrics that the server keeps for its own series and refuses to query (T07 §0). */
const RESERVED = /(?:^|[^\w:])(ALERTS_FOR_STATE|ALERTS|pulsus_anomaly_score)(?![\w:])/;

/** The reserved metric that a query reads, by its name or by `__name__`. */
function reservedIn(s: string): string | null {
  const x = scan(s, 'promql');
  const name = RESERVED.exec(blanked(s, x))?.[1];
  if (name !== undefined) return name;
  const named = x.strings.find(
    (q) => q.label === '__name__' && RESERVED.test(s.slice(q.from, q.to)),
  );
  return named === undefined ? null : (RESERVED.exec(s.slice(named.from, named.to))?.[1] ?? null);
}

/** Whether a query's result has lost the label that the repeated variable picks. */
function isTotal(q: Query, name: string, kept: string): boolean {
  if (q.lang !== 'promql') return false;
  const by = scan(
    q.text.replace(/\[\[(\w+)\]\]/g, '$$$1').replace(/\$\{(\w+):\w+\}/g, '$${$1}'),
    'promql',
  )
    .strings.filter((s) => s.refs.some((r) => r.name === name))
    .map((s) => s.label);
  const labels = promShape(kept).labels;
  return by.length > 0 && labels !== null && !by.some((l) => labels.includes(l));
}

/**
 * Whether each selector of a log query has a matcher that an empty value fails: the store refuses one without. A
 * variable that lists nothing matches everything, and so does an empty text.
 */
function chooses(s: string, plans: VarPlans): boolean {
  const x = scan(s, 'logql');
  const plain = blanked(s, x);
  const empty = new Set(
    [...plans.values()]
      .filter((v) => v.empty || v.wide === true || (v.typed !== undefined && v.value === ''))
      .map((v) => v.name),
  );
  let from = plain.indexOf('{');
  for (; from >= 0; from = plain.indexOf('{', from + 1)) {
    const to = plain.indexOf('}', from);
    const mine = x.strings.filter((q) => q.from > from && (to < 0 || q.to <= to) && q.op !== null);
    const some = mine.some((q) => {
      // The text with everything in it that can be empty taken out.
      const body = q.refs
        .filter((r) => empty.has(r.name))
        .reduceRight((t, r) => t.slice(0, r.from) + t.slice(r.to), s.slice(0, q.to - 1))
        .slice(q.from + 1);
      if (q.op?.text === '!=') return body === '';
      if (q.op?.text === '!~') return false;
      return q.op?.text === '=' ? body !== '' : !/^(\.\*|[()])*$/.test(body);
    });
    // A variable outside strings, `${name}`, is no selector.
    if (!some && plain[from - 1] !== '$') return false;
  }
  return true;
}

/** Whether a query answers with log lines: a selector and its pipeline, without a function around them. */
const logLines = (q: Ready): boolean => q.source.lang === 'logql' && /^[\s(]*\{/.test(q.text);

/** Whether a query has the buckets of a histogram, as far as its text tells. */
function buckets(q: Ready): boolean {
  const { labels, scalar } = promShape(q.text);
  return !scalar && (labels === null ? /_bucket\b/.test(q.text) : labels.includes('le'));
}

/** The kind that the board draws the answers of `qs` with: `kind`, or the nearest one that shows them. */
function drawnAs(kind: DataVisKind, qs: readonly Ready[]): DataVisKind {
  if (qs.some(logLines)) return logPanelPath(kind) === 'logs-frame' ? 'logs' : kind;
  if (kind === 'logs') return 'line';
  if (kind === 'heatmap' && !qs.every(buckets)) return 'line';
  return kind;
}

/** Takes the stacks out of a panel whose series are now in several; whether it had any. */
function unstacked(options: Options, overrides: readonly FieldOverride[] = []): boolean {
  let any = options.stack !== undefined;
  delete options.stack;
  delete options.stackGroup;
  for (const { set } of overrides) {
    const style: Options | undefined = set.style;
    if (style?.stack === undefined || style.stack === 'none') continue;
    any = true;
    style.stack = 'none';
    delete style.stackGroup;
  }
  return any;
}

/** The looks of a panel that a series on the right axis beside left ones doesn't have here (T27-010). */
const LOOKS: readonly (keyof Options)[] = [
  'drawStyle',
  'fillOpacity',
  'gradientMode',
  'lineStyle',
  'lineInterpolation',
  'showPoints',
];
/** Whether some series go to the right axis, by their placement or a unit of another kind, and lose such a look. */
function plainOnRight(options: Options, vis: Pick<PanelVis, 'unit' | 'fields'>): boolean {
  const has = LOOKS.filter(
    (k) => options[k] !== undefined && options[k] !== 0 && options[k] !== 'never',
  );
  const dimension = (u: PanelVis['unit']): string =>
    unitDimension(u === undefined ? { kind: 'none' } : unitOf(u));
  return (vis.fields?.overrides ?? []).some(({ match, set }) => {
    // All series on the right: that axis is the panel's.
    if (match.by === 'type') return false;
    const right =
      set.axisPlacement === 'right' ||
      (set.axisPlacement === undefined &&
        set.unit !== undefined &&
        dimension(set.unit) !== dimension(vis.unit));
    return right && has.some((k) => set.style?.[k as keyof typeof set.style] === undefined);
  });
}

const overrideMaps = (o: unknown): readonly unknown[] => mappingsIn(list(o, 'properties')) ?? [];

/** What is still said of thresholds that are written as value mappings. */
function rangedSteps(
  { codes, thresholds }: ThresholdResult,
  steps: readonly { readonly colour: string }[],
): ThresholdResult {
  const pale = steps.some((s) => isPale(s.colour));
  return {
    codes: [
      'thresholdsMapped',
      ...(thresholds?.mode === 'percent' && !codes.includes('thresholdsAssumed')
        ? (['thresholdsPercent'] as const)
        : []),
      ...codes.filter((c) => c === 'thresholdsPercent' || c === 'thresholdsAssumed'),
      ...(pale ? (['fixedColour'] as const) : []),
    ],
  };
}

const minRows = (kind: string): number => (['stat', 'text', 'gauge'].includes(kind) ? 2 : 3);

/** The members of a panel but those that are only read by people. */
function choosing(raw: Rec): Rec {
  if (text(raw, 'type') === 'text') return {};
  const without = (o: Rec, ...names: readonly string[]): Rec =>
    Object.fromEntries(Object.entries(o).filter(([k]) => !names.includes(k)));
  const fields = rec(raw, 'fieldConfig');
  return {
    ...without(raw, 'title', 'description', 'links'),
    options: without(rec(raw, 'options'), 'dataLinks'),
    fieldConfig: { ...fields, defaults: without(rec(fields, 'defaults'), 'links', 'description') },
  };
}

/**
 * What a panel shows, as its board says it (board spec v40, VIZ-152): with the variables of a title, and otherwise
 * like the content of a text panel. The notes say what isn't shown of it.
 */
function describe(
  p: ConvertedPanel,
  at: string,
  v: TitleVariables,
): { readonly text: string; readonly notes: readonly Note[] } {
  const notes: Note[] = [];
  let s = proseText(p.about, v, p.pinned).text;
  const as = convertImportedText(s, 'markdown', ORIGIN);
  if (as.ok) {
    s = as.content;
    if (as.notes.some((x) => x.kind === 'htmlNotRendered')) notes.push(note('descriptionHtml', at));
    if (as.notes.some((x) => x.kind !== 'htmlNotRendered')) notes.push(note('textFrames', at));
  }
  const safe = scrub(s);
  if (safe.secret) notes.push(note('linkCredentials', at));
  s = safe.text.trim();
  if (Array.from(s).length > MAX_DESCRIPTION) notes.push(note('descriptionCut', at));
  return { text: cutText(s, MAX_DESCRIPTION), notes };
}

/** `p` with the titles that it has on a board with the variables `v`; several panels of one are numbered. */
export function titledPanel(p: ConvertedPanel, at: string, v: TitleVariables): ConvertedPanel {
  const { text: title, left } = titleText(p.title, v, p.pinned);
  const count = p.drafts.length;
  const about = describe(p, at, v);
  return {
    ...p,
    title,
    drafts: p.drafts.map((d, i) => {
      const own1 = titleText(d.title, v, p.pinned).text;
      const part = ` (${String(i + 1)}/${String(count)})`;
      return {
        ...d,
        title: count === 1 ? own1 : line(`${Array.from(own1).slice(0, 190).join('')}${part}`, 200),
        ...(i === 0 && about.text !== '' ? { description: about.text } : {}),
      };
    }),
    notes: ordered([
      ...p.notes,
      ...(left.length === 0 ? [] : [note('titleVariable', at, { names: left.join(', ') })]),
      ...about.notes,
    ]),
  };
}

export function convertPanel(source: SourcePanel, c: PanelContext): ConvertedPanel {
  const n = new Notes(source.at);
  // Before anything is read: no credential of a link gets into the board or the report. The queries are for
  // `queriesOf`, which knows their languages.
  const { targets, ...others } = source.raw;
  const rest = scrubAll(others);
  if (rest.secret) n.say('linkCredentials');
  // A text that nobody chooses by can lose its credential; any other is another name without it.
  if (scrubAll(choosing(others)).secret) n.say('settingCredentials');
  const p: SourcePanel = {
    ...source,
    raw: { ...rest.value, ...(targets === undefined ? {} : { targets }) },
  };
  const m: Modern = modernise(p.raw);
  let { raw } = m;
  const kind = text(p.raw, 'type');
  const uses = new Set<string>();
  const queries = new Set<string>();
  let narrow: readonly string[] = [];
  const typed: TextUse[] = [];
  const title = clean(text(raw, 'title'));
  // A board has line feeds alone.
  const about = clean(text(raw, 'description')).replace(/\r\n?/g, '\n').trim();
  let pinned: ReadonlySet<string> = new Set();
  general(raw, n);
  const done = (drafts: readonly Draft[], shown: string): ConvertedPanel => ({
    kind: kind === '' ? 'unknown' : kind,
    title,
    about,
    pinned,
    drafts,
    min: minRows(shown),
    notes: ordered(n.all),
    queries: [...queries],
    uses: [...uses],
    narrow,
    typed,
  });
  const library = rec(raw, 'libraryPanel');
  if (
    Object.keys(library).length > 0 &&
    list(raw, 'targets').length === 0 &&
    (kind === '' || kind === 'library-panel-ref')
  ) {
    const name = text(library, 'name');
    n.say('libraryPanel', { name });
    return done(
      [
        asText(
          title.trim() || name,
          `This panel was the shared panel "${line(name, 200)}" of the source.`,
          [],
          false,
        ),
      ],
      'text',
    );
  }
  if (kind === 'text') return done([textPanel(raw, title, n, c.plans)], 'text');
  if (kind === 'dashlist') {
    const got = importBoardList(rec(raw, 'options'));
    if (got.notes.length > 0) n.say('boardList', { notes: got.notes.join('. ') });
    const { mode, query, tag, limit } = got.options;
    const options: VisOptions = {
      mode,
      limit,
      ...(mode === 'search' ? { query } : {}),
      ...(mode === 'tag' && tag !== null ? { tag } : {}),
    };
    return done([{ title, vis: { kind: 'boardList', options } }], 'boardList');
  }

  const all = queriesOf(raw, kind, c);
  if (all.some((q) => q.secret)) n.say('queryCredentials');
  for (const q of all) if (q.leftOut !== null) n.say('textLeftOut', { type: q.leftOut });
  const tooMuch =
    all.length > MAX_SOURCE_QUERIES
      ? `${String(all.length)} queries`
      : (all.find((q) => q.readable && size(q.text) > MAX_QUERY_BYTES)?.ref ?? null);
  if (tooMuch !== null) {
    // Before anything reads the texts: a file can hold what would take forever.
    n.say('refused', { error: `too long: ${tooMuch}` });
    const cut = all.slice(0, 20).map((q) => q.text.slice(0, 500));
    for (const q of cut) queries.add(q);
    return done(
      [
        asText(
          title,
          `This panel was a "${kind}" of the source. Its queries are too long.`,
          cut,
          false,
        ),
      ],
      'text',
    );
  }
  const visible = all.filter((q) => !q.hidden);
  const math = visible.filter((q) => q.lang === 'expression');
  const needed = new Set(math.flatMap((q) => refsIn(q.text)));
  const used = all.filter(
    (q) =>
      q.readable && (q.lang === 'promql' || q.lang === 'logql') && (!q.hidden || needed.has(q.ref)),
  );
  for (const q of all) {
    if (q.hidden && !needed.has(q.ref)) {
      n.say('hiddenQuery', { ref: q.ref });
      queries.add(q.text);
    } else if (q.hidden) n.say('hiddenShown', { ref: q.ref });
  }
  const shown = m.type === '' ? 'unknown' : kind;
  if (used.length === 0) {
    const texts = visible.map((q) => q.text);
    for (const q of texts) queries.add(q);
    if (visible.length === 0) {
      n.say(Object.hasOwn(KINDS, m.type) ? 'empty' : 'noPanel', { kind: shown });
      return done(
        [asText(title, `This panel was a "${shown}" of the source. It has no query.`, [], false)],
        'text',
      );
    }
    const sql = visible.every((q) => q.lang === 'sql');
    const what = [...new Set(visible.map((q) => q.lang ?? 'other'))].join(', ');
    n.say('sqlOnly', { kind: shown, what });
    return done(
      [
        asText(
          title,
          `This panel was a "${shown}" of the source. Its queries (${what}) can't be shown here.`,
          texts,
          sql,
        ),
      ],
      'text',
    );
  }
  for (const q of visible) {
    if (q.lang === 'expression' || (q.readable && (q.lang === 'promql' || q.lang === 'logql')))
      continue;
    n.say('queryDropped', { ref: q.ref, lang: q.lang ?? 'other' });
    queries.add(q.text);
  }

  const kept =
    used.map((q) => (q.lang === 'promql' ? reservedIn(q.text) : null)).find((x) => x !== null) ??
    null;
  if (kept !== null) {
    n.say('reservedMetric', { name: kept });
    for (const x of used) queries.add(x.text);
    const was = `This panel was a "${shown}" of the source. It reads ${kept}, a name that is reserved here.`;
    return done(
      [
        asText(
          title,
          was,
          used.map((x) => x.text),
          false,
        ),
      ],
      'text',
    );
  }

  // The texts, with the variables of the board.
  const ready: Ready[] = [];
  for (const q of used) {
    const lang: QueryLang = q.lang === 'logql' ? 'logql' : 'promql';
    const got = convertText(q.text, lang, c.plans, q.extras, p.at);
    n.all.push(...got.notes);
    if (!q.sure) n.say('languageGuess', { ref: q.ref });
    if (q.rest.length > 0) n.say('settingValues', { what: `${q.ref}: ${q.rest.join(', ')}` });
    const lines = number(q.raw, 'maxLines');
    if (lang === 'logql' && lines !== null)
      n.say('lineOption', { what: `maxLines ${String(lines)}` });
    if (lang === 'logql' && text(q.raw, 'direction') === 'forward')
      n.say('lineOption', { what: 'direction forward' });
    // The source has them on a time chart and a heatmap, of a query over time.
    const over = ['timeseries', 'heatmap'].includes(m.type) && !q.instant;
    if (lang === 'promql' && over && flag(q.raw, 'exemplar')) n.say('exemplars');
    if (text(q.raw, 'timeShift') !== '')
      n.say('settingValues', { what: `${q.ref}: timeShift ${text(q.raw, 'timeShift')}` });
    for (const x of [q.own, q.panels]) for (const u of x?.uses ?? []) uses.add(u);
    for (const u of got.uses) uses.add(u);
    typed.push(...got.typed);
    // A step follows a variable by its value, as outside strings.
    for (const x of [q.own, q.panels])
      if (x?.text.startsWith('$') === true)
        for (const name of x.uses)
          if (c.plans.get(name)?.typed !== undefined) typed.push({ name, place: 'top' });
    if (got.missing !== null) {
      n.say('variableMissing', { name: got.missing });
      for (const x of used) queries.add(x.text);
      return done(
        [
          asText(
            title,
            `This panel was a "${shown}" of the source. Its variable ${got.missing} has no value.`,
            used.map((x) => x.text),
            false,
          ),
        ],
        'text',
      );
    }
    if (got.text !== q.text && got.notes.some((x) => x.level === 'approximated'))
      queries.add(q.text);
    const l = fillIn(clean(q.legend).replace(/[\t\r\n]+/g, ' '), c.plans);
    if (l.filled.length + l.left.length > 0) n.say('legendVariable', { legend: q.legend });
    let legend = Array.from(l.text).slice(0, 256).join('');
    if (!isLegendFormat(legend)) legend = '';
    // A histogram is of series: a number is one with the function that makes it one.
    const number1 = m.type === 'histogram' && lang === 'promql' && promShape(got.text).scalar;
    ready.push({ source: q, text: number1 ? `vector(${got.text}\n)` : got.text, legend });
  }

  const wide = ready.find((q) => q.source.lang === 'logql' && !chooses(q.text, c.plans));
  if (wide !== undefined) {
    narrow = [...uses].filter((name) => c.plans.get(name)?.wide === true);
    n.say('logSelector', { ref: wide.source.ref });
    for (const x of used) queries.add(x.text);
    const was = `This panel was a "${shown}" of the source. A query of it selects every log stream now, which is refused.`;
    return done(
      [
        asText(
          title,
          was,
          used.map((x) => x.text),
          false,
        ),
      ],
      'text',
    );
  }
  const stay = new Set(
    ready.flatMap((q) =>
      [q.text, q.source.own?.text ?? '', q.source.panels?.text ?? ''].flatMap(referencedVariables),
    ),
  );
  pinned = new Set([...uses].filter((name) => !stay.has(c.plans.get(name)?.name ?? name)));

  const known = Object.hasOwn(KINDS, m.type);
  const first: DataVisKind = KINDS[m.type] ?? 'table';
  /** The kind of the panels that are made now: `drawnAs` of the queries at hand. */
  let as = first;
  if (first !== 'table' && FIELD_KINDS.includes(first)) {
    const read = visible.every((q) => ready.some((x) => x.source === q));
    // Before a name's variables get their values: with one, the names aren't known.
    raw = withoutAbsent(raw, read ? ready.map((q) => ({ ...q.source, lines: logLines(q) })) : null);
    raw = named1(raw);
  }
  if (!known) n.say('otherKind', { kind: shown });
  if (m.lost.length > 0) {
    // Small slices joined into one are another set of slices; nulls read as zero are other numbers.
    const change = ['combine', 'nullPointMode'];
    const values = m.lost.filter((x) => change.includes(x));
    const look = m.lost.filter((x) => !change.includes(x));
    if (look.length > 0) n.say('lineOption', { what: look.join(', ') });
    if (values.length > 0)
      n.say('overrideValues', { count: values.length, what: values.join(', ') });
  }

  if (known) {
    const left = unread(raw, as);
    const look = [...unreadOld(p.raw, m.old ?? ''), ...left.look];
    if (look.length > 0) n.say('lineOption', { what: look.join(', ') });
    if (left.values.length > 0) n.say('settingValues', { what: left.values.join(', ') });
  }
  if (as !== 'table') {
    lostTransformations();
  }
  if (
    catalogueOf(as).read.includes('c.hideFrom.viz') &&
    flag(raw, 'fieldConfig', 'defaults', 'custom', 'hideFrom', 'viz')
  ) {
    n.say('overrideValues', { count: 1, what: 'custom.hideFrom' });
  }

  // Repeats: once, with everything the variable has picked.
  for (const name of new Set([p.repeat, c.rowRepeat])) {
    const v = c.plans.get(name);
    if (name === '' || v === undefined) continue;
    uses.add(name);
    if (v.as !== 'variable' && !v.fixed) {
      // One for each data source, or for each value of a list that isn't known.
      n.say('repeat', { name });
      continue;
    }
    if (!v.several) continue;
    const mine = ready.filter(
      (q) =>
        scan(q.source.text, 'promql').refs.some((r) => r.name === name) ||
        q.source.text.includes(`[[${name}`) ||
        q.source.text.includes(`\${${name}:`),
    );
    if (mine.length === 0) {
      n.say('repeatSame', { name });
      continue;
    }
    n.say('repeat', { name });
    if (mine.some((q) => isTotal(q.source, name, q.text))) n.say('repeatTotal', { name });
  }

  // Queries that one panel can hold: of one language, and all with lines or all with values.
  const groups = new Map<string, Ready[]>();
  for (const q of ready) {
    const key = `${q.source.lang ?? ''}${logLines(q) ? ' lines' : ''}`;
    groups.set(key, [...(groups.get(key) ?? []), q]);
  }
  if (groups.size > 1) {
    n.say('languagesSplit');
    dropMath(math);
  }
  const drafts = [...groups.values()].flatMap((qs) => {
    as = drawnAs(first, qs);
    if (as !== first && !(first === 'heatmap' && as === 'line'))
      n.say('kindChanged', { kind: shown, to: as });
    // A table's own transformations are read by `tablePlan` only.
    if (first === 'table' && as !== first) lostTransformations();
    if (first === 'heatmap' && as === 'line') n.say('heatmapRaw');
    const lang = qs[0]?.source.lang === 'logql' ? 'logql' : 'promql';
    return build(qs, lang, groups.size > 1 ? [] : math);
  });
  return done(drafts, as);

  function lostTransformations(): void {
    for (const t of list(raw, 'transformations')) {
      if (!flag(t, 'disabled')) n.say('transformation', { id: text(t, 'id') });
    }
  }

  /** The names that the settings give, with the values of now: a name here has no variables. */
  function named1(from: Rec): Rec {
    const fill = (v: unknown): unknown => {
      if (typeof v !== 'string') return v;
      // Only the board's variables: `${__field.labels.a}` is a name's own.
      const got = v.replace(
        /\$\{(\w+)(?::[^{}]*)?\}|\$(\w+)|\[\[(\w+)\]\]/g,
        (w, x?: string, y?: string, z?: string) => c.plans.get(x ?? y ?? z ?? '')?.value ?? w,
      );
      if (got !== v) n.say('legendVariable', { legend: v });
      return got;
    };
    const config = rec(from, 'fieldConfig');
    const defaults = rec(config, 'defaults');
    const overrides = list(config, 'overrides').map((o) =>
      isRec(o)
        ? {
            ...o,
            properties: list(o, 'properties').map((x) =>
              isRec(x) && x['id'] === 'displayName' ? { ...x, value: fill(x['value']) } : x,
            ),
          }
        : o,
    );
    const name = own(defaults, 'displayName');
    return {
      ...from,
      fieldConfig: {
        ...config,
        defaults: name === undefined ? defaults : { ...defaults, displayName: fill(name) },
        overrides,
      },
    };
  }

  /** The panels of the queries of one group. */
  function build(qs: readonly Ready[], lang: QueryLang, maths: readonly Query[]): Draft[] {
    const instant = lang === 'promql' && qs.every((q) => q.source.instant);
    const line1 = as === 'line';
    if (OVER_TIME.includes(as) && qs.some((q) => q.source.instant)) n.say('instantOnLine');
    let parts: Part[];
    if (as === 'logs') {
      dropMath(maths);
      parts = qs.map((q) => direct([q], lang));
    } else if (qs.length <= MAX_PANEL_QUERIES) parts = [withMath(direct(qs, lang), maths)];
    else {
      if (maths.length > 0) dropMath(maths);
      const one = line1 && lang === 'promql' ? pack(qs) : null;
      if (one !== null) {
        n.say('packed', { count: qs.length });
        for (const q of qs) queries.add(q.source.text);
        parts = [one];
      } else {
        parts = [];
        for (let i = 0; i < qs.length; i += MAX_PANEL_QUERIES)
          parts.push(direct(qs.slice(i, i + MAX_PANEL_QUERIES), lang));
        n.say('split', { count: qs.length, parts: parts.length });
      }
    }
    if (as === 'table') return tableDrafts(qs, lang, parts);
    return parts.map((part) => {
      const vis = visOf(part, instant, parts.length > 1, n);
      return { title, ...stepped(part, qs, lang), vis };
    });
  }

  function dropMath(maths: readonly Query[]): void {
    for (const q of maths) {
      n.say('expressionDropped', { ref: q.ref, text: q.text });
      queries.add(q.text);
    }
  }

  function withMath(part: Part, maths: readonly Query[]): Part {
    let refs = [...part.refs];
    const sources = new Map(part.sources);
    for (const q of maths) {
      const type = text(q.raw, 'type');
      const expr = type === '' || type === 'math' ? mathOf(q.text, sources) : null;
      const free = QUERY_REFS.find((r) => !refs.some((x) => x.ref === r));
      if (expr === null || free === undefined || as === 'logs') {
        dropMath([q]);
        continue;
      }
      n.say('expression', { text: q.text });
      queries.add(q.text);
      refs = [
        ...refs,
        {
          ref: free,
          lang: 'expression',
          text: expr,
          ...(isLegendFormat(q.legend) ? { legendFormat: q.legend } : {}),
        },
      ];
      sources.set(q.ref, free);
    }
    return {
      refs,
      sources,
      where: (r) => {
        const ref = sources.get(r);
        return ref === undefined ? null : { by: 'query', ref };
      },
    };
  }

  function tableDrafts(qs: readonly Ready[], lang: QueryLang, parts: readonly Part[]): Draft[] {
    const plan = tablePlan(
      raw,
      qs.map((q) => ({
        source: q.source.ref,
        labels: lang === 'promql' ? promShape(q.text).labels : null,
        instant: q.source.instant && lang === 'promql',
      })),
      known,
      p.at,
      c.ends,
    );
    n.all.push(...plan.notes);
    const f = importFieldConfig(rec(raw, 'fieldConfig'), 'table', () => null, p.at);
    // The unit is the plan's to say: a table has several values.
    n.all.push(...f.notes.filter((x) => x.code !== 'unit' && x.code !== 'unitTime'));
    return parts.map((part) => {
      const options = plan.part(part.sources);
      const columns = [...(f.vis.fields?.overrides ?? []), ...plan.overrides(part.sources)];
      const over = columns.splice(MAX_FIELD_OVERRIDES);
      if (over.length > 0) n.all.push(note('overridesCut', p.at, { count: over.length }));
      // A column that lost its own mappings would show the table's in their place.
      const gone = over.flatMap((o) => (o.set.mappings === undefined ? [] : [o.set.mappings]));
      const its =
        gone.length === 0
          ? { mappings: plan.mappings ?? [], names: [] }
          : withoutLists(plan.mappings ?? [], gone, [
              ...(plan.thresholds === undefined ? [] : [plan.thresholds]),
              ...columns.flatMap((o) => o.set.thresholds ?? []),
            ]);
      if (its.names.length > 0) n.say('mappings', lostArgs(its.names));
      const defaults: FieldDefaults = {
        ...f.vis.fields?.defaults,
        ...(its.mappings.length === 0 ? {} : { mappings: [...its.mappings] }),
      };
      const fields: FieldConfig = {
        ...(Object.keys(defaults).length === 0 ? {} : { defaults }),
        ...(columns.length === 0 ? {} : { overrides: columns }),
      };
      const legend = part.refs.length === 1 ? part.refs[0]?.legendFormat : undefined;
      const vis: DataPanelSpec['vis'] = {
        kind: 'table',
        ...(plan.thresholds === undefined ? {} : { thresholds: plan.thresholds }),
        ...(plan.unit === undefined ? {} : { unit: plan.unit }),
        ...(legend === undefined ? {} : { legendFormat: legend }),
        ...(Object.keys(fields).length === 0 ? {} : { fields }),
        ...(Object.keys(options).length === 0 ? {} : { options }),
      };
      return { title, ...stepped(part, qs, lang), vis };
    });
  }

  /**
   * The members of a part with the minimum steps of its queries (ADR-0092): a query's own is its data
   * interval, as in the source, where it also sets the window of a rate; the panel's is the panel's, and
   * stands only for queries without their own. Here a panel has one step and it is on the ladder: said of
   * each query whose text would see a difference.
   */
  function stepped(
    part: Part,
    qs: readonly Ready[],
    lang: QueryLang,
  ): Pick<DataPanelSpec, 'query' | 'queries' | 'minStep'> {
    // Log lines have no step.
    if (as === 'logs') return queryMembers(part);
    const mine = qs.filter((q) => part.sources.has(q.source.ref));
    const ownOf = new Map<QueryRef, MinStep>();
    for (const q of mine) {
      const [ref, x] = [part.sources.get(q.source.ref), q.source.own];
      if (ref !== undefined && usable(x) && x.ms > (ownOf.get(ref)?.ms ?? 0)) ownOf.set(ref, x);
    }
    const refs = part.refs.map((r): PanelQueryRef => {
      const x = ownOf.get(r.ref);
      return x === undefined ? r : { ...r, dataInterval: x.text };
    });
    const panels = mine.find((q) => q.source.own === null)?.source.panels ?? null;
    const minStep = usable(panels) ? panels : null;
    const least = Math.max(minStep?.ms ?? 0, ...[...ownOf.values()].map((x) => x.ms));
    const used =
      least === 0 ? 0 : (ladderUp(least, lang === 'logql' ? LOG_LADDER_MS : PROM_LADDER_MS) ?? 0);
    const floor = lang === 'logql' ? 0 : DEFAULT_INTERVAL_MS;
    for (const q of mine) {
      const { ref, own: x } = q.source;
      const min = x ?? q.source.panels;
      const macros = stepMacros(q.text, lang);
      if (!macros.step && !macros.window) continue;
      // The least window is of four scrapes: that of a panel's minimum under one scrape is the same.
      const same = !macros.step && x === null && (min?.ms ?? 0) < DEFAULT_INTERVAL_MS;
      if (min !== null && !inRange(min.ms) && !same)
        n.say('minStepRange', { step: duration(min.ms) });
      const mineRef = part.sources.get(ref);
      const interval = mineRef === undefined ? undefined : ownOf.get(mineRef)?.ms;
      const window =
        macros.window &&
        (x === null || usable(x)) &&
        (interval ?? DEFAULT_INTERVAL_MS) !== (x?.ms ?? DEFAULT_INTERVAL_MS);
      if (used > Math.max(min?.ms ?? 0, floor) || window)
        n.say('minStepUsed', { ref, used: duration(used) });
    }
    return {
      ...queryMembers({ ...part, refs }),
      ...(minStep === null ? {} : { minStep: minStep.text }),
    };
  }

  /** The labels of a bar chart's bars, null unless they are the rows of one table. */
  function bars(part: Part): readonly string[] | null {
    const only =
      part.refs.length === 1 ? ready.find((q) => part.sources.has(q.source.ref)) : undefined;
    const table =
      only !== undefined && only.source.instant && text(only.source.raw, 'format') === 'table';
    return table && only.source.lang === 'promql' ? promShape(only.text).labels : null;
  }

  /** The field configuration; a heatmap's unit is that of its axis, not of its counts. */
  function fieldsOf(to: Notes): Rec {
    const config = rec(raw, 'fieldConfig');
    const axis = text(raw, 'options', 'yAxis', 'unit');
    if (as !== 'heatmap' || axis === '') return config;
    const counts = text(config, 'defaults', 'unit');
    if (counts !== '' && counts !== axis) to.say('lineOption', { what: `unit ${counts}` });
    return { ...config, defaults: { ...rec(config, 'defaults'), unit: axis } };
  }

  function visOf(part: Part, instant: boolean, split: boolean, to: Notes): DataPanelSpec['vis'] {
    const defaults = rec(raw, 'fieldConfig', 'defaults');
    const coloured = ['stat', 'gauge', 'bargauge'].includes(as);
    const mode = text(defaults, 'color', 'mode');
    const own1 = m.thresholds ?? null;
    const uncoloured = text(raw, 'options', 'colorMode') === 'none';
    const byStep = mode === '' || mode === 'thresholds';
    /** The colour of its only step, where that is no state: one of its own, as a fixed one is. */
    const step =
      as === 'stat' && byStep && !uncoloured && own1 === null ? oneColour(defaults) : null;
    const hueless = step !== null && nearColour(step) === 'none';
    // A stat's one colour without a hue: its figures are in the text's, and it has no ground here (T28-004).
    const said =
      as !== 'stat'
        ? null
        : hueless && !coloursSome(rec(raw, 'fieldConfig'))
          ? step
          : fixedColourOf(own(defaults, 'color'));
    // A value mapping's colour shows on one all the same.
    const paintsSome =
      !uncoloured &&
      [list(defaults, 'mappings'), ...list(raw, 'fieldConfig', 'overrides').map(overrideMaps)].some(
        mapsColour,
      );
    const plain = said !== null && nearColour(said) === 'none' && !paintsSome;
    const paints = as !== 'stat' || (!plain && !uncoloured);
    /** The steps that colour the tiles; there they aren't in force under a colour of its own. */
    const tileSteps: ThresholdResult | null =
      coloured && paints && byStep
        ? (own1 ?? fieldThresholds(defaults, false, PERCENT_KINDS.includes(as)))
        : coloured
          ? own1
          : null;
    /** The steps in the source's colours. */
    const inSource =
      m.old === 'singlestat'
        ? listSteps(text(raw, 'thresholds'), list(raw, 'colors'))
        : colourSteps(defaults);
    const field = importFieldConfig(
      fieldsOf(to),
      as,
      part.where,
      p.at,
      as === 'barchart' && bars(part) !== null,
      {
        // A state wins here over a colour of its own; there the colour does.
        none: plain || tileSteps?.thresholds !== undefined,
        step: hueless ? null : step,
        named: part.refs.every((r) => r.legendFormat !== undefined),
        ends: c.ends,
        plain: as === 'stat' && uncoloured,
        thresholds: tileSteps?.thresholds,
        steps: coloured && !uncoloured ? inSource : [],
        ranges: as === 'stat' && tileSteps !== null && needsRanges(inSource, tileSteps.codes),
      },
    );
    to.all.push(...field.notes);
    const single =
      part.refs.length === 1 &&
      (flag(raw, 'options', 'single') || promShape(part.refs[0]?.text ?? '').labels?.length === 0);
    let options: Options = {};
    let legend: PanelVis['legend'];
    let steps: ThresholdResult = { codes: [] };
    switch (as) {
      case 'line': {
        const own2 = (field.vis.fields?.overrides ?? []).map((o) => o.set.style);
        options = { ...sizesFor(rec(defaults, 'custom'), own2), ...lineOptions(raw, to) };
        if (plainOnRight(options, field.vis)) to.say('rightPlain');
        if (split && unstacked(options, field.vis.fields?.overrides)) to.say('unstacked');
        legend = chartLegendOf(rec(raw, 'options'), to);
        const style = text(defaults, 'custom', 'thresholdsStyle', 'mode');
        if (own1 !== null) steps = own1;
        else if (style !== '' && style !== 'off') {
          steps = fieldThresholds(defaults, true);
          if (style !== 'line') to.say('lineOption', { what: `thresholdsStyle ${style}` });
        }
        // A step there is where such a series is drawn; here it judges the value itself.
        if (
          [options, ...own2].some((x) => x?.transform === 'negativeY') &&
          steps.thresholds?.steps.some((x) => x.value < 0) === true
        )
          to.say('overrideValues', {
            count: 1,
            what: 'thresholds below zero of mirrored series',
          });
        break;
      }
      case 'stat':
        options = statOptions(raw, single, instant, to);
        if (plain) {
          options.colourMode = 'none';
          if (text(raw, 'options', 'colorMode').startsWith('background'))
            to.say('lineOption', { what: `color ${mode || 'thresholds'} ${said}` });
        } else if (
          said !== null &&
          nearColour(said) === 'none' &&
          mode !== 'thresholds' &&
          mode !== ''
        )
          // Its figures would hide the colours of its mappings.
          to.say('lineOption', { what: `color ${mode} ${said}` });
        break;
      case 'gauge':
        options = gaugeOptions(raw, instant, to);
        break;
      case 'bargauge':
        options = barGaugeOptions(raw, instant, to);
        break;
      case 'barchart':
        options = barChartOptions(raw, instant, to, bars(part));
        legend = legendOf(rec(raw, 'options'), to, 'bars');
        break;
      case 'pie':
        options = pieOptions(raw, instant, to);
        legend = legendOf(rec(raw, 'options'), to, 'pie');
        break;
      case 'histogram':
        options = histogramOptions(raw, to);
        legend = legendOf(rec(raw, 'options'), to, 'bars');
        break;
      case 'logs':
        options = logOptions(raw, to);
        break;
      case 'stateTimeline':
        options = stateOptions(raw, to, c.ends);
        if (m.type === 'status-history') to.say('statusHistory');
        break;
      case 'heatmap': {
        const sure = part.refs.every((r) => promShape(r.text).labels?.includes('le') === true);
        if (!sure || flag(raw, 'options', 'calculate') || text(raw, 'dataFormat') === 'timeseries')
          to.say('heatmapRaw');
        break;
      }
    }
    // One colour by the thresholds where a kind here has none: a state would be lost.
    const unread1 = ['line', 'barchart', 'pie', 'histogram'].includes(as) && mode === 'thresholds';
    if (['barchart', 'histogram'].includes(as) && own1?.thresholds !== undefined)
      to.say('thresholdsUnread');
    if (unread1 && steps.thresholds === undefined) {
      const got = fieldThresholds(defaults, false);
      if (got.thresholds !== undefined || got.codes.some((x) => x !== 'fixedColour'))
        to.say('thresholdsUnread');
    }
    const oneValue = ['stat', 'gauge', 'bargauge', 'pie', 'line'].includes(as);
    if (oneValue && !flag(raw, 'options', 'reduceOptions', 'values')) {
      const table = ready.some(
        (q) =>
          part.sources.has(q.source.ref) &&
          q.source.lang === 'promql' &&
          text(q.source.raw, 'format') === 'table' &&
          promShape(q.text).labels?.length !== 0,
      );
      if (table) to.say('tableRows');
    }
    if (tileSteps !== null) steps = field.ranged ? rangedSteps(tileSteps, inSource) : tileSteps;
    // The one step's colour is the panel's own now.
    const kept = step !== null && field.vis.fields?.defaults?.colour !== undefined;
    for (const code of steps.codes) if (!kept || code !== 'fixedColour') to.say(code);
    // Steps in percent are a share of each series' own limits there, and here; those that are values are of the panel's.
    const percent = steps.thresholds?.mode === 'percent';
    const shares = steps.codes.some((x) => x === 'thresholdsPercent' || x === 'thresholdsAssumed');
    const crossed = ({ unit, min, max }: FieldProps): boolean =>
      typeof percentOf(
        { kind: as, ...field.vis, options },
        {
          unit: unitOf(unit ?? field.vis.unit ?? { id: 'none' }),
          min: min ?? null,
          max: max ?? null,
        },
      ) === 'string';
    const bounded = (field.vis.fields?.overrides ?? []).filter(
      ({ set }) =>
        (coloured || as === 'line') &&
        set.thresholds === undefined &&
        // A unit alone can take a stat's limits away; of a dial it is said below.
        (set.min !== undefined || set.max !== undefined || (as === 'stat' && percent)) &&
        (!percent || crossed(set)),
    );
    if (
      (shares || percent) &&
      bounded.length > 0 &&
      (field.ranged || steps.thresholds !== undefined)
    )
      to.say('overrideValues', {
        count: bounded.length,
        what: 'thresholds in percent of its own limits',
      });
    // The source judges a value of any unit by them; here one of another unit than the panel's isn't.
    const tiles = as === 'gauge' || as === 'bargauge';
    const apart = (field.vis.fields?.overrides ?? []).filter(
      (o) => tiles && o.set.unit !== undefined && !panelApplies(field.vis.unit, o.set.unit),
    );
    // Percents are of its own limits, if it has both; else values of the panel's are its own.
    const unjudged = apart.filter(
      ({ set }) =>
        set.thresholds === undefined &&
        !(percent && set.min !== undefined && set.max !== undefined),
    );
    if (unjudged.length > 0 && steps.thresholds !== undefined)
      to.say('overrideValues', { count: unjudged.length, what: 'thresholds of another unit' });
    const limited = (o: { readonly set: FieldProps }): boolean =>
      (options.min === undefined || o.set.min !== undefined) &&
      (options.max === undefined || o.set.max !== undefined);
    const cut = apart.filter((o) => !limited(o)).length;
    if (cut > 0) to.say('overrideDropped', { count: cut, what: 'limits of another unit' });
    const instantKind = ['stat', 'gauge', 'barchart', 'pie', 'bargauge', 'histogram'].includes(as);
    if (instantKind && instant) options.queryType = 'instant';
    else if (
      instantKind &&
      part.refs.some((r) =>
        ready.some((q) => q.source.instant && part.sources.get(q.source.ref) === r.ref),
      )
    )
      to.say('instantMixed');
    const few = number(raw, 'maxDataPoints');
    if (!instant && few !== null && few <= FEW_POINTS && (options.reducer ?? 'last') !== 'last') {
      to.say('reducerPoints', { reducer: options.reducer ?? '' });
    }
    const name = part.refs.length === 1 ? part.refs[0]?.legendFormat : undefined;
    return {
      kind: as,
      ...field.vis,
      ...(steps.thresholds === undefined ? {} : { thresholds: steps.thresholds }),
      ...(legend === undefined ? {} : { legend }),
      ...(name === undefined ? {} : { legendFormat: name }),
      ...(Object.keys(options).length === 0 ? {} : { options }),
    };
  }
}
