/** Choosing a metric: its name, and the steps that its type needs (T09 §4.9, "What is added for you"). */
import { baseOf, drawnAs, hasLabel, type Drawn } from './facts';
import { labelList, underQuantile, ungroup } from './group';
import { outputs } from './labels';
import { isTwoSided } from './sense';
import type { PromNode, RangeFn, Selector } from './read';
import type { Draft } from './rewrite';
import { dropUnits, isRate } from './unit';
import { quoteLike, writeMatchers } from './values';
import {
  hasSides,
  isAskedItself,
  isCounterFn,
  onlyKid,
  PICKS,
  RATE_WINDOW,
  refuse,
  type Work,
} from './work';
import { quote } from '../strings';

/** More series than this are put together. */
export const MOST_LINES = 60;

const PLAIN = /^[A-Za-z_:][\w:]*$/;
const WORDS = new Set([
  'on',
  'offset',
  'bool',
  'ignoring',
  'group_left',
  'group_right',
  'inf',
  'nan',
]);
/** Whether a metric's name can stand before the curly brackets. */
const isPlain = (name: string) => PLAIN.test(name) && !WORDS.has(name.toLowerCase());

/** A selector of a metric, as an edit writes it: `inside` are its conditions. */
export function selectorText(name: string, inside = ''): string {
  if (isPlain(name)) return inside === '' ? name : `${name}{${inside}}`;
  return `{${quote(name)}${inside === '' ? '' : `,${inside}`}}`;
}

/** Writes another name, in the place of the old one where there is one. */
function rename(w: Work, d: Draft, s: Selector, name: string): void {
  const names = s.matchers.filter((m) => m.label === '__name__');
  const [own, ...others] = names;
  if (own !== undefined) {
    writeMatchers(
      w,
      d,
      s,
      new Map([[own, { op: '=', value: name }], ...others.map((m) => [m, null] as const)]),
      [],
    );
    return;
  }
  const inBraces = s.braces !== null && s.nameAt !== null && s.nameAt.from >= s.braces.from;
  if (s.nameAt !== null && inBraces) {
    const old = w.text.slice(s.nameAt.from, s.nameAt.to);
    d.own(s, s.nameAt.from, s.nameAt.to, quoteLike(old, name));
    return;
  }
  const { braces } = s;
  const bare = isPlain(name);
  if (bare && s.nameAt !== null) d.own(s, s.nameAt.from, s.nameAt.to, name);
  else if (bare) {
    // `{}` has nothing more to say.
    const empty = braces !== null && s.matchers.length === 0;
    d.own(s, s.core.from, empty ? braces.to : s.core.from, name);
  } else {
    if (s.nameAt !== null) d.own(s, s.nameAt.from, s.nameAt.to, '');
    const comma = s.matchers.length > 0 ? ',' : '';
    if (braces === null) d.own(s, s.core.to, s.core.to, `{${quote(name)}}`);
    else d.own(s, braces.from + 1, braces.from + 1, quote(name) + comma);
  }
}

/** Whether all selectors are of one metric, or parts of one histogram. */
function isOneMetric(w: Work, all: readonly Selector[]): boolean {
  const names = [...new Set(all.map((s) => s.metric ?? ''))];
  if (names.length < 2) return true;
  return (
    names.every((n) => w.facts.typeOf(n) === 'histogram') && new Set(names.map(baseOf)).size === 1
  );
}

/** Which selectors a metric is written into. */
function targetsOf(w: Work, name: string, at: number | undefined): readonly Selector[] {
  if (at !== undefined) return [w.selector(at)];
  const all = w.selectors;
  if (all.length < 2) return all;
  const free = all.filter((s) => s.metric === null && !s.byHand);
  if (free.length > 0) return free;
  // The parts of a histogram differ by their names alone: any other metric would stand on both sides.
  const isParts = new Set(all.map((s) => s.metric)).size > 1;
  if (!isOneMetric(w, all) || (isParts && w.facts.typeOf(name) !== 'histogram'))
    return refuse('oneSide');
  return all;
}

/** The step directly round a selector, sides apart. */
const above = (w: Work, n: PromNode): PromNode | undefined => w.parents.get(n);

/** The steps set for the person round a piece, from the inside out. */
function autoRound(w: Work, s: PromNode, why: readonly string[]): PromNode[] {
  const out: PromNode[] = [];
  for (let n = above(w, s); n !== undefined; n = above(w, n)) {
    const a = w.autoOf(n);
    if (a === undefined || !why.includes(a.why)) break;
    out.push(n);
  }
  return out;
}

