/**
 * `inspectorModel` (T25-003, T25-004, T25-009, T25-010, T25-015): one pure function renders every
 * target into the Inspector's fixed sections — header, value, details, labels, members, pivots,
 * query and actions — with the texts of T25 and mockup 41. Times are in the page's zone; a log time
 * is also its exact nanoseconds.
 */
import { exploreHrefFor } from '../boards/exploreLink';
import type { FieldFormat, Unit, VisKind } from '../engine/api';
import {
  formatClockMs,
  formatClockSpan,
  formatLogTime,
  formatTime,
  formatValue,
  formatZoneShort,
} from '../i18n/format';
import { t } from '../i18n/t';
import { LEVEL_NAME } from '../logs/levels';
import { formatField } from '../vis/fieldFormat';
import type { TableRowField } from '../vis/table/rowTargetTypes';
import { formatBoth, numberBeside, plainFormat } from '../vis/mappedLooks';
import {
  checkFilterKey,
  checkParamValue,
  MAX_FILTERS,
  type BoardFilter,
} from '../state/boardParams';
import { contextSearchString } from '../state/contextSearch';
import { DEFAULT_LOGS, writeLogsParams } from '../state/logsParams';
import { printTimeExpr } from '../state/timeExpr';
import { StateEncoding, type State } from '../theme/stateEncoding';
import { withoutCodes } from '../logs/codes';
import { accentOf, NO_ACCENT } from './accent';
import { binBody, pivotLabels } from './binModel';
import { geoModel } from './geoModel';
import { stateBody, stateMembers } from './stateModel';
import { logsSelector, pivotWindow } from './pivots';
import type {
  InspectorAction,
  InspectorEnv,
  InspectorFact,
  InspectorModel,
  InspectorTarget,
  InspectRequest,
  Labels,
  Pivot,
} from './types';

const NONE: Unit = { kind: 'none' };

/** The value in its unit; NaN reads "no value" (T25-004). */
const shown = (v: number, unit: Unit): string =>
  Number.isNaN(v) ? t('inspector.noValue') : formatValue(v, unit);

const byKey = (l: Labels): (readonly [string, string])[] =>
  Object.keys(l)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => [k, l[k] ?? ''] as const);

/** `2026-11-19 13:41:20.000 UTC`. */
const stamp = (ms: number, tz: string): string =>
  `${formatLogTime(ms, tz)} ${formatZoneShort(tz, ms)}`;

/** A crossed threshold: only these show the state's colour and glyph on the value (T25 §4.4). */
const CROSSED: readonly State[] = ['watch', 'degraded', 'failing'];

type Body = Omit<InspectorModel, 'heading' | 'members' | 'pivots' | 'query' | 'actions' | 'accent'>;

