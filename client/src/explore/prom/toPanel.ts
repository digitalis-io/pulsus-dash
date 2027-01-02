/**
 * What the PromQL page shows as a panel of a board (SRF-082) that draws the same: the server plans both alike, so what differs
 * between the two is written down here. The label filters of the address become conditions in the text, a counter drawn as it is
 * gets brackets, which keep the server from its rate, and the lines of a top are chosen as they were on the page. Pure.
 */
import type { LabelFilter } from '../../api/types';
import type { NewPanel } from '../../boards/addPanel';
import { MAX_PANEL_QUERIES, QUERY_REFS, type QueryRef } from '../../boards/panelQueries';
import { FIELD_KIND_PROPS } from '../../boards/fields';
import { mayRank, rankedKind, type RankBy } from '../../boards/rank';
import { choicesOf, shownOnPage, type Shown } from '../../boards/shown';
import { canonicalJson } from '../../boards/spec';
import type { PromReading, Selector } from '../../editor/lang/promql/read';
import { quote } from '../../editor/lang/strings';
import { tb } from '../../i18n/messages.addToBoard';
import type { Unit } from '../../i18n/format';
import type { ExploreResult, VisParam } from '../../vis/autovis';
import { isLegendFormat } from '../../vis/legendFormat';
import { isUnitSuffix, UNIT_CATALOGUE, type PanelUnit } from '../../vis/units';
import { titleOf } from '../saved/promName';
import type { SortState } from '../seriesRows';
import { groupsOf, reading } from './asked';
import { cutOf } from './gather';
import { isOfSeveral, type DrawnNow, type DrawnQuery } from './nowDrawn';

/** What the page has beside its queries. */
export interface PageNow {
  /** The label filters of the address. */
  readonly filters: readonly LabelFilter[];
  /** Where a line shows a limit. */
  readonly line: number | null;
  /** The kind that was chosen. */
  readonly vis: VisParam;
  readonly rank: RankBy;
  /** How many series show, as it was chosen; absent: as the page has it by itself. */
  readonly shown?: Shown | undefined;
  /** How the table of its series is sorted. */
  readonly sort: SortState;
}

/** The queries that a panel takes along: those that are run and shown, whether or not they have answered. */
export const forPanel = (now: DrawnNow): readonly DrawnQuery[] =>
  now.queries.filter((q) => !['blank', 'hidden', 'unrun'].includes(q.state));

/** Why the page can't be put on a board just now, and because of which query; null: it can. */
export function whyNoPanel(now: DrawnNow): {
  readonly why: 'most' | 'text' | 'reading' | 'stopped' | 'failed';
  readonly letter: string;
} | null {
  const all = forPanel(now);
  if (all.length > MOST_ON_PANEL) return { why: 'most', letter: '' };
  const text = all.find((q) => q.shown?.result.kind === 'string');
  if (text !== undefined && isOfSeveral(now.queries)) return { why: 'text', letter: text.letter };
  // The kind of chart, the unit and the axis come with the answer: without it the panel would keep a guess.
  const out = all.find((q) => q.state === 'reading');
  if (out !== undefined) return { why: 'reading', letter: out.letter };
  const stopped = all.find((q) => q.state === 'stopped');
  if (stopped !== undefined) return { why: 'stopped', letter: stopped.letter };
  const failed = all.find((q) => !q.isOwn);
  return failed === undefined ? null : { why: 'failed', letter: failed.letter };
}

const PLAIN_LABEL = /^[A-Za-z_]\w*$/;

/** Where a condition goes in a selector, and what stands before it. */
function placeIn(text: string, s: Selector): readonly [at: number, before: string, after: string] {
  if (s.braces === null) return [s.nameAt?.to ?? s.core.to, '{', '}'];
  const inside = [...s.matchers, s.nameAt].flatMap((x) =>
    x !== null && x.from > (s.braces?.from ?? 0) ? [x.to] : [],
  );
  return inside.length === 0 ? [s.braces.from + 1, '', ''] : [Math.max(...inside), ',', ''];
}

/** `text` with each filter as a condition of every selector, as the server applies them; null when it doesn't parse, or can't be
 * taken apart to put them in. */