/** Takes the steps away that were set for the person round a selector. */
export function liftAuto(w: Work, at: number, why: readonly string[] = ['kind', 'many']): void {
  dropUnits(w, autoRound(w, w.selector(at), why).filter(isRate));
  const round = autoRound(w, w.selector(at), why);
  if (round.length === 0) return;
  w.change((d) => {
    for (const n of round) liftStep(d, n);
  });
  settle(w, at);
}

/** A step goes, with the window that it needed. */
export function liftStep(d: Draft, n: PromNode): void {
  if (n.kind === 'range') {
    if (n.sub === null && n.of.kind === 'selector') dropWindow(d, n.of);
    if (n.sub?.mods != null) refuse('hand');
    d.lift(n, n.of);
    return;
  }
  const kid = hasSides(n) ? (n.group?.many === 'right' ? n.right : n.left) : onlyKid(n);
  if (kid === null || (n.kind === 'hand' && n.why !== 'minus')) refuse('hand');
  d.lift(n, kid);
}

export function dropWindow(d: Draft, s: Selector): void {
  if (s.window !== null) d.own(s, s.window.from, s.window.to, '');
}

/** `max_over_time(x[1h:])` of a bare selector is `max_over_time(x[1h])`. */
export function settle(w: Work, at: number): void {
  const s = w.selector(at);
  const p = above(w, s);
  if (p?.kind !== 'range' || p.sub === null || p.sub.step !== null || p.sub.mods !== null) return;
  if (s.outer.from < s.from) return;
  const { from, to } = p.sub;
  w.change((d) => {
    d.own(p, from, to, '');
    d.own(s, s.core.to, s.core.to, `[${w.text.slice(p.window.from, p.window.to)}]`);
  });
}

/** The window goes from the selector to a subquery, so that a step can stand between. */
function toSubquery(w: Work, d: Draft, p: RangeFn, s: Selector): void {
  const window = w.text.slice(p.window.from, p.window.to);
  dropWindow(d, s);
  d.own(p, s.outer.to, s.outer.to, `[${window}:]`);
}

/** Writes the rate of a counter where it belongs; false when it is there, or doesn't belong. */
export function addRate(
  w: Work,
  d: Draft,
  s: Selector,
  step: { fn: string; window: string; why?: 'kind' },
): boolean {
  const p = above(w, s);
  if (isCounterFn(p)) return false;
  if (p?.kind === 'range' && p.sub === null) toSubquery(w, d, p, s);
  else if (s.window !== null) return false;
  d.own(s, s.core.to, s.core.to, `[${step.window}]`);
  d.wrap(s, {
    before: `${step.fn}(`,
    after: ')',
    ...(step.why === undefined ? {} : { auto: step.why }),
  });
  return true;
}

const PERCENTILE = '0.95';

/** Whether the lines of a piece themselves are paired with those of another side. */
function isPairedAlone(w: Work, leaf: PromNode): boolean {
  for (let n = above(w, leaf); n !== undefined; n = above(w, n)) {
    if (n.kind === 'aggregate' && !PICKS.has(n.fn)) return false;
    if (hasSides(n)) return true;
  }
  return false;
}

/** The aggregation that has `le` for a percentile, if there is one below it. */
function addPercentile(w: Work, at: number, labels: readonly string[]): void {
  const s = w.selector(at);
  const under = underQuantile(w, s);
  if (isAskedItself(w, s) && !under) return;
  w.change((d) => {
    addRate(w, d, s, { fn: 'rate', window: RATE_WINDOW, why: 'kind' });
  });
  const inner = w.selector(at);
  const p = above(w, inner);
  const leaf: PromNode = isCounterFn(p) ? p : inner;
  // The labels that aggregations round it need are kept inside.
  const names: string[] = ['le', ...labels];
  let grouped = false;
  for (let n = above(w, leaf); n !== undefined; n = above(w, n)) {
    if (n.kind === 'call' && n.fn === 'histogram_quantile') break;
    if (n.kind !== 'aggregate') continue;
    grouped ||= under && !PICKS.has(n.fn);
    if (n.grouping?.how === 'by') names.push(...n.grouping.names.filter((x) => !names.includes(x)));
  }
  // The sum takes away the labels by which lines of two sides find each other.
  if (!grouped && isPairedAlone(w, leaf)) refuse('unpaired');
  if (under) {
    if (!grouped)
      w.change((d) => {
        d.wrap(leaf, { before: 'sum by (le) (', after: ')', auto: 'kind' });
      });
    return;
  }
  w.change((d) => {
    d.wrap(leaf, { before: `sum by ${labelList(names)} (`, after: ')', auto: 'kind' });
    d.wrap(leaf, { before: `histogram_quantile(${PERCENTILE}, `, after: ')', auto: 'kind' });
  });
}