function body(req: InspectRequest, tz: string): Body {
  const { origin, target } = req;
  const unit = origin.unit ?? NONE;
  const title = origin.title;
  const announce = (value: string, at: number | string | null): string =>
    at === null
      ? t('inspector.announceNoTime', { title, value })
      : t('inspector.announce', {
          title,
          value,
          time: typeof at === 'string' ? at : formatTime(at, tz),
        });
  const base = { primaryKind: 'value' as const, primaryState: null, extraLabels: [] };
  switch (target.type) {
    case 'point': {
      // A line's series in its field format (#421, ADR-0071); missing: its no-value text.
      const f = origin.formats?.[target.key];
      // A bar over time covers a step (#849).
      const { span } = target;
      const clock =
        span === undefined
          ? formatClockMs(target.tMs, tz)
          : formatClockSpan(span.fromMs, span.toMs, tz);
      const primary =
        f === undefined
          ? shown(target.value, unit)
          : formatBoth(target.value, f, t('inspector.noValue'));
      return {
        ...base,
        subheading: clock,
        primary,
        ...asideOf(target.value, f),
        facts: [
          { label: t('inspector.fact.raw'), value: String(target.value) },
          span === undefined
            ? { label: t('inspector.fact.time'), value: stamp(target.tMs, tz) }
            : {
                label: t('inspector.fact.interval'),
                value: `${stamp(span.fromMs, tz)} – ${stamp(span.toMs, tz)}`,
              },
        ],
        labels: byKey(target.labels),
        announce: announce(primary, span === undefined ? target.tMs : clock),
        copyValue: String(target.value),
      };
    }
    case 'bucket': {
      const primary = shown(target.count, target.countUnit);
      const range =
        target.upper === Infinity
          ? t('inspector.range.gt', { lo: formatValue(target.lower ?? NaN, unit) })
          : target.lower === null
            ? t('inspector.range.le', { hi: formatValue(target.upper, unit) })
            : t('inspector.range.between', {
                lo: formatValue(target.lower, unit),
                hi: formatValue(target.upper, unit),
              });
      return {
        ...base,
        subheading: formatClockMs(target.tMs, tz),
        primary,
        facts: [
          { label: t('inspector.fact.range'), value: range },
          { label: t('inspector.fact.rawCount'), value: String(target.count) },
          ...(target.steps === undefined
            ? []
            : [
                {
                  label: t('inspector.fact.shownAs'),
                  value: t('chart.highestOf', { n: target.steps }),
                },
              ]),
          {
            label: t('inspector.fact.interval'),
            value: `${formatClockMs(target.tMs, tz)} – ${formatClockMs(target.toMs, tz)}`,
          },
        ],
        labels: [],
        announce: announce(primary, target.tMs),
        copyValue: String(target.count),
      };
    }
    case 'value': {
      const primary =
        target.format === undefined
          ? shown(target.value, unit)
          : formatBoth(target.value, target.format, t('inspector.noValue'));
      const facts: InspectorFact[] = [
        { label: t('inspector.fact.raw'), value: String(target.value) },
      ];
      if (target.tMs !== null) {
        facts.push({ label: t('inspector.fact.time'), value: stamp(target.tMs, tz) });
      }
      if (target.state !== null) {
        facts.push({
          label: t('inspector.fact.state'),
          value: t(StateEncoding[target.state].label),
        });
      }
      return {
        ...base,
        subheading: target.tMs === null ? '' : formatClockMs(target.tMs, tz),
        primary,
        ...asideOf(target.value, target.format),
        primaryState: target.state !== null && CROSSED.includes(target.state) ? target.state : null,
        facts,
        labels: byKey(target.labels),
        announce: announce(primary, target.tMs),
        copyValue: String(target.value),
      };
    }
    case 'mark': {
      // A bar is reduced over the window: no instant, its value in the target's unit (T25-002).
      const { mark, unit: u, window: w, unjudged = null } = target.target;
      const f = target.target.format ?? { unit: u, decimals: null, noValue: null };
      const primary = formatBoth(mark.value, f, t('chart.bar.noData'));
      const facts: InspectorFact[] = [
        { label: t('inspector.fact.raw'), value: String(mark.value) },
      ];
      // A gauge's or bullet's target and scale (T22-034, #431).
      const goal = target.target.target;
      if (goal !== undefined && goal !== null) {
        facts.push({ label: t('inspector.fact.target'), value: formatField(goal, plainFormat(f)) });
      }
      const sc = target.target.scale;
      if (sc !== undefined) {
        facts.push({
          label: t('inspector.fact.scale'),
          value: `${formatValue(sc.min, u)} – ${formatValue(sc.max, u)}`,
        });
      }
      if (mark.baseline !== null && Number.isFinite(mark.baseline)) {
        facts.push({ label: t('inspector.fact.baseline'), value: formatField(mark.baseline, f) });
      }
      if (mark.state !== null) {
        facts.push({ label: t('inspector.fact.state'), value: t(StateEncoding[mark.state].label) });
      } else if (unjudged !== null) {
        facts.push({ label: t('inspector.fact.state'), value: unjudged });
      }
      facts.push({ label: t('inspector.fact.seriesKey'), value: mark.key });
      facts.push({
        label: t('inspector.fact.reducedOver'),
        value: `${formatClockMs(w.fromMs, tz)} – ${formatClockMs(w.toMs, tz)}`,
      });
      return {
        ...base,
        subheading: '',
        primary,
        ...asideOf(mark.value, f),
        primaryState: mark.state !== null && CROSSED.includes(mark.state) ? mark.state : null,
        facts,
        labels: byKey(mark.labels),
        announce: announce(primary, null),
        copyValue: String(mark.value),
      };
    }
    case 'tableRow': {
      // A row (T22-026): its first value cell is the primary; every value cell is a fact, then
      // the row's worst state, over its texts too (T28-005); its label cells are the labels.
      const r = target.target;
      const values = r.fields.filter((f) => f.unit !== null);
      const first = values[0];
      const both = (f: TableRowField): string =>
        f.beside === null ? f.text : `${f.text} ${f.beside}`;
      const primary =
        first === undefined
          ? (r.fields[0]?.text ?? '')
          : first.value === null
            ? t('inspector.noValue')
            : both(first);
      const facts: InspectorFact[] = values.map((f) => ({
        label: f.header,
        value: f.value === null ? t('inspector.noValue') : both(f),
      }));
      if (r.worst !== null) {
        facts.push({ label: t('inspector.fact.state'), value: t(StateEncoding[r.worst].label) });
      }
      const time = r.interval?.fromMs ?? null;
      return {
        ...base,
        subheading: time === null ? '' : formatClockMs(time, tz),
        primary,
        ...(first === undefined || first.beside === null ? {} : { aside: first.beside }),
        primaryState:
          first?.state !== null && first !== undefined && CROSSED.includes(first.state)
            ? first.state
            : null,
        facts,
        labels: byKey(r.labels),
        announce: announce(primary, time),
        copyValue: first?.value === null || first === undefined ? primary : String(first.value),
      };
    }
    case 'stateRun':
      return stateBody(target.target, unit, tz, title, byKey(target.target.labels));
    case 'geo': {
      // `inspectorModel` renders geo targets through `geoModel` (T24 §4.13).
      const g = geoModel(target.target, unit, origin.panelId);
      return {
        subheading: g.subheading,
        primary: g.primary,
        primaryKind: g.primaryKind,
        primaryState: g.primaryState,
        facts: g.facts,
        labels: g.labels,
        extraLabels: g.extraLabels,
        announce: g.announce,
        copyValue: g.copyValue,
      };
    }
    case 'bin':
      return binBody(target.target, title);
    case 'logLine': {
      const ms = Number(target.tsNs / 1_000_000n);
      const level = t(LEVEL_NAME[target.level]);
      const line = withoutCodes(target.line);
      const extra: { title: 'Metadata' | 'Parsed'; labels: (readonly [string, string])[] }[] = [];
      if (target.metadata !== null) {
        extra.push({ title: 'Metadata', labels: byKey(target.metadata) });
      }
      if (target.parsed !== null) extra.push({ title: 'Parsed', labels: byKey(target.parsed) });
      return {
        subheading: formatClockMs(ms, tz),
        primary: line,
        primaryKind: 'line',
        primaryState: null,
        facts: [
          { label: t('inspector.fact.level'), value: level },
          {
            label: t('inspector.fact.time'),
            value: t('inspector.timeNs', { ns: target.tsNs.toString() }),
          },
          { label: t('inspector.fact.localTime'), value: stamp(ms, tz) },
        ],
        labels: byKey(target.labels),
        extraLabels: extra,
        announce: t('inspector.announceLog', {
          title,
          level: level.toLowerCase(),
          time: formatTime(ms, tz),
        }),
        copyValue: line,
      };
    }
  }
}