export function withFilters(text: string, filters: readonly LabelFilter[]): string | null {
  const r = reading(text);
  // Too long to be read here; the server reads it.
  if (r.deep) return filters.length > 0 ? null : text;
  if (r.root === null) return null;
  let out = text;
  for (const s of [...r.selectors].sort((a, b) => b.core.from - a.core.from)) {
    const more = filters.filter(
      (f) => !s.matchers.some((m) => m.label === f.key && m.op === '=' && m.value === f.value),
    );
    if (more.length === 0) continue;
    const [at, before, after] = placeIn(text, s);
    const words = more
      .map((f) => `${PLAIN_LABEL.test(f.key) ? f.key : quote(f.key)}=${quote(f.value)}`)
      .join(',');
    out = out.slice(0, at) + before + words + after + out.slice(at);
  }
  return reading(out).root === null ? null : out;
}

/** A selector alone in brackets: the server takes only a bare one for a counter to draw the rate of. */
function asItIs(text: string): string {
  const { root } = reading(text);
  if (root?.kind !== 'selector') return text;
  return `${text.slice(0, root.from)}(${text.slice(root.from, root.to)})${text.slice(root.to)}`;
}

/**
 * `text` with the cut of its answer as a board keeps it, a top round the whole: it has the same lines then. The rate that the
 * server draws of a bare counter must stand in it, and a text that chooses a top itself stays as it is (`keepsCut`).
 */
function withTop(text: string, k: number, isRated: boolean): string {
  const { root } = reading(text);
  const rated =
    isRated && root?.kind === 'selector'
      ? `rate(${text.slice(root.from, root.to)}[$__rate_interval])`
      : text.trim();
  // A comment would hide the bracket.
  return `topk(${String(k)}, ${rated}${rated.includes('#') ? '\n' : ''})`;
}

/**
 * How many series a panel shows as the page does, out of all that its queries give (VIZ-153); undefined: all, or the kind has
 * no such choice, or a source doesn't give all series and chooses itself (`withTop`).
 */
export function shownOnPanel(now: DrawnNow, p: Pick<PageNow, 'vis' | 'shown'>): Shown | undefined {
  if (!choicesOf(now.kind ?? p.vis).includes('top10')) return undefined;
  const cuts = forPanel(now).flatMap((q) => cutOf(q) ?? []);
  const shown = shownOnPage(p.vis, p.shown);
  if (shown === 'all' || (p.shown === undefined && cuts.length === 0)) return undefined;
  return shown !== 'range' && cuts.some((c) => c.partial) ? undefined : shown;
}

/** Whether a panel can have the cut of a query's answer in its text. */
export const keepsCut = (text: string): boolean => !mayRank(text);

/** The stored unit that a board draws as `u`. `isRated`: the server draws the rate, and a board the unit for each second. */
function storedUnit(u: Unit, isRated: boolean): PanelUnit | undefined {
  // Without a unit a rate would be so many a second; a plain number stays one.
  if (u.kind === 'none') return isRated ? { id: 'none' } : undefined;
  const same = canonicalJson(u);
  const entry = UNIT_CATALOGUE.find((e) => e.unit !== null && canonicalJson(e.unit) === same);
  if (entry !== undefined) return { id: entry.id };
  return u.kind === 'suffix' && isUnitSuffix(u.suffix)
    ? { id: 'custom', suffix: u.suffix }
    : undefined;
}

/** The names of the lines, as the table has them: by what they are grouped by, when they have no other label. */
function namesOf(r: PromReading, result: ExploreResult | undefined): string | undefined {
  if (result?.kind !== 'series' || result.series.length === 0) return undefined;
  const groups = groupsOf(r.root);
  if (groups.length === 0 || !groups.every((l) => PLAIN_LABEL.test(l))) return undefined;
  if (!result.series.every((s) => Object.keys(s.labels).every((l) => groups.includes(l))))
    return undefined;
  const format =
    groups.length === 1 ? `{{${groups[0] ?? ''}}}` : groups.map((l) => `${l}: {{${l}}}`).join(', ');
  return isLegendFormat(format) ? format : undefined;
}

const HAS_LEGEND: ReadonlySet<string> = new Set(['auto', 'line', 'bars']);

/** A panel holds no more queries than this. */
export const MOST_ON_PANEL = MAX_PANEL_QUERIES;

/** The letters that queries have on a panel: their own, or from A on when it doesn't have one of those. */
export function refsOf(letters: readonly string[]): readonly QueryRef[] {
  const own = QUERY_REFS.filter((r) => letters.includes(r));
  return own.length === letters.length ? own : QUERY_REFS.slice(0, letters.length);
}

