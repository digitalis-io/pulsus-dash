/** Functions: put on, taken off, moved and given other values (T09 §4.9). */
import { listPattern, quote } from '../strings';
import { baseOf, drawnAs } from './facts';
import { functionOf, type FnId } from './functions';
import { Grouping, isGrouped, labelList, lend, underQuantile, usualWord } from './group';
import { outputs, selectorsIn } from './labels';
import {
  addRate,
  COUNTS,
  liftAuto,
  liftStep,
  OF_SAMPLES,
  OF_SERIES,
  selectorText,
  settle,
} from './metric';
import {
  isNumber,
  readProm,
  type Aggregate,
  type Binary,
  type Call,
  type PromNode,
  type RangeFn,
  type Selector,
  type Step,
} from './read';
import { ATOM, tightness, tightOf, type Draft, type Wrap } from './rewrite';
import {
  hasSides,
  isCounterFn,
  onlyKid,
  outerGroup,
  PICKS,
  RATE_WINDOW,
  refuse,
  type Work,
} from './work';
import { labelText, quoteLike } from './values';

/** An entry of `prom/joins`: how two metrics pair. */
export interface Join {
  readonly metric: string;
  readonly on: readonly string[];
  readonly dropped: readonly string[];
  readonly left: number;
  readonly paired: number;
  readonly many: 'none' | 'left' | 'right' | 'both';
}

export interface FnArg {
  /** As written: `0.95`, `1e3`, `-1`. */
  readonly numbers?: readonly string[];
  /** `5m`, or a time macro. */
  readonly window?: string;
  /** How often a subquery looks; '' for by itself. */
  readonly step?: string;
  /** The label of `count_values`, the limit of a share, the moment of `@`. */
  readonly text?: string;
  /** To group by, "of each" for a top, or the labels brought over. */
  readonly labels?: readonly string[];
  readonly how?: 'by' | 'without';
  readonly unit?: 'second' | 'minute' | 'hour';
  readonly bool?: boolean;
  /** The second of two metrics, with its filters. */
  readonly metric?: string;
  readonly filters?: readonly {
    readonly label: string;
    readonly values: readonly string[];
    readonly not: boolean;
  }[];
  /** … or another query. */
  readonly query?: string;
  /** Both sides are added up by the labels that pair them. */
  readonly addUp?: boolean;
  readonly replace?: {
    readonly from: string;
    readonly pattern: string;
    readonly to: string;
    readonly with: string;
  };
  readonly join?: {
    readonly from: readonly string[];
    readonly separator: string;
    readonly to: string;
  };
}

const WINDOW = /^(?:(?:\d+(?:ms|[smhdwy]))+|\$__(?:interval|rate_interval|range))$/;
const SHIFT = /^-?(?:\d+(?:ms|[smhdwy]))+$/;
const NUMBER = /^[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|[iI]nf|[nN]a[nN])$/;
const DEFAULTS: Readonly<Record<string, string>> = { minute: '60', hour: '3600' };

const checked = (v: string, rule: RegExp): string => (rule.test(v) ? v : refuse('wouldChange'));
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