/** The vis Explore opens the target's query with. */
function visOf(target: InspectorTarget): VisKind | 'auto' {
  switch (target.type) {
    case 'point':
      return target.vis;
    case 'bucket':
      return 'heatmap';
    case 'value':
      return 'stat';
    case 'logLine':
      return 'auto';
    case 'mark': {
      // Explore draws no gauge or bullet: it opens their query on Auto (T22-034).
      const k = target.target.kind;
      return k === 'gauge' || k === 'bullet' ? 'auto' : k;
    }
    case 'geo':
    case 'tableRow':
    case 'bin':
      return 'auto';
    case 'stateRun':
      return 'stateTimeline';
  }
}

const absolute = (ms: number): string => printTimeExpr({ kind: 'absolute', ms });

/** "Carried: time[, filters] · Not carried yet: baseline" (plan #192 §3, §10 reading 1). */
const carried = (dropsFilters: boolean): string =>
  t('inspector.context.carried', {
    list: dropsFilters ? t('inspector.context.time') : t('inspector.context.timeFilters'),
  });

function disabled(id: Pivot['id'], label: string, reason: string): Pivot {
  return { id, label, href: null, reason, notCarried: [], context: [] };
}

/** A pair a Label filter chip can add: a valid `f=` key and value, not the metric name. */
function filterable([key, value]: readonly [string, string]): boolean {
  return key !== '__name__' && checkFilterKey(key) === null && checkParamValue(value) === null;
}

