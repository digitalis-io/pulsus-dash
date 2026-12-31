/** Functions: put on, taken off, moved and given other values (T09 §4.9). */
import { quote } from '../strings';
import {
  checked,
  momentText,
  NUMBER,
  relabelText,
  shiftText,
  WINDOW,
  type FnArg,
  type Join,
} from './args';
import { baseOf, drawnAs } from './facts';
import { functionOf, type FnId } from './functions';
import { Grouping, isGrouped, labelList, lend, underQuantile, usualWord } from './group';
import { madeLabel, selectorsIn, uncounted } from './labels';
import { addRate, liftAuto, selectorText } from './metric';
import {
  childrenOf,
  isNumber,
  readProm,
  type Aggregate,
  type PromNode,
  type RangeFn,
  type Selector,
  type Span,
} from './read';
import { ATOM, tightness, tightOf, type Draft, type Wrap } from './rewrite';
import { dropUnits, dropUnitsRound, isRate, unitText } from './unit';
import { conditionText } from './values';
import {
  COUNTS,
  hasSides,
  isCounterFn,
  OF_SAMPLES,
  OF_SERIES,
  onlyKid,
  outerGroup,
  PICKS,
  RATE_WINDOW,
  refuse,
  type Work,
} from './work';

const SETS = new Set(['and', 'or', 'unless']);

const numbersOf = (id: FnId, arg: FnArg): readonly string[] =>
  (arg.numbers ?? functionOf(id).numbers ?? []).map((n) => checked(n, NUMBER));
const windowOf = (id: FnId, arg: FnArg): string =>
  checked(arg.window ?? functionOf(id).window ?? RATE_WINDOW, WINDOW);

/** The label that pairs of `text` and `x` need: brackets where a sign binds tighter. */
function operand(text: string, need: number): string {
  const { root, comments } = readProm(text);
  if (root === null || comments.length > 0) return refuse('wouldChange');
  return root.outer.from < root.from || tightness(root) >= need ? text.trim() : `(${text.trim()})`;
}

/** The one selector, unless the query has several. */
const single = (w: Work): Selector | null =>
  w.selectors.length === 1 ? (w.selectors[0] ?? null) : null;

/** Writes what the server draws of a bare counter, so that a step round it means what the chart shows. */
function draw(w: Work): void {
  const { root } = w;
  if (!w.isBare(root) || !w.rate) return;
  const kind = drawnAs(root.metric, w.facts);
  if (kind !== 'counter' && kind !== 'bucket') return;
  w.change((d) => {
    addRate(w, d, root, { fn: 'rate', window: RATE_WINDOW, why: 'kind' });
    if (kind === 'bucket') d.wrap(root, { before: 'sum by (le) (', after: ')', auto: 'kind' });
  });
}

/** Steps that were set for the person go where they would change what is asked. */
function strip(w: Work, why?: readonly string[]): void {
  const s = single(w);
  if (s === null) return;
  const before = w.auto;
  liftAuto(w, s.index, why);
  for (const a of before) if (!w.auto.some((b) => b.fn === a.fn)) w.say('stepWent', { fn: a.fn });
}

const setParam = (d: Draft, n: Aggregate, param: string | null): void => {
  if (n.param !== null) {
    if (param === null) d.own(n, n.param.outer.from, n.of.outer.from, '');
    else d.own(n, n.param.outer.from, n.param.outer.to, param);
  } else if (param !== null) d.own(n, n.of.outer.from, n.of.outer.from, `${param}, `);
};

/** The first value of an aggregation, as the text has it. */
function paramOf(id: FnId, arg: FnArg): string | null {
  if (id === 'count_values') return quote(arg.text ?? functionOf(id).text ?? 'value');
  return numbersOf(id, arg)[0] ?? null;
}

// Combine series.

/** The aggregation that a press changes to another, reached through a top and signs with a number. */
function changeable(w: Work): Aggregate | null {
  let n: PromNode | null = w.root;
  while (
    n !== null &&
    ((n.kind === 'aggregate' && PICKS.has(n.fn)) || (n.kind === 'binary' && !hasSides(n)))
  )
    n = onlyKid(n);
  return n?.kind === 'aggregate' ? n : null;
}

