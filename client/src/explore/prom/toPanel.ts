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
import { canonicalJson, MAX_TITLE } from '../../boards/spec';
import type { PlannedQuery } from '../../data/decode';
import type { PromReading, Selector } from '../../editor/lang/promql/read';
import { quote } from '../../editor/lang/strings';
import { tb } from '../../i18n/messages.addToBoard';
import type { Unit } from '../../i18n/format';
import type { ExploreResult, VisKind, VisParam } from '../../vis/autovis';
import { isLegendFormat } from '../../vis/legendFormat';
import { isUnitSuffix, UNIT_CATALOGUE, type PanelUnit, type PanelUnits } from '../../vis/units';
import type { SortState } from '../seriesRows';
import { groupsOf, reading } from './asked';
import { nameOf, scalesOf } from './several';

export interface SeenQuery {
  /** On the page. */
  readonly letter: string;
  /** The query that runs. */
  readonly text: string;
  /** False: a bare counter is drawn as it is (`rate=off`). */
  readonly rate: boolean;
  /** The answer to `text`; null: none yet. */
  readonly drawn: {
    readonly planned: Pick<PlannedQuery, 'rateApplied' | 'rateCandidate'>;
    readonly result: ExploreResult;
    readonly vis: VisKind | null;
    readonly units: PanelUnits;
  } | null;
}

export interface Seen extends SeenQuery {
  /** The queries after it. */
  readonly others?: readonly SeenQuery[];
  /** The label filters of the address. */
  readonly filters: readonly LabelFilter[];
  /** Where a line shows a limit. */
  readonly line?: number | null;
  readonly vis: VisParam;
  readonly rank: RankBy;
  /** How the table of its series is sorted. */
  readonly sort: SortState;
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

/** "a_total / b_total by route", those of several queries one after the other. */
function titleOf(all: readonly PromReading[]): string {
  const titles = all.map((r) => {
    const what = nameOf(r.text);
    const groups = r.selectors.some((x) => x.metric !== null) ? groupsOf(r.root) : [];
    return r.selectors.every((x) => x.metric === null) && all.length === 1
      ? ''
      : groups.length === 0
        ? what
        : tb('title.by', { what, by: groups.join(', ') });
  });
  const title = Array.from([...new Set(titles)].join(', '));
  return title.length <= MAX_TITLE ? title.join('') : `${title.slice(0, MAX_TITLE - 1).join('')}…`;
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
function queryOn(s: Seen, q: SeenQuery, kind: VisParam) {
  const filtered = withFilters(q.text, s.filters);
  if (filtered === null) return null;
  const text = !q.rate && q.drawn?.planned.rateCandidate !== false ? asItIs(filtered) : filtered;
  // On the page a kind that shows one value a line runs a top as it is written; on a board it would rank by that value.
  const rank: RankBy = rankedKind(s.vis) ? s.rank : 'step';
  const isDefault = rankedKind(kind) && rank === 'mean';
  const unit =
    q.drawn === null
      ? undefined
      : storedUnit(q.drawn.units.value, q.drawn.planned.rateApplied && kind !== 'heatmap');
  return {
    query: {
      lang: 'promql' as const,
      text,
      ...(isDefault || !mayRank(text) ? {} : { rankBy: rank }),
    },
    unit,
    legendFormat: kind === 'heatmap' ? undefined : namesOf(reading(q.text), q.drawn?.result),
  };
}

const isSame = (a: PanelUnit | undefined, b: PanelUnit | undefined): boolean =>
  canonicalJson(a ?? null) === canonicalJson(b ?? null);

/**
 * The unit of the panel, and what single queries have of their own. A query without an answer gets neither a unit nor an
 * axis: nobody knows them, and the panel would keep a guess.
 */
function unitsOf(
  all: readonly SeenQuery[],
  queries: readonly { readonly unit: PanelUnit | undefined }[],
  refs: readonly QueryRef[],
  kind: VisParam,
) {
  const known = all.flatMap((q, i) => {
    const [ref, unit] = [refs[i], queries[i]?.unit];
    return q.drawn === null || ref === undefined ? [] : [{ ref, text: q.text, unit, ...q.drawn }];
  });
  const [first] = known;
  const isAll = known.length === all.length;
  const hasOwn = kind !== 'auto' && FIELD_KIND_PROPS[kind]?.set.includes('unit') === true;
  if (!hasOwn) {
    // One unit for all of them: plain numbers when it isn't that of each.
    if (isAll && known.every((q) => isSame(q.unit, first?.unit)))
      return { unit: first?.unit, overrides: [] };
    const isRated = known.some((q) => q.planned.rateApplied);
    return { unit: isRated ? ({ id: 'none' } as const) : undefined, overrides: [] };
  }
  const unit = isAll ? first?.unit : undefined;
  // Numbers in another unit than the first query's stand on the right, as on the page.
  const { onRight } = scalesOf(known.map((q) => ({ unit: q.units.value, metric: nameOf(q.text) })));
  const overrides = known.flatMap((q, i) => {
    const set = {
      ...(isSame(q.unit, unit) ? {} : { unit: q.unit ?? { id: 'none' as const } }),
      ...(kind === 'line' && onRight[i] === true ? { axisPlacement: 'right' as const } : {}),
    };
    return Object.keys(set).length === 0
      ? []
      : [{ match: { by: 'query' as const, ref: q.ref }, set }];
  });
  return { unit, overrides };
}

/** The panel; null when a text doesn't parse, or its filters can't be written into it. */
export function panelOf(s: Seen): NewPanel | null {
  const all = [s, ...(s.others ?? [])];
  // What Auto chose, whichever has an answer: a board's Auto may choose otherwise.
  const kind = all.find((q) => q.drawn !== null)?.drawn?.vis ?? s.vis;
  const queries = all.flatMap((q) => queryOn(s, q, kind) ?? []);
  const [first] = queries;
  if (first === undefined || queries.length < all.length || queries.length > MOST_ON_PANEL)
    return null;
  const isOne = queries.length === 1;
  const refs = refsOf(all.map((q) => q.letter));
  const { unit, overrides } = unitsOf(all, queries, refs, kind);
  const hasLimit = s.line != null && (kind === 'line' || kind === 'bars');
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
      ...(unit === undefined ? {} : { unit }),
      ...(overrides.length === 0 ? {} : { fields: { overrides } }),
      ...(hasLimit
        ? {
            thresholds: {
              direction: 'above' as const,
              steps: [{ value: s.line ?? 0, state: 'degraded' as const, label: tb('limit') }],
            },
          }
        : {}),
      ...(HAS_LEGEND.has(kind)
        ? {
            legend: {
              mode: 'table' as const,
              placement: 'right' as const,
              sort: {
                by: s.sort.column,
                order: s.sort.direction === 'ascending' ? ('asc' as const) : ('desc' as const),
              },
            },
          }
        : {}),
      ...(!isOne || first.legendFormat === undefined ? {} : { legendFormat: first.legendFormat }),
    },
  };
}