/** `filters` with `pair` set: a filter with its key is replaced in place, else it is appended. */
function withPair(filters: readonly BoardFilter[], pair: BoardFilter): BoardFilter[] {
  const i = filters.findIndex((f) => f.key === pair.key);
  return i === -1 ? [...filters, pair] : filters.map((f, j) => (j === i ? pair : f));
}

/**
 * The Label filter chips (T25 §4.3, T22 §4.3, #193): one per label pair of the target, in the
 * Labels section's order, each Explore on the origin's query with `f=<k>=<v>` added (replacing a
 * filter with that key; a pair already applied opens Explore as the Context has it, as after a bar
 * click). The metric name, a pair `f=` cannot hold and a new key past `MAX_FILTERS` get no chip;
 * with none, or no query, one disabled chip says why.
 */
function labelFilterPivots(
  req: InspectRequest,
  env: InspectorEnv,
  labels: readonly (readonly [string, string])[],
): Pivot[] {
  const { origin, target } = req;
  const { tenant, ctx } = env;
  const label = t('inspector.pivot.labelFilter');
  const q = origin.query;
  if (q === null) return [disabled('labelFilter', label, t('inspector.reason.explore'))];
  const out: Pivot[] = [];
  for (const pair of labels) {
    const [key, value] = pair;
    if (!filterable(pair)) continue;
    const filters = withPair(ctx.filters, { key, value });
    if (filters.length > MAX_FILTERS) continue;
    out.push({
      id: 'labelFilter',
      label: `${key}=${value}`,
      href: exploreHrefFor(tenant, q.lang, visOf(target), ctx.search, q.text, filters),
      reason: null,
      notCarried: [],
      context: [carried(false)],
      filter: { key, value },
    });
  }
  return out.length > 0 ? out : [disabled('labelFilter', label, t('inspector.reason.labelFilter'))];
}