function combine(w: Work, id: FnId, arg: FnArg): void {
  if (COUNTS.has(id)) strip(w);
  else draw(w);
  const param = paramOf(id, arg);
  const old = arg.again === true ? null : changeable(w);
  if (old !== null) dropUnitsRound(w, old, id);
  const step = arg.again === true ? null : changeable(w);
  if (step !== null) {
    if (step.fn === id) refuse('same');
    w.change((d) => {
      d.own(step, step.nameAt.from, step.nameAt.to, id);
      setParam(d, step, param);
      d.theirs(step);
    });
    return;
  }
  // A new one goes round the whole: `max(1 - x)` isn't `1 - max(x)`.
  const labels = arg.labels ?? [];
  const by = labels.length === 0 ? '' : ` ${arg.how ?? 'by'} ${labelList(labels)} `;
  round(w, { before: `${id}${by}(${param === null ? '' : `${param}, `}`, after: ')' });
}

function pick(w: Work, id: FnId, arg: FnArg): void {
  draw(w);
  // One line has no top.
  strip(w, ['many']);
  const { root } = w;
  const count = numbersOf(id, arg)[0] ?? '10';
  const each = arg.labels ?? [];
  if (root.kind === 'aggregate' && PICKS.has(root.fn)) {
    if (root.fn === id) refuse('same');
    w.change((d) => {
      d.own(root, root.nameAt.from, root.nameAt.to, id);
    });
    return;
  }
  if (root.kind === 'selector' && root.window !== null) refuse('hand');
  const by = each.length === 0 ? '' : ` by ${labelList(each)} `;
  w.change((d) => {
    d.wrap(root, { before: `${id}${by}(${count}, `, after: ')' });
  });
  needInside(w, w.root, each);
}

/** The labels must still be there inside a step that is by them. */
export function needInside(w: Work, step: PromNode, labels: readonly string[]): void {
  const from = step.from;
  for (const label of labels) {
    w.change((d) => {
      const n = w.reading.steps.find((s) => s.what === 'piece' && s.node.from === from)?.node;
      if (n?.kind !== 'aggregate') return;
      new Grouping(w, d, label).on(n.of, { covered: true, keep: [] });
    });
  }
  if (step.kind === 'aggregate' && PICKS.has(step.fn) && labels.length > 0) w.say('eachMoment');
}

// Counters.

/** The rates directly round some selectors. */
const ratesOf = (w: Work, of: readonly Selector[]) =>
  of.map((s) => w.parents.get(s)).filter(isRate);

function counter(w: Work, id: FnId, arg: FnArg): void {
  const counters = () => w.selectors.filter((s) => drawnAs(s.metric, w.facts) !== 'gauge');
  if (id !== 'rate' && id !== 'irate') dropUnits(w, ratesOf(w, counters()));
  const fits = counters();
  if (fits.length === 0) refuse('needsCounter');
  // Several windows or functions are compared with each other, so one for all would take that away.
  const there = fits.flatMap((s) => {
    const p = w.parents.get(s);
    return isCounterFn(p) ? [p] : [];
  });
  const isAmount = (fn: string) => fn === 'increase' || fn === 'resets';
  const windows = there.map((p) => w.text.slice(p.window.from, p.window.to));
  const rewrites = arg.window !== undefined || there.some((p) => isAmount(p.fn) || isAmount(id));
  // `irate` looks at the last two values of any window.
  const isOneWindow = rewrites || id === 'irate';
  if (new Set(there.map((p) => p.fn)).size > 1 || (isOneWindow && new Set(windows).size > 1))
    refuse('hand');
  w.change((d) => {
    for (const s of fits) {
      const p = w.parents.get(s);
      if (!isCounterFn(p)) {
        addRate(w, d, s, { fn: id, window: windowOf(id, arg) });
        continue;
      }
      if (p.fn === id) continue;
      d.own(p, p.nameAt.from, p.nameAt.to, id);
      d.theirs(p);
      if (rewrites) setWindow(w, d, p, windowOf(id, arg));
    }
  });
}

export function setWindow(w: Work, d: Draft, n: RangeFn, window: string): void {
  if (w.hasVariable(n.window)) refuse('hand');
  const at = n.sub === null && n.of.kind === 'selector' ? n.of : n;
  d.own(at, n.window.from, n.window.to, window);
}

