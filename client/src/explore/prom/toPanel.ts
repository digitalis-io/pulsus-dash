/**
 * What the PromQL page shows as a panel of a board (SRF-082) that draws the same: the server plans both alike, so what differs
 * between the two is written down here. The label filters of the address become conditions in the text, a counter drawn as it is
 * gets brackets, which keep the server from its rate, and the lines of a top are chosen as they were on the page. Pure.
 */
import type { LabelFilter } from '../../api/types';
import type { NewPanel } from '../../boards/addPanel';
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

export interface Seen {
  /** The query that runs. */
  readonly text: string;
  /** The label filters of the address. */
  readonly filters: readonly LabelFilter[];
  /** False: a bare counter is drawn as it is (`rate=off`). */
  readonly rate: boolean;
  readonly vis: VisParam;
  readonly rank: RankBy;
  /** How the table of its series is sorted. */
  readonly sort: SortState;
  /** The answer to `text`; null: none yet. */
  readonly drawn: {
    readonly planned: Pick<PlannedQuery, 'rateApplied' | 'rateCandidate'>;
    readonly result: ExploreResult;
    readonly vis: VisKind | null;
    readonly units: PanelUnits;
  } | null;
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

/** "a_total / b_total by route" */
function titleOf(r: PromReading): string {
  const metrics = [...new Set(r.selectors.flatMap((s) => (s.metric === null ? [] : [s.metric])))];
  const groups = groupsOf(r.root);
  const what = metrics.join(' / ');
  const title =
    what === '' || groups.length === 0 ? what : tb('title.by', { what, by: groups.join(', ') });
  const all = Array.from(title);
  return all.length <= MAX_TITLE ? title : `${all.slice(0, MAX_TITLE - 1).join('')}…`;
}

const HAS_LEGEND: ReadonlySet<string> = new Set(['auto', 'line', 'bars']);

/** The panel; null when the text doesn't parse, or its filters can't be written into it. */
export function panelOf(s: Seen): NewPanel | null {
  const filtered = withFilters(s.text, s.filters);
  if (filtered === null) return null;
  const { drawn } = s;
  const isAsItIs = !s.rate && drawn?.planned.rateCandidate !== false;
  const text = isAsItIs ? asItIs(filtered) : filtered;
  const r = reading(s.text);
  // What Auto chose: a board's Auto may choose otherwise.
  const kind = drawn?.vis ?? s.vis;
  // On the page a kind that shows one value a line runs a top as it is written; on a board it would rank by that value.
  const rank: RankBy = rankedKind(s.vis) ? s.rank : 'step';
  const isDefault = rankedKind(kind) && rank === 'mean';
  const unit =
    drawn === null
      ? undefined
      : storedUnit(drawn.units.value, drawn.planned.rateApplied && kind !== 'heatmap');
  const legendFormat = kind === 'heatmap' ? undefined : namesOf(r, drawn?.result);
  return {
    title: titleOf(r),
    query: {
      lang: 'promql',
      text,
      ...(isDefault || !mayRank(text) ? {} : { rankBy: rank }),
    },
    vis: {
      kind,
      ...(unit === undefined ? {} : { unit }),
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
      ...(legendFormat === undefined ? {} : { legendFormat }),
    },
  };
}