function pivots(
  req: InspectRequest,
  env: InspectorEnv,
  labels: readonly (readonly [string, string])[],
): Pivot[] {
  const { origin, target } = req;
  const { tenant, ctx } = env;
  const out: Pivot[] = [];
  // Explore applies to a board only, and carries the board's filters, which it applies (T25-010).
  if (origin.surface === 'board') {
    const label = t('inspector.pivot.explore');
    const q = origin.query;
    out.push(
      q === null
        ? disabled('explore', label, t('inspector.reason.explore'))
        : {
            id: 'explore',
            label,
            href: exploreHrefFor(tenant, q.lang, visOf(target), ctx.search, q.text, ctx.filters),
            reason: null,
            notCarried: [],
            context: [carried(false)],
          },
    );
  }
  const logsLabel = t('inspector.pivot.logs');
  const sel = logsSelector(target, ctx.filters);
  if (sel.q === null) {
    out.push(disabled('logs', logsLabel, t('inspector.reason.logs')));
  } else {
    const w = pivotWindow(target, origin.window);
    const search = {
      ...ctx.search,
      from: absolute(w.fromMs),
      to: absolute(w.toMs),
      refresh: 'off' as const,
    };
    const rest = writeLogsParams([], { ...DEFAULT_LOGS, q: sel.q });
    const context = [carried(sel.notCarried.length > 0)];
    if (sel.notCarried.length > 0) {
      context.push(t('inspector.context.logs', { keys: sel.notCarried.join(', ') }));
    }
    for (const c of sel.conflicts) {
      const at = c.indexOf('=');
      context.push(
        t('inspector.context.conflict', { key: c.slice(0, at), value: c.slice(at + 1) }),
      );
    }
    out.push({
      id: 'logs',
      label: logsLabel,
      href: `/t/${tenant}/query/logql${contextSearchString(search, rest)}`,
      reason: null,
      notCarried: sel.notCarried,
      context,
    });
  }
  out.push(disabled('traces', t('inspector.pivot.traces'), t('inspector.reason.traces')));
  out.push(disabled('profiles', t('inspector.pivot.profiles'), t('inspector.reason.profiles')));
  out.push(disabled('entity', t('inspector.pivot.entity'), t('inspector.reason.entity')));
  out.push(...labelFilterPivots(req, env, labels));
  return out;
}

function actions(env: InspectorEnv): InspectorAction[] {
  const c = env.capabilities;
  return [
    {
      id: 'pin',
      label: t('inspector.action.pin'),
      reason: c.investigations ? null : t('inspector.actionReason.pin'),
    },
    {
      id: 'alert',
      label: t('inspector.action.alert'),
      reason: c.alerting ? null : t('inspector.actionReason.alert'),
    },
    {
      id: 'ai',
      label: t('inspector.action.ai'),
      reason: c.ai ? null : t('inspector.actionReason.ai'),
    },
  ];
}

/** The number that `formatBoth` puts beside a mapping's text; nothing for a value without one. */
function asideOf(v: number, f: FieldFormat | undefined): { readonly aside?: string } {
  const aside = f === undefined ? null : numberBeside(v, f);
  return aside === null ? {} : { aside };
}

/**
 * The sheet's model of `req` (T25 §5). `depth` is the view's place in the navigation stack (T25
 * §4.8): a geo view at depth d > 0 announces `Level ‹d + 1›: ` first (T25 §4.9); nothing else
 * depends on it.
 */
export function inspectorModel(req: InspectRequest, env: InspectorEnv, depth = 0): InspectorModel {
  // eslint-disable-next-line @typescript-eslint/no-meaningless-void-operator -- a stub until Part 4 lands
  void depth;
  const q = req.origin.query;
  const query =
    q === null ? null : ({ lang: q.lang === 'promql' ? 'PromQL' : 'LogQL', text: q.text } as const);
  const target = req.target;
  if (target.type === 'geo') {
    // T24 §4.13: a marker gets the T25 `mark` pivots over the origin window; the others none.
    const g = target.target;
    const gm = geoModel(g, req.origin.unit ?? NONE, req.origin.panelId, depth);
    return {
      ...gm,
      pivots: g.kind === 'marker' ? pivots(req, env, gm.labels) : [],
      query,
      actions: actions(env),
      accent: gm.primaryState === null ? NO_ACCENT : { kind: 'state', state: gm.primaryState },
    };
  }
  const b = body(req, env.timeZone);
  // A bin lists its series or member groups (T25-011); its chips are its group's raw labels.
  const bin = target.type === 'bin' ? target.target : null;
  return {
    heading: req.origin.title,
    ...b,
    members:
      target.type === 'stateRun' ? stateMembers(target.target) : bin === null ? null : bin.members,
    pivots: pivots(req, env, bin === null ? b.labels : pivotLabels(bin)),
    query,
    actions: actions(env),
    accent: accentOf(target, b.primaryState, req.origin.colours),
  };
}