// Over time.

function overTime(w: Work, id: FnId, arg: FnArg): void {
  if (OF_SAMPLES.has(id)) strip(w);
  else draw(w);
  const n = w.root;
  if (n.kind === 'range' && n.fn === id && arg.window === undefined) refuse('same');
  const [number] = numbersOf(id, arg);
  const window = windowOf(id, arg);
  const step = arg.step === undefined || arg.step === '' ? '' : checked(arg.step, WINDOW);
  const before = `${id}(${id === 'quantile_over_time' ? `${number ?? ''}, ` : ''}`;
  const after = id === 'predict_linear' ? `, ${number ?? ''})` : ')';
  w.change((d) => {
    if (n.kind === 'selector') {
      if (n.window !== null) refuse('hand');
      if (step === '') {
        d.own(n, n.core.to, n.core.to, `[${window}]`);
        d.wrap(n, { before, after });
        return;
      }
    }
    d.wrap(n, { before, after: `[${window}:${step}]${after}`, need: ATOM });
  });
}

// Histograms.

/** A histogram's percentile, average, share or rate, and what of it stays when it is read another way. */
interface HistogramPart {
  readonly node: PromNode;
  readonly base: string;
  readonly labels: readonly string[];
  readonly from: Selector;
  readonly fn: string;
  readonly window: string;
}

/** `sum by (…) (rate(x_part{…}[w]))`, with or without the sum. */
interface HistogramSide extends HistogramPart {
  readonly part: string;
  readonly isSum: boolean;
}

/** The part of a histogram that a selector stands for, with the steps that belong to it. */
function sideOf(w: Work, from: Selector): HistogramSide {
  const name = from.metric;
  if (name === null || w.facts.typeOf(name) !== 'histogram') return refuse('needsHistogram');
  const base = baseOf(name);
  let node: PromNode = from;
  let p = w.parents.get(node);
  let [fn, window] = ['rate', RATE_WINDOW];
  if (isCounterFn(p)) {
    if (p.byHand) refuse('hand');
    [fn, window] = [p.fn, w.text.slice(p.window.from, p.window.to)];
    node = p;
    p = w.parents.get(node);
  } else if (p?.kind === 'range') refuse('hand');
  let labels: readonly string[] = [];
  let isSum = false;
  if (p?.kind === 'aggregate' && !PICKS.has(p.fn)) {
    isSum = true;
    if (p.fn !== 'sum' || p.byHand || p.grouping?.how === 'without') refuse('hand');
    labels = (p.grouping?.names ?? []).filter((l) => l !== 'le');
    node = p;
  }
  return { node, base, labels, from, fn, window, part: name.slice(base.length), isSum };
}

/** What makes two parts of a histogram one form of it: all but the name and the limit. */
const rest = (w: Work, s: HistogramSide): string => {
  const of = (x: Span | null) => (x === null ? '' : w.text.slice(x.from, x.to));
  const filters = s.from.matchers.filter((m) => m.label !== '__name__' && m.label !== 'le').map(of);
  return JSON.stringify([
    s.base,
    s.fn,
    s.window,
    s.isSum,
    s.labels.toSorted(),
    filters.sort(),
    of(s.from.offset),
    of(s.from.at),
  ]);
};

/** The histogram that the query reads, when it is one of its own forms and nothing outside depends on its lines. */
function histogramOf(w: Work): HistogramPart {
  const [first, second, ...more] = w.selectors;
  if (first === undefined) return refuse('needsHistogram');
  const before = (s: Selector) =>
    s.offset === null ? '' : w.text.slice(s.offset.from, s.offset.to);
  if (more.length > 0 && new Set(w.selectors.map(before)).size > 1) refuse('compared');
  let side = sideOf(w, first);
  let node = side.node;
  if (second !== undefined) {
    const other = sideOf(w, second);
    const both = w.parents.get(node);
    const limits = first.matchers.filter((m) => m.label === 'le');
    const isForm =
      more.length === 0 &&
      both?.kind === 'binary' &&
      both.fn === '/' &&
      both.match === null &&
      both.left === node &&
      both.right === other.node &&
      other.part === '_count' &&
      (side.part === '_sum' ||
        (side.part === '_bucket' && limits.length === 1 && limits[0]?.op === '=')) &&
      rest(w, side) === rest(w, other);
    // Another ratio of the same histogram says something else.
    if (!isForm) refuse('hand');
    node = both;
  } else {
    const p = w.parents.get(node);
    if (p !== undefined && isPercentile(p)) {
      if (p.byHand) refuse('hand');
      node = p;
    }
  }
  for (let p = w.parents.get(node); p !== undefined; p = w.parents.get(p))
    if (p.kind === 'aggregate' && !PICKS.has(p.fn)) refuse('hand');
  if (!side.isSum) w.say('stepCame', { fn: 'sum' });
  side = { ...side, node };
  return side;
}

