/** Group by: where a label goes in nested steps and in queries with two sides (T09 §4.9, "Where a group goes"). */
import { baseOf, drawnAs, hasLabel } from './facts';
import { Lines } from './meet';
import { madeLabel, outputs, selectorsIn } from './labels';
import {
  isNumber,
  type Aggregate,
  type Binary,
  type Labels,
  type PromNode,
  type Selector,
} from './read';
import type { AutoStep, Draft } from './rewrite';
import { labelText } from './values';
import {
  COUNTER_FNS,
  hasSides,
  isAskedItself,
  onlyKid,
  outerGroup,
  PICKS,
  RATE_WINDOW,
  refuse,
  type Work,
} from './work';

const PER_LINE = new Set(['timestamp', 'label_replace', 'label_join']);
const SUMS = new Set([
  ...COUNTER_FNS,
  'changes',
  'count_over_time',
  'sum_over_time',
  'present_over_time',
]);
/** Signs that keep their meaning when both sides are added up first. */
const LINEAR = new Set(['/', '+', '-', '==', '!=', '<', '<=', '>', '>=']);
const ARITHMETIC = new Set(['/', '+', '-']);

export const labelList = (names: readonly string[]): string =>
  `(${names.map(labelText).join(', ')})`;

/** The usual way to put lines of a piece together: amounts add up, levels have an average. */
export function usualWord(n: PromNode, w: Work): 'sum' | 'avg' {
  if (n.kind === 'selector') {
    const kind = drawnAs(n.metric, w.facts);
    return kind === 'counter' || kind === 'bucket' ? 'sum' : 'avg';
  }
  if (n.kind === 'range' && SUMS.has(n.fn)) return 'sum';
  if (n.kind === 'aggregate' && !PICKS.has(n.fn))
    return n.fn === 'sum' || n.fn === 'count' ? 'sum' : 'avg';
  const kid = hasSides(n) ? n.left : onlyKid(n);
  return kid === null ? 'avg' : usualWord(kid, w);
}

/** Puts a bare counter's rate round it, as the server draws it. */
export function wrapRate(w: Work, d: Draft, s: Selector, why?: AutoStep['why']): void {
  d.own(s, s.core.to, s.core.to, `[${RATE_WINDOW}]`);
  d.wrap(s, { before: 'rate(', after: ')', ...(why === undefined ? {} : { auto: why }) });
  if (!w.isBare(s)) w.say('stepCame', { fn: 'rate' });
}

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

/** Adds names to `(a, b)`; `at` is the place of the brackets. */
function addNames(w: Work, d: Draft, n: PromNode, l: Labels, names: readonly string[]): void {
  const fresh = names.filter((x) => !l.names.includes(x)).map(labelText);
  if (fresh.length === 0) return;
  const last = l.items.at(-1);
  if (last !== undefined) {
    const tight = /\w,\w/.test(w.text.slice(l.from, l.to));
    d.own(n, last.to, last.to, fresh.map((x) => (tight ? ',' : ', ') + x).join(''));
    return;
  }
  const open = w.text.indexOf('(', l.from) + 1;
  d.own(n, open, open, fresh.join(', '));
}

/** Takes a name out of `(a, b)`. */
function dropName(d: Draft, n: PromNode, l: Labels, name: string): void {
  const k = l.names.indexOf(name);
  const item = l.items[k];
  if (item === undefined) return;
  const before = l.items[k - 1];
  const after = l.items[k + 1];
  if (before !== undefined) d.own(n, before.to, item.to, '');
  else d.own(n, item.from, after?.from ?? item.to, '');
}

/** Whether every line of a piece comes out of an aggregation that names its labels. */
export function isGrouped(n: PromNode): boolean {
  if (isNumber(n)) return false;
  if (hasSides(n)) {
    if (n.group === null) return isGrouped(n.left) && isGrouped(n.right);
    return isGrouped(n.group.many === 'left' ? n.left : n.right);
  }
  if (n.kind === 'aggregate' && !PICKS.has(n.fn)) return true;
  const kid = onlyKid(n);
  return kid !== null && isGrouped(kid);
}