/** What the type of a metric needs. */
function dress(w: Work, at: number, kind: Drawn, labels: readonly string[]): void {
  const s = w.selector(at);
  if (kind === 'bucket') {
    addPercentile(w, at, labels);
    return;
  }
  if (kind === 'counter' && w.rate && !isAskedItself(w, s))
    w.change((d) => {
      addRate(w, d, s, { fn: 'rate', window: RATE_WINDOW, why: 'kind' });
    });
}

/** Puts too many lines together, unless a step does so already. */
function gather(w: Work, at: number, kind: Drawn): void {
  const s = w.selector(at);
  const series = s.metric === null ? null : w.facts.seriesOf(s.metric);
  if (series === null || series <= MOST_LINES || isAskedItself(w, s) || kind === 'bucket') return;
  for (let n = above(w, s); n !== undefined; n = above(w, n))
    if (n.kind === 'aggregate' || isTwoSided(n) || n.kind === 'hand') return;
  w.change((d) => {
    const p = above(w, s);
    let leaf: PromNode = s;
    if (isCounterFn(p)) leaf = p;
    else if (p?.kind === 'range' && p.sub === null) toSubquery(w, d, p, s);
    else if (s.window !== null) return;
    d.wrap(leaf, { before: `${kind === 'counter' ? 'sum' : 'avg'}(`, after: ')', auto: 'many' });
  });
}

/**
 * An aggregation that is there only to hold the labels to group by follows the type: amounts add up, levels have an
 * average, and a percentile has the labels inside.
 */
function regroup(w: Work, at: number, kind: Drawn): readonly string[] {
  const s = w.selector(at);
  const p = above(w, s);
  const g = isCounterFn(p) ? above(w, p) : p;
  if (g?.kind !== 'aggregate' || w.autoOf(g)?.why !== 'group' || g.grouping === null) return [];
  const word = kind === 'counter' ? 'sum' : 'avg';
  const { names } = g.grouping;
  if (kind !== 'bucket' && (g.fn === word || kind === 'unknown')) return [];
  if (kind === 'bucket' && underQuantile(w, g)) return [];
  w.change((d) => {
    d.lift(g, g.of);
    if (kind !== 'bucket')
      d.wrap(g, { before: `${word} by ${labelList(names)} (`, after: ')', auto: 'group' });
  });
  return kind === 'bucket' ? names : [];
}

/** Takes away what the new type doesn't fit: a rate of a gauge, a percentile of anything but a histogram. */
function undress(w: Work, at: number, kind: Drawn): void {
  if (kind === 'unknown') return;
  const s = w.selector(at);
  const p = above(w, s);
  if (kind === 'gauge' && isCounterFn(p)) {
    w.say('stepWent', { fn: p.fn });
    w.change((d) => {
      liftStep(d, p);
    });
    settle(w, at);
  }
  if (kind === 'bucket') return;
  for (let n = above(w, w.selector(at)); n !== undefined; n = above(w, n)) {
    if (n.kind !== 'call' || n.fn !== 'histogram_quantile') continue;
    const call = n;
    w.say('stepWent', { fn: call.fn });
    w.change((d) => {
      // `le` was only for the percentile.
      for (let k = above(w, w.selector(at)); k !== undefined && k !== call; k = above(w, k)) {
        const g = k.kind === 'aggregate' ? k.grouping : null;
        const i = g?.how === 'by' ? g.names.indexOf('le') : -1;
        const item = g?.items[i];
        if (g === null || item === undefined || k.kind !== 'aggregate') continue;
        const before = g.items[i - 1];
        const after = g.items[i + 1];
        if (before !== undefined) d.own(k, before.to, item.to, '');
        else if (after !== undefined) d.own(k, item.from, after.from, '');
        else if (g.after) d.own(k, k.body.to, g.to, '');
        else d.own(k, k.nameAt.to, g.to + w.text.slice(g.to).search(/\S|$/), '');
      }
      liftStep(d, call);
    });
    return;
  }
}

export interface MetricEdit {
  readonly do: 'metric';
  readonly name: string;
  readonly at?: number;
}

/** What a selector of the metric is named: a histogram has its series under `_bucket`. */
function nameFor(w: Work, name: string, old: Selector, several: boolean): string {
  if (drawnAs(name, w.facts) !== 'histogram') return name;
  const part = several && old.metric !== null ? /_(?:sum|count)$/.exec(old.metric)?.[0] : undefined;
  return `${name}${part ?? '_bucket'}`;
}

export function editMetric(w: Work, e: MetricEdit): void {
  if (e.name === '') refuse('noMetric');
  w.begin();
  const targets = targetsOf(w, e.name, e.at).map((s) => s.index);
  if (targets.length === 0) refuse('hand');
  for (const at of targets) one(w, at, e.name, targets.length > 1);
}