export const isPercentile = (n: PromNode): boolean =>
  n.kind === 'call' && n.fn === 'histogram_quantile';

function percentile(w: Work, id: FnId, arg: FnArg): void {
  const phi = numbersOf(id, arg)[0] ?? '0.95';
  if (w.selectors.some((s) => underQuantile(w, s))) refuse('same');
  if (w.selectors.length === 1) dropUnits(w, ratesOf(w, w.selectors));
  if (w.selectors.length > 1) {
    const part = histogramOf(w);
    replacePart(w, part, `histogram_quantile(${phi}, ${bucketText(w, part)})`, ATOM);
    return;
  }
  const s = single(w) ?? refuse('needsHistogram');
  const kind = drawnAs(s.metric, w.facts);
  if (kind === 'gauge' || kind === 'counter' || kind === 'histogram') {
    if (s.metric === null || w.facts.typeOf(s.metric) !== 'histogram') refuse('needsHistogram');
    const part = histogramOf(w);
    replacePart(w, part, `histogram_quantile(${phi}, ${bucketText(w, part)})`, ATOM);
    return;
  }
  const over = w.parents.get(s);
  // The highest bucket of an hour, for one, has no percentile.
  if (s.metric !== null && over?.kind === 'range' && !isCounterFn(over)) refuse('hand');
  draw(w);
  w.change((d) => {
    addRate(w, d, w.selector(s.index), { fn: 'rate', window: RATE_WINDOW, why: 'kind' });
  });
  const sel = w.selector(s.index);
  const p = w.parents.get(sel);
  const leaf: PromNode = isCounterFn(p) ? p : sel;
  const round = w.parents.get(leaf);
  w.change((d) => {
    const before = `histogram_quantile(${phi}, `;
    if (round?.kind === 'aggregate' && !PICKS.has(round.fn)) {
      const g = round.grouping;
      if (g?.how === 'without' ? g.names.includes('le') : g !== null && w.hasVariable(g))
        refuse('hand');
      if (g === null) d.own(round, round.nameAt.to, round.nameAt.to, ' by (le) ');
      else if (g.how === 'by' && !g.names.includes('le')) {
        const at = w.text.indexOf('(', g.from) + 1;
        d.own(round, at, at, g.names.length === 0 ? 'le' : 'le, ');
      }
      d.wrap(round, { before, after: ')' });
      return;
    }
    d.wrap(leaf, { before: 'sum by (le) (', after: ')', auto: 'kind' });
    d.wrap(leaf, { before, after: ')' });
  });
}

/** `sum by (…) (rate(x_part{…}[w]))` with the filters that stand there. */
function partText(
  w: Work,
  p: HistogramPart,
  end: string,
  labels: readonly string[],
  extra: string[],
): string {
  const { from } = p;
  const kept = from.matchers.filter((m) => m.label !== '__name__' && m.label !== 'le');
  if (from.matchers.some((m) => m.label === 'le')) w.say('filterWent', { label: 'le' });
  const inside = [...kept.map((m) => w.text.slice(m.from, m.to)), ...extra].join(',');
  const mods = [from.offset, from.at]
    .flatMap((s) => (s === null ? [] : [s]))
    .sort((a, b) => a.from - b.from)
    .map((s) => ` ${w.text.slice(s.from, s.to)}`)
    .join('');
  const by = labels.length === 0 ? '' : ` by ${labelList(labels)} `;
  return `sum${by}(${p.fn}(${selectorText(p.base + end, inside)}[${p.window}]${mods}))`;
}

const bucketText = (w: Work, p: HistogramPart) =>
  partText(w, p, '_bucket', ['le', ...p.labels], []);