/** The piece that a top is chosen from. A top stays round everything. */
function underPicks(w: Work): { n: PromNode; keep: readonly string[] } {
  let n = w.root;
  const keep: string[] = [];
  while (n.kind === 'aggregate' && PICKS.has(n.fn)) {
    if (n.grouping?.how === 'by') keep.push(...n.grouping.names);
    n = n.of;
  }
  return { n, keep };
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

function combine(w: Work, id: FnId, arg: FnArg): void {
  if (COUNTS.has(id)) strip(w);
  else draw(w);
  const { n: top, keep } = underPicks(w);
  let n = top;
  // A comparison or a scale stays round everything, as when grouping.
  while (n.kind === 'binary' && !hasSides(n)) n = onlyKid(n) ?? refuse('hand');
  const param = paramOf(id, arg);
  const labels = [...new Set([...keep, ...(arg.labels ?? [])])];
  if (n.kind === 'aggregate') {
    const step = n;
    if (step.fn === id) refuse('same');
    w.change((d) => {
      d.own(step, step.nameAt.from, step.nameAt.to, id);
      setParam(d, step, param);
      d.theirs(step);
    });
    return;
  }
  if (n.kind === 'selector' && n.window !== null) refuse('hand');
  const by = labels.length === 0 ? '' : ` ${arg.how ?? 'by'} ${labelList(labels)} `;
  w.change((d) => {
    if (n.kind === 'selector' && !COUNTS.has(id)) rawRate(w, d, n);
    d.wrap(n, { before: `${id}${by}(${param === null ? '' : `${param}, `}`, after: ')' });
  });
}

/** The rate of a counter that stands bare inside a step. */
function rawRate(w: Work, d: Draft, s: Selector): void {
  const kind = drawnAs(s.metric, w.facts);
  if (!w.rate || s.offset !== null || s.at !== null || (kind !== 'counter' && kind !== 'bucket'))
    return;
  if (addRate(w, d, s, { fn: 'rate', window: RATE_WINDOW, why: 'kind' }))
    w.say('stepCame', { fn: 'rate' });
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
function needInside(w: Work, step: PromNode, labels: readonly string[]): void {
  const from = step.from;
  for (const label of labels) {
    w.change((d) => {
      const n = w.reading.steps.find((s) => s.what === 'node' && s.node.from === from)?.node;
      if (n?.kind !== 'aggregate') return;
      new Grouping(w, d, label).on(n.of, { covered: true, keep: [] });
    });
  }
  if (step.kind === 'aggregate' && PICKS.has(step.fn) && labels.length > 0) w.say('eachMoment');
}

// Counters.

function counter(w: Work, id: FnId, arg: FnArg): void {
  const fits = w.selectors.filter((s) => drawnAs(s.metric, w.facts) !== 'gauge');
  if (fits.length === 0) refuse('needsCounter');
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
      const alike =
        p.fn !== 'increase' && p.fn !== 'resets' && id !== 'increase' && id !== 'resets';
      if (arg.window !== undefined || !alike) setWindow(w, d, p, windowOf(id, arg));
    }
  });
}

function setWindow(w: Work, d: Draft, n: RangeFn, window: string): void {
  if (w.hasVariable(n.window)) refuse('hand');
  const at = n.sub === null && n.of.kind === 'selector' ? n.of : n;
  d.own(at, n.window.from, n.window.to, window);
}

// Over time.