/** Whether every line of a piece has just the labels that a `by (…)` names. */
function isNamed(n: PromNode): boolean {
  if (hasSides(n) && n.group === null) return isNamed(n.left) && isNamed(n.right);
  const g = outerGroup(n);
  return g !== null && g.grouping?.how !== 'without';
}

/** What an aggregation put here must keep, and the word for it. */
interface Way {
  readonly covered: boolean;
  /** `le` under a percentile, and the labels that a top of each needs. */
  readonly keep: readonly string[];
  readonly word?: 'sum' | undefined;
}

export class Grouping {
  readonly #w: Work;
  readonly #d: Draft;
  readonly #label: string;

  constructor(w: Work, d: Draft, label: string) {
    this.#w = w;
    this.#d = d;
    this.#label = label;
  }

  /** Puts the label into every aggregation on the way in, and an aggregation where there is none. */
  on(n: PromNode, way: Way): void {
    const label = this.#label;
    if (isNumber(n)) return;
    if ((way.covered || isNamed(n)) && outputs(n, label, this.#w.facts) === true) return;
    if (hasSides(n)) {
      this.#sides(n, way);
      return;
    }
    if (n.kind === 'aggregate') {
      this.#aggregate(n, way);
      return;
    }
    if (madeLabel(n) === label) {
      this.#round(n, way);
      return;
    }
    const kid = onlyKid(n);
    if (n.kind === 'selector') {
      this.#leaf(n, n, way);
      return;
    }
    if (kid === null || n.kind === 'number') refuse('hand');
    if (n.kind === 'range') {
      if (n.fn === 'absent_over_time') refuse('noLabel');
      // Over something worked out the label must still be there.
      if (n.sub !== null && (hasSides(kid) || isGrouped(kid))) this.on(kid, way);
      else this.#leaf(n, kid, way);
      return;
    }
    if (n.kind === 'call') {
      if (n.fn === 'absent') refuse('noLabel');
      if (n.fn === 'histogram_quantile') {
        this.on(kid, { ...way, keep: union(['le'], way.keep) });
        return;
      }
      if (PER_LINE.has(n.fn) && !way.covered && !isGrouped(kid)) {
        this.#check(kid);
        this.#round(n, way);
        return;
      }
    }
    this.on(kid, way);
  }

  /** The label must be on every line that goes in. */
  #check(n: PromNode): void {
    const known = outputs(n, this.#label, this.#w.facts);
    if (known === false) refuse(selectorsIn(n).length === 0 ? 'hand' : 'noLabel');
    if (known === null && this.#w.selectors.length > 1) refuse('labelsUnknown');
  }

  /** An aggregation round `n`, whose lines are those of `inner`. */
  #leaf(n: PromNode, inner: PromNode, way: Way): void {
    this.#check(inner);
    if (way.covered) return;
    if (n.kind === 'selector' && !this.#w.isBare(n) && n.window !== null) refuse('hand');
    const kind = n.kind === 'selector' ? drawnAs(n.metric, this.#w.facts) : 'unknown';
    // How long ago, for one, is asked of the value itself: there a counter is a level.
    const isLevel = n.kind === 'selector' && isAskedItself(this.#w, n);
    const word = way.word ?? (isLevel ? 'avg' : usualWord(n, this.#w));
    if (
      !isLevel &&
      n.kind === 'selector' &&
      this.#w.rate &&
      (kind === 'counter' || kind === 'bucket')
    )
      wrapRate(this.#w, this.#d, n, 'kind');
    this.#round(n, way, word);
  }

  #round(n: PromNode, way: Way, word: string = way.word ?? usualWord(n, this.#w)): void {
    if (way.covered) return;
    const by = labelList(union(way.keep, [this.#label]));
    this.#d.wrap(n, { before: `${word} by ${by} (`, after: ')', auto: 'group' });
  }

  #aggregate(n: Aggregate, way: Way): void {
    const [w, d, label] = [this.#w, this.#d, this.#label];
    if (PICKS.has(n.fn)) {
      const each = n.grouping?.how === 'by' ? n.grouping.names : [];
      this.on(n.of, { ...way, keep: union(way.keep, each) });
      return;
    }
    const g = n.grouping;
    if (g === null) {
      const gap = /^\s/.test(w.text.slice(n.nameAt.to)) ? '' : ' ';
      d.own(n, n.nameAt.to, n.nameAt.to, ` by ${labelList(union(way.keep, [label]))}${gap}`);
    } else if (w.hasVariable(g)) refuse('hand');
    else if (g.how === 'by') addNames(w, d, n, g, union(way.keep, [label]));
    else if (way.covered) {
      if (g.names.includes(label)) dropName(d, n, g, label);
    } else {
      w.say('withoutWent', { fn: n.fn });
      d.own(n, g.from, g.to, `by ${labelList(union(way.keep, [label]))}`);
    }
    this.on(n.of, { covered: true, keep: [] });
  }

  #sides(n: Binary, way: Way): void {
    if (n.group !== null) this.#join(n, n.group, way);
    else if (n.fn === 'and' || n.fn === 'unless' || n.fn === 'or') this.#set(n, way);
    else if (isGrouped(n.left) && isGrouped(n.right)) this.#both(n, way);
    else if (way.covered) {
      const known = outputs(n, this.#label, this.#w.facts);
      refuse(known === null ? 'labelsUnknown' : 'noLabel');
    } else if (LINEAR.has(n.fn)) this.#addUp(n, way);
    else {
      // The sum of products isn't the product of sums, so it goes round the whole.
      this.#meet(n);
      for (const side of [n.left, n.right])
        if (isGrouped(side)) this.on(side, { covered: false, keep: [] });
      this.#checkPair(n);
      this.#round(n, way);
    }
  }

  /** A label that pairs keep only if it is one of `on (…)`. */
  #checkPair(n: Binary): void {
    const { match } = n;
    if (match !== null && match.names.includes(this.#label) !== (match.how === 'on'))
      refuse('noLabel');
    if (match === null && isGrouped(n.left) !== isGrouped(n.right)) refuse('noLabel');
  }

  /** The first selector of a side that has the label. */
  #from(n: PromNode): Selector | null {
    const all = selectorsIn(n);
    const known = all.map((s) => hasLabel(s, this.#label, this.#w.facts));
    const found = all[known.indexOf(true)];
    if (found === undefined && known.includes(null)) refuse('labelsUnknown');
    return found ?? null;
  }

  /** Refuses a piece whose lines haven't the label: for want of it, or because the piece can't be split by it. */
  #lacking(n: PromNode): never {
    const all = selectorsIn(n);
    const isThere = all.every((s) => hasLabel(s, this.#label, this.#w.facts) !== false);
    return refuse(isThere ? 'hand' : 'noLabel');
  }

  /** Both sides must have the label, with values in common. */
  #meet(n: Binary): void {
    const [w, label] = [this.#w, this.#label];
    const l = this.#from(n.left);
    const r = this.#from(n.right);
    if (l === null || r === null) return this.#lacking(l === null ? n.left : n.right);
    if (isSame(w, l, r)) return;
    const s = new Lines(w.facts, label, 'refuse').shared(l, r) ?? refuse('labelsUnknown');
    if (s.both === 0) refuse('noCommonValue');
    const alone = (only: Selector, count: number) => {
      if (count > 0)
        w.say('onlyIn', { label, count, ...(only.metric === null ? {} : { metric: only.metric }) });
    };
    alone(l, s.left - s.both);
    alone(r, s.right - s.both);
  }

  /** Both sides are added up already: both get the label, and `on (…)` too. */
  #both(n: Binary, way: Way): void {
    const { match } = n;
    this.#meet(n);
    const inner: Way = { covered: false, keep: way.covered ? [] : way.keep };
    this.on(n.left, inner);
    this.on(n.right, inner);
    if (match === null) return;
    if (this.#w.hasVariable(match)) refuse('hand');
    if (match.how === 'on') addNames(this.#w, this.#d, n, match, [this.#label]);
    else if (match.names.includes(this.#label)) refuse('noLabel');
  }

  /** `a / b` becomes `sum by (y) (a) / sum by (y) (b)`. */
  #addUp(n: Binary, way: Way): void {
    const [w, d] = [this.#w, this.#d];
    this.#meet(n);
    const word = ARITHMETIC.has(n.fn) ? 'sum' : undefined;
    const { match } = n;
    if (isGrouped(n.left) || isGrouped(n.right)) {
      // One side is added up by the labels that pair them: the other must keep them.
      if (match?.how !== 'on') refuse('noLabel');
      const named = isGrouped(n.left) ? n.left : n.right;
      if (match.names.some((x) => outputs(named, x, w.facts) === false)) refuse('noLabel');
      if (w.hasVariable(match)) refuse('hand');
      const side: Way = { covered: false, keep: union(way.keep, match.names) };
      this.on(n.left, { ...side, word });
      this.on(n.right, { ...side, word });
      addNames(w, d, n, match, [this.#label]);
    } else {
      const side: Way = { covered: false, keep: way.keep };
      this.on(n.left, { ...side, word });
      this.on(n.right, { ...side, word });
      if (match !== null) {
        d.own(n, (n.bool ?? n.nameAt).to, match.to, '');
        w.say('wordsWent', { fn: match.how });
      }
    }
    w.say('bothSides');
  }

  #set(n: Binary, way: Way): void {
    if (way.covered) {
      if (!isGrouped(n.left)) {
        if (outputs(n, this.#label, this.#w.facts) === null) refuse('labelsUnknown');
        this.#lacking(n);
      }
    } else if (!isGrouped(n.left)) {
      if (n.fn === 'or' && isGrouped(n.right)) this.#lacking(n);
      this.#check(n.left);
      if (n.fn === 'or') this.#check(n.right);
      this.#round(n, way);
      return;
    }
    const inner: Way = { covered: false, keep: way.keep };
    this.on(n.left, inner);
    // With `on (…)` the other side only says which lines stay.
    if (n.fn !== 'or' && n.match?.how === 'on') return;
    if (n.match?.names.includes(this.#label) === true && n.fn !== 'or') return;
    // One line for all, such as `vector(0)`, can't be split.
    if (!isGrouped(n.right)) this.#lacking(n.right);
    if (n.fn !== 'or') this.#meet(n);
    this.on(n.right, inner);
  }

  /** `many * on (…) group_left (n) one`: what the other side lends stays as it is. */
  #join(n: Binary, group: NonNullable<Binary['group']>, way: Way): void {
    const [w, d, label] = [this.#w, this.#d, this.#label];
    const [many, one] = group.many === 'left' ? [n.left, n.right] : [n.right, n.left];
    if (w.hasVariable(n) && n.byHand) refuse('hand');
    if (group.labels?.names.includes(label) !== true) {
      const mine = this.#from(many);
      if (mine !== null) {
        if (!way.covered && isGrouped(many)) {
          // Its lines are named by its own aggregation; another round the join would only add them up.
          this.on(many, way);
          return;
        }
        this.on(many, { covered: true, keep: [] });
      } else {
        const lender = this.#from(one) ?? refuse('noLabel');
        const [first] = selectorsIn(many);
        const single =
          first === undefined ? null : w.facts.oneValue(label, first.index, lender.index);
        if (single === null) refuse('onlyLent');
        if (!single) refuse('severalValues');
        lend(w, d, n, label);
      }
    }
    this.#round(n, way);
  }

  /**
   * Splits one side by the label and adds the other up to one line for all of them: `sum by (y) (A) / on () group_left ()
   * sum(B)`.
   */
  split(n: PromNode, at: number | undefined): void {
    const [w, d, label] = [this.#w, this.#d, this.#label];
    if (outerGroup(n) !== null) refuse('oneSide');
    let b = n;
    let keep: readonly string[] = [];
    while (!hasSides(b)) {
      if (b.kind === 'aggregate' && PICKS.has(b.fn)) keep = union(keep, b.grouping?.names ?? []);
      b = onlyKid(b) ?? refuse('oneSide');
    }
    if (!LINEAR.has(b.fn) || b.group !== null) refuse('oneSide');
    const chosen = at === undefined ? null : w.selector(at);
    const left = this.#from(b.left);
    const right = this.#from(b.right);
    const isLeft = chosen === null ? left !== null : selectorsIn(b.left).includes(chosen);
    if ((isLeft ? left : right) === null) refuse('noLabel');
    const [many, one] = isLeft ? [b.left, b.right] : [b.right, b.left];
    const { match } = b;
    const oneGroup = outerGroup(one);
    const manyGroup = outerGroup(many);
    const names = (a: Aggregate | null) =>
      a?.grouping?.how === 'without' ? null : (a?.grouping?.names ?? []);
    const [manyNames, oneNames] = [names(manyGroup), names(oneGroup)];
    if (manyNames === null || oneNames === null || match?.how === 'ignoring') refuse('hand');
    if (oneNames.includes(label)) refuse('oneSide');
    // The pairs that stand there must stay: by the labels of both, or by none at all.
    if (match === null && oneNames.some((x) => !manyNames.includes(x))) refuse('hand');
    if ((manyGroup === null) !== (oneGroup === null)) refuse('hand');
    const on = match?.names ?? oneNames;
    const word = ARITHMETIC.has(b.fn) ? 'sum' : undefined;
    const side: Way = { covered: false, keep: union(keep, manyGroup === null ? on : []) };
    this.on(many, { ...side, word });
    if (oneGroup === null) {
      const leaf = selectorsIn(one)[0] ?? refuse('hand');
      const into = one.kind === 'selector' || one.kind === 'range' ? one : refuse('hand');
      if (into === leaf && w.rate && drawnAs(leaf.metric, w.facts) === 'counter')
        wrapRate(w, d, leaf, 'kind');
      const by = on.length === 0 ? '' : ` by ${labelList(on)} `;
      d.wrap(into, { before: `${word ?? usualWord(one, w)}${by}(`, after: ')', auto: 'group' });
    }
    const words = `${isLeft ? 'group_left' : 'group_right'} ()`;
    const place = match ?? b.bool ?? b.nameAt;
    d.own(b, place.to, place.to, match === null ? ` on ${labelList(on)} ${words}` : ` ${words}`);
    const metric = selectorsIn(one)[0]?.metric;
    w.say('oneForAll', { label, ...(metric == null ? {} : { metric }) });
  }
}

/** Two selectors of the same series: `a` and `a offset 1d`, or two parts of one histogram. */
function isSame(w: Work, a: Selector, b: Selector): boolean {
  if (a.metric === null || b.metric === null) return false;
  const filters = (s: Selector) =>
    s.matchers
      .filter((m) => m.label !== '__name__')
      .map((m) => `${m.label}${m.op}${m.value ?? ''}`)
      .sort()
      .join('\n');
  const parts = [a.metric, b.metric].every((m) => w.facts.typeOf(m) === 'histogram');
  const names = parts ? [baseOf(a.metric), baseOf(b.metric)] : [a.metric, b.metric];
  return names[0] === names[1] && filters(a) === filters(b);
}

/** Brings one more label over in a join that is there. */
export function lend(w: Work, d: Draft, n: Binary, label: string): void {
  const { group } = n;
  if (group === null) return;
  if (group.labels === null) d.own(n, group.to, group.to, ` ${labelList([label])}`);
  else addNames(w, d, n, group.labels, [label]);
  const one = group.many === 'left' ? n.right : n.left;
  new Grouping(w, d, label).on(one, { covered: true, keep: [] });
}

/** The labels that a join brings over: just these. */
export function setLent(w: Work, d: Draft, n: Binary, labels: readonly string[]): void {
  const { group } = n;
  const old = group?.labels ?? null;
  // One that brings nothing over only says which side has many.
  if (group === null || old === null || old.names.length === 0 || labels.length === 0)
    return refuse('wouldChange');
  if (labels.some((l) => n.match?.names.includes(l) === true)) refuse('same');
  if (w.hasVariable(group)) refuse('hand');
  const one = group.many === 'left' ? n.right : n.left;
  const by = one.kind === 'aggregate' && one.grouping?.how === 'by' ? one.grouping : null;
  const gone = old.names.filter((l) => !labels.includes(l));
  const fresh = labels.filter((l) => !old.names.includes(l));
  const [first] = gone;
  // One at a time: the places of the others stay.
  if (gone.length + fresh.length > 1 || (first === undefined && fresh.length === 0))
    refuse('wouldChange');
  if (first === undefined) {
    for (const l of fresh) lend(w, d, n, l);
    return;
  }
  dropName(d, n, old, first);
  if (by !== null && one.kind === 'aggregate') dropName(d, one, by, first);
}

export interface GroupEdit {
  readonly do: 'group';
  readonly label: string;
  readonly on: boolean;
  /** One side of a query with two, by one of its selectors; only with `oneForAll`. */
  readonly at?: number;
  /** That side is split by the label, and the other added up to one line for all. */
  readonly oneForAll?: boolean;
}

export function editGroup(w: Work, e: GroupEdit): void {
  const { root } = w;
  if (!e.on) {
    ungroup(w, e.label);
    return;
  }
  // Under a percentile it is there already, and not a label to split by.
  if (e.label === 'le' && w.selectors.some((s) => underQuantile(w, s))) refuse('same');
  if (e.at !== undefined && e.oneForAll !== true && w.selectors.length > 1) refuse('oneSide');
  w.change((d) => {
    const g = new Grouping(w, d, e.label);
    if (e.oneForAll === true) g.split(root, e.at);
    else g.on(root, { covered: false, keep: [] });
  });
}

export function isUnderPercentile(parents: ReadonlyMap<PromNode, PromNode>, s: PromNode): boolean {
  for (let n = parents.get(s); n !== undefined; n = parents.get(n))
    if (n.kind === 'call' && n.fn === 'histogram_quantile') return true;
  return false;
}
export const underQuantile = (w: Work, s: PromNode): boolean => isUnderPercentile(w.parents, s);

/** Takes the label out of every aggregation, but not out of what a join lends or is paired by. */
export function ungroup(w: Work, label: string): void {
  let places = 0;
  const walk = (d: Draft, n: PromNode): void => {
    if (n.kind === 'binary') {
      const gone = [n.left, n.right].every((s) => {
        const g = outerGroup(s)?.grouping;
        return g?.how === 'by' && g.names.includes(label);
      });
      if (n.group === null && n.match?.how === 'on' && gone) dropName(d, n, n.match, label);
      if (n.group === null || n.group.many === 'left') walk(d, n.left);
      if (n.group === null || n.group.many === 'right') walk(d, n.right);
      return;
    }
    if (n.kind === 'aggregate') {
      const g = n.grouping;
      if (g?.how === 'by' && g.names.includes(label)) {
        if (w.hasVariable(g)) refuse('hand');
        if (label === 'le' && underQuantile(w, n)) refuse('same');
        places++;
        if (g.names.length > 1) dropName(d, n, g, label);
        else if (w.autoOf(n)?.why === 'group') d.lift(n, n.of);
        else {
          // `sum by (y) (x)` was `sum(x)`, and `sum(x) by (y)` too.
          const next = g.to + w.text.slice(g.to).search(/\S|$/);
          if (g.after) d.own(n, n.body.to, g.to, '');
          else d.own(n, n.nameAt.to, next, '');
        }
      }
    }
    for (const c of n.kind === 'selector' || n.kind === 'number' ? [] : kidsOf(n)) walk(d, c);
  };
  w.change((d) => {
    walk(d, w.root);
  });
  if (places > 1) w.say('groupsWent', { label });
}

const kidsOf = (
  n: Exclude<PromNode, { kind: 'selector' | 'number' | 'binary' }>,
): readonly PromNode[] => (n.kind === 'aggregate' ? [n.of] : n.kind === 'hand' ? n.inner : n.args);