function replacePart(w: Work, p: HistogramPart, text: string, tight: number): void {
  w.change((d) => {
    d.replace(p.node, text, tight);
  });
}

function histogramForm(w: Work, id: FnId, arg: FnArg): void {
  // Only how many there are is so much each second.
  if (id !== 'histogram_rate' && w.selectors.length === 1) dropUnits(w, ratesOf(w, w.selectors));
  const p = histogramOf(w);
  const count = partText(w, p, '_count', p.labels, []);
  if (id === 'histogram_rate') replacePart(w, p, count, ATOM);
  else if (id === 'histogram_average')
    replacePart(w, p, `${partText(w, p, '_sum', p.labels, [])} / ${count}`, tightOf('/'));
  else {
    const limit = arg.text ?? functionOf(id).text ?? '';
    // Only a limit that the histogram has gives lines.
    const isBucket = p.from.metric?.endsWith('_bucket') === true;
    const found = isBucket ? w.facts.seriesWith(p.from.index, 'le', limit) : null;
    if (found === 0) refuse('wouldEmpty');
    if (found === null && arg.text === undefined) refuse('labelsUnknown');
    const share = partText(w, p, '_bucket', p.labels, [`le=${quote(limit)}`]);
    replacePart(w, p, `${share} / ${count}`, tightOf('/'));
  }
}

// Time.

/** Whether a subquery is shifted as a whole, which no step shows. */
const hasShiftedPart = (w: Work): boolean =>
  w.reading.steps.some((s) => s.node.kind === 'range' && s.node.sub?.mods != null);

function shiftAll(w: Work, id: 'offset' | 'at', arg: FnArg): void {
  if (w.selectors.length === 0) refuse('noMetric');
  // Different shifts are a comparison, which one for all would take away.
  const shifts = w.selectors.map((s) => {
    const old = id === 'offset' ? s.offset : s.at;
    return old === null ? '' : w.text.slice(old.from, old.to).replace(/\s+/g, ' ');
  });
  if (new Set(shifts).size > 1 || hasShiftedPart(w)) refuse('hand');
  draw(w);
  const text = id === 'offset' ? shiftText(arg) : momentText(arg);
  w.change((d) => {
    for (const s of w.selectors) {
      const old = id === 'offset' ? s.offset : s.at;
      if (old !== null) d.own(s, old.from, old.to, text);
      else {
        const after = (id === 'at' ? s.offset : null) ?? s.window ?? s.core;
        d.own(s, after.to, after.to, ` ${text}`);
      }
    }
  });
}

/** Whether a step leaves lines out by their values. */
const isChoice = (n: PromNode): boolean =>
  (n.kind === 'aggregate' && PICKS.has(n.fn)) ||
  (n.kind === 'binary' && n.bool === null && (tightOf(n.fn) === tightOf('>') || SETS.has(n.fn)));

/** Whether lines are left out before anything puts them together. */
const hasChoice = (n: PromNode): boolean =>
  isChoice(n) ||
  (!(n.kind === 'aggregate' && !PICKS.has(n.fn)) && childrenOf(n).some((c) => hasChoice(c)));

/** The piece whose lines a query chooses from: what a line was earlier doesn't depend on whether it was chosen then. */
function chosenFrom(root: PromNode): PromNode {
  let n = root;
  while (isChoice(n)) n = onlyKid(n) ?? refuse('hand');
  if (hasChoice(n)) refuse('hand');
  return n;
}

/** `(A / A offset 1d - 1) * 100` */
function change(w: Work, arg: FnArg): void {
  draw(w);
  const { root, text } = w;
  if (w.selectors.length === 0) refuse('noMetric');
  if (w.selectors.some((s) => s.offset !== null) || hasShiftedPart(w)) refuse('hand');
  const shift = ` ${shiftText(arg)}`;
  const { outer } = chosenFrom(root);
  const cuts = [
    ...w.reading.comments.map((c) => ({ ...c, insert: '' })),
    ...w.selectors.map((s) => {
      const { to } = s.window ?? s.core;
      return { from: to, to, insert: shift };
    }),
  ].sort((a, b) => a.from - b.from);
  let before = '';
  let at = outer.from;
  for (const c of cuts) {
    if (c.from < outer.from || c.to > outer.to) continue;
    before += text.slice(at, c.from) + c.insert;
    at = c.to;
  }
  before += text.slice(at, outer.to);
  w.change((d) => {
    d.wrap(root, {
      before: '(',
      after: ` / ${operand(before, tightOf('/') + 1)} - 1) * 100`,
      need: tightOf('/'),
      tight: tightOf('*'),
    });
  });
}