function overTime(w: Work, id: FnId, arg: FnArg): void {
  if (OF_SAMPLES.has(id)) strip(w);
  else draw(w);
  const { n } = underPicks(w);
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

/** The steps from a histogram's selectors to its percentile or average, and what of them stays. */
interface HistogramPart {
  readonly node: PromNode;
  readonly base: string;
  readonly labels: readonly string[];
  readonly from: Selector;
  readonly window: string;
}

function histogramOf(w: Work): HistogramPart {
  const [first, second, ...more] = w.selectors;
  const base = first?.metric == null ? '' : baseOf(first.metric);
  const isPart = (s: Selector | undefined) =>
    s?.metric != null && w.facts.typeOf(s.metric) === 'histogram' && baseOf(s.metric) === base;
  if (first === undefined || !isPart(first) || (second !== undefined && !isPart(second)))
    return refuse('needsHistogram');
  if (more.length > 0) refuse('oneSide');
  let node: PromNode = first;
  let labels: readonly string[] = [];
  let found = false;
  for (let p = w.parents.get(node); p !== undefined; p = w.parents.get(p)) {
    if (p.byHand) refuse('hand');
    if (second !== undefined && !found) {
      if (hasSides(p) && selectorsIn(p).includes(second)) {
        if (p.fn !== '/' || !isGrouped(p)) refuse('oneSide');
        found = true;
      }
    } else if (!isCounterFn(p) && !(p.kind === 'aggregate' && !PICKS.has(p.fn)) && !isPercentile(p))
      break;
    if (p.kind === 'aggregate') {
      if (p.grouping?.how === 'without') refuse('hand');
      if (labels.length === 0) labels = p.grouping?.names ?? [];
    }
    node = p;
  }
  const p = w.parents.get(first);
  return {
    node,
    base,
    labels: labels.filter((l) => l !== 'le'),
    from: first,
    window: isCounterFn(p) ? w.text.slice(p.window.from, p.window.to) : RATE_WINDOW,
  };
}

const isPercentile = (n: PromNode): boolean => n.kind === 'call' && n.fn === 'histogram_quantile';

function percentile(w: Work, id: FnId, arg: FnArg): void {
  const phi = numbersOf(id, arg)[0] ?? '0.95';
  if (w.selectors.some((s) => underQuantile(w, s))) refuse('same');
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
  return `sum${by}(rate(${selectorText(p.base + end, inside)}[${p.window}]${mods}))`;
}

const bucketText = (w: Work, p: HistogramPart) =>
  partText(w, p, '_bucket', ['le', ...p.labels], []);

function replacePart(w: Work, p: HistogramPart, text: string, tight: number): void {
  w.change((d) => {
    d.replace(p.node, text, tight);
  });
}

function histogramForm(w: Work, id: FnId, arg: FnArg): void {
  const p = histogramOf(w);
  const count = partText(w, p, '_count', p.labels, []);
  if (id === 'histogram_rate') replacePart(w, p, count, ATOM);
  else if (id === 'histogram_average')
    replacePart(w, p, `${partText(w, p, '_sum', p.labels, [])} / ${count}`, tightOf('/'));
  else {
    const limit = arg.text ?? functionOf(id).text ?? '';
    const share = partText(w, p, '_bucket', p.labels, [`le=${quote(limit)}`]);
    replacePart(w, p, `${share} / ${count}`, tightOf('/'));
  }
}

// Time.

function shiftAll(w: Work, id: 'offset' | 'at', arg: FnArg): void {
  if (w.selectors.length === 0) refuse('noMetric');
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

const shiftText = (arg: FnArg) => `offset ${checked(arg.window ?? '1d', SHIFT)}`;

function momentText(arg: FnArg): string {
  const text = arg.text ?? 'end';
  return text === 'end' || text === 'start' ? `@ ${text}()` : `@ ${checked(text, NUMBER)}`;
}

/** `(A / A offset 1d - 1) * 100` */
function change(w: Work, arg: FnArg): void {
  draw(w);
  const { root, text } = w;
  if (w.selectors.length === 0) refuse('noMetric');
  if (w.selectors.some((s) => s.offset !== null)) refuse('hand');
  const shift = ` ${shiftText(arg)}`;
  const cuts = [
    ...w.reading.comments.map((c) => ({ ...c, insert: '' })),
    ...w.selectors.map((s) => {
      const { to } = s.window ?? s.core;
      return { from: to, to, insert: shift };
    }),
  ].sort((a, b) => a.from - b.from);
  let before = '';
  let at = root.outer.from;
  for (const c of cuts) {
    if (c.from < root.outer.from || c.to > root.outer.to) continue;
    before += text.slice(at, c.from) + c.insert;
    at = c.to;
  }
  before += text.slice(at, root.outer.to);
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

const string = (v: string) => `, ${quote(v)}`;

function relabel(w: Work, id: FnId, arg: FnArg): void {
  draw(w);
  round(w, { before: `${id}(`, after: `${relabelText(id, arg)})` });
}

function relabelText(id: string, arg: FnArg): string {
  if (id === 'label_replace') {
    const r = arg.replace ?? refuse('noLabel');
    return string(r.to) + string(r.with) + string(r.from) + string(r.pattern);
  }
  const j = arg.join ?? refuse('noLabel');
  return string(j.to) + string(j.separator) + j.from.map(string).join('');
}

// Two metrics.

const SETS = new Set(['and', 'or', 'unless']);

/** The second metric as it is drawn. */
function otherText(w: Work, arg: FnArg): string {
  const name = arg.metric ?? refuse('noMetric');
  const kind = drawnAs(name, w.facts);
  if (kind === 'histogram' || kind === 'bucket') refuse('needsCounter');
  const inside = (arg.filters ?? [])
    .map(({ label, values, not }) => {
      const [only] = values;
      return values.length === 1 && only !== undefined
        ? `${labelText(label)}${not ? '!=' : '='}${quote(only)}`
        : `${labelText(label)}${not ? '!~' : '=~'}${quote(listPattern(values))}`;
    })
    .join(',');
  const s = selectorText(name, inside);
  return kind === 'counter' && w.rate ? `rate(${s}[${RATE_WINDOW}])` : s;
}

function sayPairs(w: Work, join: Join): void {
  if (join.left > join.paired)
    w.say('leftOut', { metric: join.metric, count: join.left - join.paired });
  for (const label of join.dropped) w.say('notCompared', { label, metric: join.metric });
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
  const other = arg.query ?? otherText(w, arg);
  if (isNumber(root)) refuse('noMetric');
  if (isGrouped(root)) {
    grouped(w, root, arg, other, put, SETS.has(op));
    return;
  }
  const mine = [...new Set(w.selectors.map((s) => s.metric))];
  if (arg.query === undefined && mine.length === 1 && mine[0] === arg.metric) {
    put('', other);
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
    sayPairs(w, join);
    return;
  }
  const names = (m: string | null | undefined) => (m == null ? null : w.facts.labelsOf(m));
  const alike = [names(mine[0]), names(arg.metric)].every(
    (l) => l !== null && l.length === join.on.length && l.every((x) => join.on.includes(x)),
  );
  const group = SETS.has(op) || join.many === 'none' ? '' : ` group_${join.many} ()`;
  put(alike && mine.length === 1 && group === '' ? '' : ` on ${labelList(join.on)}${group}`, other);
  sayPairs(w, join);
}

/** The first side is added up: so is the second, by the same labels as far as it has them. */
function grouped(
  w: Work,
  root: PromNode,
  arg: FnArg,
  other: string,
  put: (words: string, other: string) => void,
  isSet: boolean,
): void {
  const g = outerGroup(root) ?? refuse('oneSide');
  if (g.grouping?.how === 'without' || g.byHand) refuse('hand');
  const names = g.grouping?.names ?? [];
  if (arg.query !== undefined) {
    const theirs = readProm(arg.query).root ?? refuse('error');
    const o = outerGroup(theirs);
    if (o === null || o.grouping?.how === 'without') refuse('labelsUnknown');
    const list = o.grouping?.names ?? [];
    if (list.length !== names.length || !list.every((x) => names.includes(x)))
      refuse('noCommonValue');
    put('', other);
    return;
  }
  const has = w.facts.labelsOf(arg.metric ?? '');
  if (has === null && names.length > 0) refuse('labelsUnknown');
  const common = names.filter((x) => has?.includes(x) === true);
  const words =
    common.length === names.length
      ? ''
      : ` on ${labelList(common)}${isSet ? '' : ' group_left ()'}`;
  const by = common.length === 0 ? '' : ` by ${labelList(common)} `;
  const word = ['sum', 'avg', 'min', 'max'].includes(g.fn) ? g.fn : usualWord(g.of, w);
  put(words, `${word}${by}(${other})`);
}

/** A label of another metric beside each line: `x * on (p) group_left (n) max by (p, n) (b_info)`. */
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
  if (join.many === 'right' || join.many === 'both') refuse('manyToMany');
  draw(w);
  const s = single(w) ?? refuse(w.selectors.length === 0 ? 'noMetric' : 'oneSide');
  const p = w.parents.get(s);
  const leaf: PromNode = p?.kind === 'range' && p.sub === null ? p : s;
  if (leaf === s && s.window !== null) refuse('hand');
  const both = [...join.on, ...labels.filter((l) => !join.on.includes(l))];
  const lender = `max by ${labelList(both)} (${selectorText(name)})`;
  w.change((d) => {
    if (leaf === s) rawRate(w, d, s);
    d.wrap(leaf, {
      before: '',
      after: ` * on ${labelList(join.on)} group_left ${labelList(labels)} ${lender}`,
      need: tightOf('*'),
      tight: tightOf('*'),
    });
  });
  sayPairs(w, join);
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

const stepAt = (w: Work, at: number): Step => w.reading.steps[at] ?? refuse('same');

export function dropStep(w: Work, at: number): void {
  const step = stepAt(w, at);
  const n = step.node;
  if (step.what !== 'node' && n.kind === 'selector') {
    const span = (step.what === 'offset' ? n.offset : n.at) ?? refuse('same');
    const before = /\s*$/.exec(w.text.slice(0, span.from))?.[0].length ?? 0;
    w.change((d) => {
      d.own(n, span.from - before, span.to, '');
    });
    return;
  }
  if (hasSides(n)) {
    const gone = n.group?.many === 'right' ? n.left : n.right;
    const metric = selectorsIn(gone)[0]?.metric;
    w.say('sideWent', metric == null ? {} : { metric });
  }
  // A selector directly inside takes its window back.
  const kid = n.kind === 'range' ? n.of : onlyKid(n);
  w.change((d) => {
    liftStep(d, n);
  });
  if (kid?.kind === 'selector') settle(w, kid.index);
}

// Order.

/** A step without the piece in it, to put round another. */
function wrapOf(w: Work, d: Draft, n: PromNode): Wrap {
  const kid = n.kind === 'range' ? n.of : (onlyKid(n) ?? refuse('hand'));
  // Comments stay by themselves.
  const plain = (from: number, to: number) => {
    let out = '';
    let at = from;
    for (const c of w.reading.comments) {
      if (c.from < at || c.to > to) continue;
      out += w.text.slice(at, c.from);
      at = c.to;
    }
    return out + w.text.slice(at, to);
  };
  const before = plain(n.from, kid.outer.from);
  const after = plain(kid.outer.to, n.to);
  if (n.kind === 'range') {
    if (n.sub !== null) return { before, after, need: ATOM };
    if (kid.kind !== 'selector' || kid.window === null) refuse('hand');
    d.own(kid, kid.window.from, kid.window.to, '');
    return { before, after: `[${w.text.slice(n.window.from, n.window.to)}:]${after}`, need: ATOM };
  }
  const tight = tightness(n);
  if (n.kind !== 'binary') return { before, after };
  const isRight = kid === n.right;
  return { before, after, need: isRight !== (n.fn === '^') ? tight + 1 : tight, tight };
}

export function moveStep(w: Work, at: number, by: 1 | -1): void {
  const step = stepAt(w, at);
  if (step.what !== 'node') refuse('same');
  const n = step.node;
  const outer = by === 1 ? w.parents.get(n) : n;
  const inner = by === 1 ? n : n.kind === 'range' ? n.of : onlyKid(n);
  if (outer === undefined || inner === null) refuse(hasSides(n) ? 'oneSide' : 'same');
  if (hasSides(outer) || hasSides(inner)) refuse('oneSide');
  if (isCounterFn(inner) || isCounterFn(outer)) refuse('rateFirst');
  if (inner.kind === 'selector' || inner.kind === 'number') refuse('same');
  if (isPercentile(inner) || isPercentile(outer)) refuse('needsHistogram');
  const kid = inner.kind === 'range' ? inner.of : (onlyKid(inner) ?? refuse('hand'));
  w.change((d) => {
    d.lift(outer, kid);
    d.wrap(kid, wrapOf(w, d, outer));
    d.wrap(kid, wrapOf(w, d, inner));
  });
  if (kid.kind === 'selector') settle(w, kid.index);
}

// Values of a step.

export function setStep(w: Work, at: number, arg: FnArg): void {
  const step = stepAt(w, at);
  const n = step.node;
  if (n.kind === 'selector') {
    const old = (step.what === 'offset' ? n.offset : n.at) ?? refuse('same');
    w.change((d) => {
      d.own(n, old.from, old.to, step.what === 'offset' ? shiftText(arg) : momentText(arg));
    });
    return;
  }
  if (n.kind === 'hand') refuse('hand');
  w.change((d) => {
    d.theirs(n);
    if (n.kind === 'range') setRange(w, d, n, arg);
    else if (n.kind === 'aggregate') setAggregate(w, d, n, arg);
    else if (n.kind === 'call') setCall(w, d, n, arg);
    else setSign(w, d, n, arg);
  });
  if (n.kind === 'aggregate' && arg.labels !== undefined && arg.how !== 'without') {
    const again = w.reading.steps[at]?.node;
    if (again !== undefined) needInside(w, again, arg.labels);
  }
}

/** Writes numbers in the places of those that stand there. */
function setNumbers(
  d: Draft,
  n: Exclude<Step['node'], Selector>,
  places: readonly PromNode[],
  numbers: readonly string[],
): void {
  if (numbers.length > places.length) refuse('wouldChange');
  numbers.forEach((v, k) => {
    const old = places[k];
    if (old === undefined) return;
    if (old.kind !== 'number') refuse('hand');
    d.own(n, old.from, old.to, checked(v, NUMBER));
  });
}

function setRange(w: Work, d: Draft, n: RangeFn, arg: FnArg): void {
  if (arg.window !== undefined) setWindow(w, d, n, checked(arg.window, WINDOW));
  if (arg.step !== undefined) {
    const sub = n.sub ?? refuse('wouldChange');
    if (sub.step !== null && w.hasVariable(sub.step)) refuse('hand');
    const step = arg.step === '' ? '' : checked(arg.step, WINDOW);
    d.own(n, sub.step?.from ?? sub.to - 1, sub.step?.to ?? sub.to - 1, step);
  }
  if (arg.numbers !== undefined)
    setNumbers(
      d,
      n,
      n.args.filter((a) => a !== n.of),
      arg.numbers,
    );
  if (arg.unit === undefined) return;
  if (n.fn !== 'rate' && n.fn !== 'irate') refuse('wouldChange');
  const times = DEFAULTS[arg.unit];
  const p = w.parents.get(n);
  const has =
    p?.kind === 'binary' &&
    p.fn === '*' &&
    p.left === n &&
    p.right.kind === 'number' &&
    Object.values(DEFAULTS).includes(p.right.text);
  if (has) {
    if (times === undefined) d.lift(p, n);
    else d.own(p, p.right.from, p.right.to, times);
  } else if (times !== undefined)
    d.wrap(n, { before: '', after: ` * ${times}`, need: tightOf('*'), tight: tightOf('*') });
}

function setAggregate(w: Work, d: Draft, n: Aggregate, arg: FnArg): void {
  if (arg.numbers !== undefined || arg.text !== undefined) {
    const old = n.param ?? refuse('wouldChange');
    if (old.kind !== 'number') refuse('hand');
    const isText = n.fn === 'count_values';
    if (isText !== (arg.text !== undefined)) refuse('wouldChange');
    if (isText) d.own(n, old.from, old.to, quoteLike(old.text, arg.text ?? ''));
    else setNumbers(d, n, [old], arg.numbers ?? []);
  }
  if (arg.labels === undefined) return;
  const g = n.grouping;
  if (g !== null && w.hasVariable(g)) refuse('hand');
  const how = arg.how ?? g?.how ?? 'by';
  const percent = underQuantile(w, n);
  const names = percent ? arg.labels.filter((l) => l !== 'le') : [...arg.labels];
  // A percentile needs it, so it stays unseen.
  if (percent && how === 'by') names.unshift('le');
  // `without ()` is all labels, `by ()` none.
  const text = names.length === 0 && how === 'by' ? '' : `${how} ${labelList(names)}`;
  if (g === null) {
    if (text === '') return;
    const gap = /^\s/.test(w.text.slice(n.nameAt.to)) ? '' : ' ';
    d.own(n, n.nameAt.to, n.nameAt.to, ` ${text}${gap}`);
  } else if (text !== '') d.own(n, g.from, g.to, text);
  else if (g.after) d.own(n, n.body.to, g.to, '');
  else d.own(n, n.nameAt.to, g.to + w.text.slice(g.to).search(/\S|$/), '');
}

function setCall(w: Work, d: Draft, n: Call, arg: FnArg): void {
  if (arg.replace !== undefined || arg.join !== undefined) {
    const [first, next] = n.args;
    const last = n.args.at(-1);
    if (first === undefined || next === undefined || last === undefined) return refuse('hand');
    if (n.byHand) refuse('hand');
    d.own(n, first.outer.to, last.outer.to, relabelText(n.fn, arg));
    return;
  }
  const numbers = arg.numbers ?? refuse('wouldChange');
  const places = n.args.filter(isNumber);
  // `round(x)` has a place for one more.
  if (places.length === 0 && n.fn === 'round' && numbers.length === 1) {
    const to = n.args[0]?.outer.to ?? refuse('hand');
    d.own(n, to, to, `, ${checked(numbers[0] ?? '', NUMBER)}`);
  } else setNumbers(d, n, places, numbers);
}

function setSign(w: Work, d: Draft, n: Binary, arg: FnArg): void {
  if (arg.numbers !== undefined) {
    const side = isNumber(n.right) ? n.right : isNumber(n.left) ? n.left : refuse('wouldChange');
    setNumbers(d, n, [side], arg.numbers);
  }
  if (arg.bool === undefined || arg.bool === (n.bool !== null)) return;
  if (tightOf(n.fn) !== tightOf('>')) refuse('wouldChange');
  if (n.bool !== null) d.own(n, n.nameAt.to, n.bool.to, '');
  else d.own(n, n.nameAt.to, n.nameAt.to, ' bool');
}

/** Whether a label is on the lines of the query: for the page's own marks. */
export const drawsLabel = (w: Work, label: string): boolean | null =>
  w.reading.root === null ? false : outputs(w.reading.root, label, w.facts);