/** One query as a panel has it; null when its filters can't be written into it. */
function queryOn(p: PageNow, q: DrawnQuery, kind: VisParam, isShown: boolean) {
  const filtered = withFilters(q.text, p.filters);
  if (filtered === null) return null;
  const answer = q.shown;
  const top = keepsCut(q.text) && !isShown ? cutOf(q) : undefined;
  const isRated = answer?.planned.rateApplied === true;
  const text =
    top !== undefined
      ? withTop(filtered, top.k, isRated)
      : !q.rate && answer?.planned.rateCandidate !== false
        ? asItIs(filtered)
        : filtered;
  // On the page a kind that shows one value a line runs a top as it is written; on a board it would rank by that value.
  const rank: RankBy = top?.by ?? (rankedKind(p.vis) ? p.rank : 'step');
  const isDefault = rankedKind(kind) && rank === 'mean';
  const unit =
    answer === null || q.units === null
      ? undefined
      : storedUnit(q.units.value, isRated && top === undefined && kind !== 'heatmap');
  return {
    query: {
      lang: 'promql' as const,
      text,
      ...(isDefault || !mayRank(text) ? {} : { rankBy: rank }),
    },
    unit,
    isRated: isRated && top === undefined,
    side: q.side,
    legendFormat: kind === 'heatmap' ? undefined : namesOf(reading(q.text), answer?.result),
  };
}
type OnPanel = NonNullable<ReturnType<typeof queryOn>>;

const isSame = (a: PanelUnit | undefined, b: PanelUnit | undefined): boolean =>
  canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** The unit of the panel, and what single queries have of their own. */
function unitsOf(queries: readonly OnPanel[], refs: readonly QueryRef[], kind: VisParam) {
  const [first] = queries;
  const isOne = queries.every((q) => isSame(q.unit, first?.unit));
  if (kind === 'auto' || FIELD_KIND_PROPS[kind]?.set.includes('unit') !== true) {
    // One unit for all of them: plain numbers when it isn't that of each.
    const plain = queries.some((q) => q.isRated) ? ({ id: 'none' } as const) : undefined;
    return { unit: isOne ? first?.unit : plain, overrides: [] };
  }
  const overrides = queries.flatMap((q, i) => {
    const ref = refs[i];
    if (ref === undefined || isSame(q.unit, first?.unit)) return [];
    const set = {
      unit: q.unit ?? { id: 'none' as const },
      // Else the board would choose it by the unit.
      ...(kind === 'line' && q.side !== null ? { axisPlacement: q.side } : {}),
    };
    return [{ match: { by: 'query' as const, ref }, set }];
  });
  return { unit: first?.unit, overrides };
}

/** The panel; null when it can't be made now (`whyNoPanel`), a text doesn't parse, or its filters can't be written into it. */
export function panelOf(now: DrawnNow, p: PageNow): NewPanel | null {
  if (whyNoPanel(now) !== null) return null;
  const all = forPanel(now);
  // What Auto chose: a board's Auto may choose otherwise.
  const kind = now.kind ?? p.vis;
  const shown = shownOnPanel(now, p);
  const queries = all.flatMap((q) => queryOn(p, q, kind, shown !== undefined) ?? []);
  const [first] = queries;
  if (first === undefined || queries.length < all.length) return null;
  const isOne = queries.length === 1;
  const refs = refsOf(all.map((q) => q.letter));
  const { unit, overrides } = unitsOf(queries, refs, kind);
  const limit = kind === 'line' || kind === 'bars' ? p.line : null;
  return {
    title: titleOf(all.map((q) => reading(q.text))),
    ...(isOne
      ? { query: first.query }
      : {
          queries: queries.map((q, i) => ({
            ref: refs[i] ?? 'A',
            ...q.query,
            ...(q.legendFormat === undefined ? {} : { legendFormat: q.legendFormat }),
          })),
        }),
    vis: {
      kind,
      ...(shown === undefined || shown === 'all' ? {} : { shown }),
      ...(unit === undefined ? {} : { unit }),
      ...(overrides.length === 0 ? {} : { fields: { overrides } }),
      ...(limit !== null
        ? {
            thresholds: {
              direction: 'above' as const,
              steps: [{ value: limit, state: 'degraded' as const, label: tb('limit') }],
            },
          }
        : {}),
      ...(HAS_LEGEND.has(kind)
        ? {
            legend: {
              mode: 'table' as const,
              placement: 'right' as const,
              sort: {
                by: p.sort.column,
                order: p.sort.direction === 'ascending' ? ('asc' as const) : ('desc' as const),
              },
            },
          }
        : {}),
      ...(!isOne || first.legendFormat === undefined ? {} : { legendFormat: first.legendFormat }),
    },
  };
}