// Round everything.

function round(w: Work, wrap: Wrap): void {
  const { root } = w;
  if (root.kind === 'selector' && root.window !== null) refuse('hand');
  w.change((d) => {
    d.wrap(root, wrap);
  });
}

function sign(w: Work, id: FnId, arg: FnArg): void {
  draw(w);
  const { root } = w;
  const { name } = functionOf(id);
  const [n = '0'] = numbersOf(id, arg);
  if (
    root.kind === 'binary' &&
    root.fn === name &&
    root.right.kind === 'number' &&
    root.right.text === n
  )
    refuse('same');
  const tight = tightOf(name);
  const need = name === '^' ? tight + 1 : tight;
  round(w, { before: '', after: ` ${name} ${arg.bool === true ? 'bool ' : ''}${n}`, need, tight });
}

function relabel(w: Work, id: FnId, arg: FnArg): void {
  draw(w);
  round(w, { before: `${id}(`, after: `${relabelText(id, arg)})` });
}

// Two metrics.

/** The filters that a person gave the second metric. */
const filtersText = (arg: FnArg): string =>
  (arg.filters ?? []).map((f) => conditionText(f.label, f)).join(',');

/** The second metric as it is drawn. */
function otherText(w: Work, arg: FnArg, op: string): string {
  const name = arg.metric ?? refuse('noMetric');
  const kind = drawnAs(name, w.facts);
  if (kind === 'histogram' || kind === 'bucket') refuse('needsCounter');
  const s = selectorText(name, filtersText(arg));
  // Beside a rate for each minute stands one for each minute.
  const unit = op === '*' || op === 'and' || op === 'unless' ? '' : unitText(w);
  return kind === 'counter' && w.rate ? `rate(${s}[${RATE_WINDOW}])${unit}` : s;
}

function sayPairs(w: Work, join: Join, of: PromNode): void {
  if (join.left > join.paired && uncounted(of, join.on) === null)
    w.say('leftOut', { metric: join.metric, count: join.left - join.paired });
  for (const label of join.dropped) w.say('notCompared', { label, metric: join.metric });
}

/** Whether a metric under these filters has whatever is on the left, so that nothing stays without it. */
function hasAll(w: Work, root: PromNode, arg: FnArg): boolean {
  const { metric } = arg;
  if (metric === undefined) return false;
  const kind = drawnAs(metric, w.facts);
  const isRated = kind === 'counter' && w.rate;
  const isKept = (n: PromNode): boolean => {
    // One that was there before may have gone since; one with another label pairs with none.
    if (n.kind === 'range') {
      const window = w.text.slice(n.window.from, n.window.to);
      return isRated && isRate(n) && n.sub === null && window === RATE_WINDOW && isKept(n.of);
    }
    // `absent` has one line of its own, with none of the labels.
    if (n.kind === 'call' && n.fn === 'absent') return false;
    if (n.kind !== 'selector') return madeLabel(n) === null && childrenOf(n).every(isKept);
    return (
      n.metric === metric &&
      n.offset === null &&
      n.at === null &&
      (n.window !== null) === isRated &&
      (arg.filters ?? []).every((f) =>
        n.matchers.some((m) => m.label === f.label && m.op === f.op && m.value === f.value),
      )
    );
  };
  return isKept(root);
}