function one(w: Work, at: number, name: string, several: boolean): void {
  const old = w.selector(at);
  if (old.byHand) refuse('hand');
  const next = nameFor(w, name, old, several);
  if (next === old.metric) return;
  const was = old.metric === null ? null : drawnAs(old.metric, w.facts);
  const kind = drawnAs(next, w.facts);
  checkPairs(w, old, next);
  const wide = (w.facts.seriesOf(next) ?? 0) > MOST_LINES;
  const many = autoRound(w, old, ['kind', 'many']).some((n) => w.autoOf(n)?.why === 'many');
  // The same type needs the same steps.
  const same = was === kind;
  if (!same) {
    // Neither a level nor a percentile is so much each second.
    const rate = above(w, old);
    if ((kind === 'gauge' || kind === 'bucket') && isRate(rate)) dropUnits(w, [rate]);
    liftAuto(w, at);
  } else if (many && !wide) {
    w.change((d) => {
      for (const n of autoRound(w, w.selector(at), ['kind', 'many']))
        if (w.autoOf(n)?.why === 'many') liftStep(d, n);
    });
    settle(w, at);
  }
  w.change((d) => {
    const s = w.selector(at);
    const labels = w.facts.labelsOf(next);
    const gone = s.matchers.filter(
      (m) => m.label !== '__name__' && labels !== null && !labels.includes(m.label),
    );
    for (const m of gone) w.say('filterWent', { label: m.label });
    if (gone.length > 0) writeMatchers(w, d, s, new Map(gone.map((m) => [m, null])), []);
  });
  w.change((d) => {
    rename(w, d, w.selector(at), next);
  });
  undress(w, at, kind);
  const labels = same ? [] : regroup(w, at, kind);
  if (!same) dress(w, at, kind, labels);
  dropGroups(w, at, next);
  gather(w, at, kind);
}

/** The labels to group by that the new metric hasn't go. */
function dropGroups(w: Work, at: number, name: string): void {
  if (w.facts.labelsOf(name) === null) return;
  const lost = new Set<string>();
  for (let n = above(w, w.selector(at)); n !== undefined; n = above(w, n)) {
    if (n.kind !== 'aggregate' || n.grouping?.how !== 'by') continue;
    const { of } = n;
    for (const l of n.grouping.names)
      if (l !== 'le' && outputs(of, l, w.facts) === false) lost.add(l);
  }
  for (const l of lost) {
    ungroup(w, l);
    w.say('groupsWent', { label: l });
  }
}

/** A metric that stands in a join must have the labels it is joined by. */
function checkPairs(w: Work, s: Selector, next: string): void {
  const labels = w.facts.labelsOf(next);
  for (let n = above(w, s); n !== undefined; n = above(w, n)) {
    if (!hasSides(n) || n.match?.how !== 'on') continue;
    const names = n.match.names;
    if (labels === null && names.length > 0) refuse('labelsUnknown');
    if (names.some((x) => hasLabel(s, x, w.facts) !== false && labels?.includes(x) !== true))
      refuse('noLabel');
  }
}

/** The metric goes, with the steps that were only there for it. */
export function clearMetric(w: Work): void {
  const named = w.selectors.filter((s) => s.metric !== null);
  if (named.length === 0) refuse(w.selectors.some((s) => s.byHand) ? 'hand' : 'noMetric');
  if (!isOneMetric(w, named)) refuse('oneSide');
  for (const { index } of named) {
    liftAuto(w, index);
    w.change((d) => {
      const s = w.selector(index);
      if (s.metric === null) return;
      const names = s.matchers.filter((m) => m.label === '__name__');
      if (names.length > 0) writeMatchers(w, d, s, new Map(names.map((m) => [m, null])), []);
      else if (s.nameAt !== null && s.braces !== null && s.nameAt.from >= s.braces.from) {
        const [first] = s.matchers;
        const alone = first === undefined || first.from < s.nameAt.from;
        const prev = s.matchers.findLast((m) => m.to <= (s.nameAt?.from ?? 0));
        d.own(
          s,
          alone ? (prev?.to ?? s.nameAt.from) : s.nameAt.from,
          alone ? s.nameAt.to : first.from,
          '',
        );
      } else if (s.nameAt !== null)
        d.own(s, s.nameAt.from, s.nameAt.to, s.braces === null ? '{}' : '');
    });
  }
  const { root } = w;
  if (root.kind !== 'selector' || root.matchers.length > 0 || root.metric !== null) return;
  if (root.window === null && root.offset === null && root.at === null) w.clear();
}