function second(w: Work, id: FnId, arg: FnArg, join: Join | undefined): void {
  draw(w);
  const { root } = w;
  const share = id === 'share_of';
  const op = share ? '/' : functionOf(id).name;
  const tight = tightOf(op);
  const put = (words: string, other: string, start = '') => {
    const after = ` ${op}${words} ${operand(other, tight + 1)}${share ? ' * 100' : ''}`;
    const need = start === '' ? tight : 0;
    w.change((d) => {
      d.wrap(
        root,
        start === ''
          ? { before: '', after, need, tight }
          : { before: start, after: `)${after}`, tight },
      );
    });
  };
  const other = arg.query ?? otherText(w, arg, op);
  if (isNumber(root)) refuse('noMetric');
  // Whatever is on the left has a partner, so none would stay.
  const isEach = join !== undefined && uncounted(root, join.on) === null;
  if (op === 'unless' && isEach && join.left > 0 && join.paired === join.left) refuse('wouldEmpty');
  if (op === 'unless' && arg.query === undefined && hasAll(w, root, arg)) refuse('wouldEmpty');
  if (isGrouped(root)) {
    grouped(w, root, { arg, join }, other, put, SETS.has(op));
    return;
  }
  const mine = [...new Set(w.selectors.map((s) => s.metric))];
  if (arg.query === undefined && mine.length === 1 && mine[0] === arg.metric) {
    if (SETS.has(op)) put('', other);
    // Each line would meet itself.
    else if (arg.addUp !== true) refuse('sameSides');
    else {
      put('', `sum(${other})`, 'sum(');
      w.say('bothSides');
    }
    return;
  }
  if (join === undefined) refuse('labelsUnknown');
  if (join.on.length === 0 || join.paired === 0) refuse('noCommonValue');
  if (join.many === 'both' && !SETS.has(op)) {
    if (arg.addUp !== true) refuse('manyToMany');
    if (hasSides(root)) refuse('oneSide');
    const by = `sum by ${labelList(join.on)} (`;
    put('', `${by}${other})`, by);
    w.say('bothSides');
    sayPairs(w, join, root);
    return;
  }
  const names = (m: string | null | undefined) => (m == null ? null : w.facts.labelsOf(m));
  const alike = [names(mine[0]), names(arg.metric)].every(
    (l) => l !== null && l.length === join.on.length && l.every((x) => join.on.includes(x)),
  );
  const group = SETS.has(op) || join.many === 'none' ? '' : ` group_${join.many} ()`;
  put(alike && mine.length === 1 && group === '' ? '' : ` on ${labelList(join.on)}${group}`, other);
  sayPairs(w, join, root);
}

/** The first side is added up: so is the second, by the same labels as far as it has them. */
function grouped(
  w: Work,
  root: PromNode,
  { arg, join }: { readonly arg: FnArg; readonly join: Join | undefined },
  other: string,
  put: (words: string, other: string) => void,
  isSet: boolean,
): void {
  const g = outerGroup(root) ?? refuse('oneSide');
  if (g.grouping?.how === 'without' || g.byHand) refuse('hand');
  const isPercent = underQuantile(w, g);
  const names = (g.grouping?.names ?? []).filter((l) => !isPercent || l !== 'le');
  if (arg.query !== undefined) {
    const theirs = readProm(arg.query).root ?? refuse('error');
    const o = outerGroup(theirs);
    if (o?.grouping?.how === 'without') refuse('hand');
    // Its lines have labels that those of the first side haven't.
    if (o === null) refuse('unpaired');
    const list = o.grouping?.names ?? [];
    if (list.length !== names.length || !list.every((x) => names.includes(x))) refuse('unpaired');
    put('', other);
    return;
  }
  const has = w.facts.labelsOf(arg.metric ?? '');
  if (has === null && names.length > 0) refuse('labelsUnknown');
  const common = names.filter((x) => has?.includes(x) === true);
  if (join !== undefined && common.length > 0) {
    if (join.paired === 0) refuse('noCommonValue');
    const metric = w.selectors[0]?.metric;
    for (const s of join.shared ?? [])
      if (common.includes(s.label) && s.left > s.both)
        w.say('onlyIn', {
          label: s.label,
          count: s.left - s.both,
          ...(metric == null ? {} : { metric }),
        });
  }
  // By nothing at all each line would have a partner, or none.
  if (isSet && common.length === 0 && names.length > 0) refuse('noCommonValue');
  const words =
    common.length === names.length
      ? ''
      : ` on ${labelList(common)}${isSet ? '' : ' group_left ()'}`;
  const by = common.length === 0 ? '' : ` by ${labelList(common)} `;
  const word = ['sum', 'avg', 'min', 'max'].includes(g.fn) ? g.fn : usualWord(g.of, w);
  put(words, `${word}${by}(${other})`);
}

/**
 * A label of another metric beside each line: `x * on (p) group_left (n) group by (p, n) (b)`. `group` is 1 whatever the
 * metric is, so the values stay; and several series of it that agree on the label are one.
 */
function labelFrom(w: Work, arg: FnArg, join: Join | undefined): void {
  const labels = arg.labels ?? [];
  if (labels.length === 0) refuse('noLabel');
  const name = arg.metric ?? join?.metric ?? refuse('noMetric');
  // Joined already: the label comes along.
  for (const { node: n } of w.reading.steps) {
    if (n.kind !== 'binary' || n.group === null) continue;
    const one = n.group.many === 'left' ? n.right : n.left;
    if (selectorsIn(one)[0]?.metric !== name) continue;
    const { from } = n;
    for (const label of labels)
      w.change((d) => {
        const again = w.reading.steps.find(
          (s) => s.node.kind === 'binary' && s.node.from === from,
        )?.node;
        if (again?.kind === 'binary') lend(w, d, again, label);
      });
    return;
  }
  if (join === undefined) refuse('labelsUnknown');
  if (join.on.length === 0 || join.paired === 0) refuse('noCommonValue');
  if (join.brings == null) {
    if (join.many === 'right' || join.many === 'both') refuse('manyToMany');
  } else if (labels.some((l) => join.brings?.includes(l) === false)) refuse('severalValues');
  draw(w);
  const s = single(w) ?? refuse(w.selectors.length === 0 ? 'noMetric' : 'oneSide');
  const p = w.parents.get(s);
  const leaf: PromNode = p?.kind === 'range' && p.sub === null ? p : s;
  if (leaf === s && s.window !== null) refuse('hand');
  const both = [...join.on, ...labels.filter((l) => !join.on.includes(l))];
  const lender = `group by ${labelList(both)} (${selectorText(name, filtersText(arg))})`;
  w.change((d) => {
    d.wrap(leaf, {
      before: '',
      after: ` * on ${labelList(join.on)} group_left ${labelList(labels)} ${lender}`,
      need: tightOf('*'),
      tight: tightOf('*'),
    });
  });
  sayPairs(w, join, s);
}

export interface AddEdit {
  readonly do: 'add';
  readonly fn: FnId;
  readonly arg?: FnArg;
  readonly join?: Join;
}

export function addStep(w: Work, e: AddEdit): void {
  const { fn: id, arg = {} } = e;
  const f = functionOf(id);
  if (f.group !== 'twoMetrics') w.begin();
  if (w.reading.root === null) refuse('noMetric');
  switch (f.group) {
    case 'counters':
      counter(w, id, arg);
      return;
    case 'combine':
      if (PICKS.has(id)) pick(w, id, arg);
      else combine(w, id, arg);
      return;
    case 'histograms':
      if (id === 'histogram_quantile') percentile(w, id, arg);
      else histogramForm(w, id, arg);
      return;
    case 'overTime':
      overTime(w, id, arg);
      return;
    case 'twoMetrics':
      if (id === 'label_from') labelFrom(w, arg, e.join);
      else second(w, id, arg, e.join);
      return;
    case 'number':
      sign(w, id, arg);
      return;
    case 'maths': {
      const { root } = w;
      if (root.kind === 'call' && root.fn === id && root.args.length === 1) refuse('same');
      draw(w);
      const more = id === 'round' && arg.numbers === undefined ? [] : numbersOf(id, arg);
      round(w, { before: `${id}(`, after: `${more.map((n) => `, ${n}`).join('')})` });
      return;
    }
    default:
  }
  if (id === 'offset' || id === 'at') shiftAll(w, id, arg);
  else if (id === 'change') change(w, arg);
  else if (id === 'predict_linear' || id === 'absent_over_time') overTime(w, id, arg);
  else if (id === 'label_replace' || id === 'label_join') relabel(w, id, arg);
  else {
    const { root } = w;
    if (root.kind === 'call' && root.fn === id) refuse('same');
    strip(w);
    const minus = tightOf('-');
    if (id === 'time_since')
      round(w, { before: 'time() - ', after: '', need: minus + 1, tight: minus });
    else if (OF_SERIES.has(id)) round(w, { before: `${id}(`, after: ')' });
    else refuse('hand');
  }
}
