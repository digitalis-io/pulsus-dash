/**
 * The functions of a query as its rows show them (T09 §4.9): each once, with everything that it is changed by. Several
 * steps of the text are one row where they are one thing to a person: the unit of a rate, a label of another metric, the
 * average of a histogram, the change since a day ago. The text stays what it is; a row only says which of its steps it
 * stands for.
 */
import type { MetricKind, PromEdit } from '../../editor/lang/promql/edit';
import { baseOf } from '../../editor/lang/promql/facts';
import type { FnId } from '../../editor/lang/promql/functions';
import {
  childrenOf,
  isNumber,
  type Binary,
  type PromNode,
  type PromReading,
  type Selector,
  type Span,
  type Step,
} from '../../editor/lang/promql/read';
import { parentsOf } from '../../editor/lang/promql/rewrite';
import { isRate, unitAt } from '../../editor/lang/promql/unit';
import { hasSides, PICKS } from '../../editor/lang/promql/work';
import { functionAt, groupsOf } from './asked';

export type RateUnit = 'second' | 'minute' | 'hour';

export interface Row {
  /** The step whose values show. */
  readonly step: Step;
  readonly fn: FnId | null;
  /** The same step on a side that is a copy: whatever is done to the one is done to these. */
  readonly twins: readonly number[];
  /** The sides that it stands in, but for those that a row stands for. */
  readonly sides: readonly ('left' | 'right')[];
  readonly unit?: RateUnit;
  /** The limit of a share. */
  readonly limit?: string;
  /** It stands for several steps, so nothing is moved into it. */
  readonly isWhole: boolean;
  /** Steps that go with it when it is taken out. */
  readonly parts: readonly number[];
}

/** The signs between two metrics, as the list of functions has them. */
const TWO: Readonly<Record<string, FnId>> = {
  '/': 'divide_by',
  '-': 'minus_metric',
  '+': 'plus_metric',
  '*': 'times_metric',
  '>': 'above_metric',
  '<': 'below_metric',
  and: 'and',
  unless: 'unless',
  or: 'or',
};

const isNumberOf = (n: PromNode, text: string) => n.kind === 'number' && n.text === text;

function selectorsIn(n: PromNode): readonly Selector[] {
  return n.kind === 'selector' ? [n] : childrenOf(n).flatMap(selectorsIn);
}

/** A piece as text without spaces, comments and some stretches. */
function plain(r: PromReading, n: PromNode, without: readonly Span[]): string {
  let out = '';
  let at = n.from;
  for (const c of [...r.comments, ...without].toSorted((a, b) => a.from - b.from)) {
    if (c.from < at || c.to > n.to) continue;
    out += r.text.slice(at, c.from);
    at = c.to;
  }
  return (out + r.text.slice(at, n.to)).replace(/\s+/g, '');
}

/** Steps that choose lines by their values. What a line was earlier doesn't depend on whether it was chosen then. */
function unchosen(n: PromNode): PromNode {
  if (n.kind === 'aggregate' && PICKS.has(n.fn)) return unchosen(n.of);
  const isLimit =
    n.kind === 'binary' && n.bool === null && /^(?:[<>]=?|[=!]=)$/.test(n.fn) && isNumber(n.right);
  return isLimit ? unchosen(n.left) : n;
}

interface Copy {
  /** The piece on the left that stands on the right once more. */
  readonly of: PromNode;
  readonly fn: 'change' | 'histogram_average' | 'histogram_share';
  readonly limit?: string;
}

/** What a sign with the same on both sides is; null for any other. */
function copyOf(
  r: PromReading,
  n: Binary,
  up: (n: PromNode) => PromNode | undefined,
  typeOf: (metric: string) => MetricKind,
): Copy | null {
  if (n.fn !== '/' || n.match !== null) return null;
  const [left, right] = [selectorsIn(n.left), selectorsIn(n.right)];
  if (left.length === 0 || left.length !== right.length) return null;
  const minus = up(n);
  const times = minus === undefined ? undefined : up(minus);
  if (
    minus?.kind === 'binary' &&
    minus.fn === '-' &&
    minus.left === n &&
    isNumberOf(minus.right, '1') &&
    times?.kind === 'binary' &&
    times.fn === '*' &&
    times.left === minus &&
    isNumberOf(times.right, '100')
  ) {
    const shifts = right.flatMap((s) => (s.offset === null ? [] : [s.offset]));
    const texts = new Set(shifts.map((s) => r.text.slice(s.from, s.to).replace(/\s+/g, ' ')));
    const isShifted =
      shifts.length === right.length && texts.size === 1 && left.every((s) => s.offset === null);
    const again = plain(r, n.right, shifts);
    const of = [n.left, unchosen(n.left)].find((x) => plain(r, x, []) === again);
    if (isShifted && of !== undefined) return { fn: 'change', of };
  }
  const [a, b] = [left[0], right[0]];
  if (left.length > 1 || a?.metric == null || b?.metric == null) return null;
  if (typeOf(a.metric) !== 'histogram' || typeOf(b.metric) !== 'histogram') return null;
  const base = baseOf(b.metric);
  const limits = a.matchers.filter((m) => m.label === 'le');
  const [limit] = limits;
  const isAverage = a.metric === `${base}_sum` && limits.length === 0;
  const isShare = a.metric === `${base}_bucket` && limits.length === 1 && limit?.op === '=';
  if (b.metric !== `${base}_count` || (!isAverage && !isShare)) return null;
  const form = (s: Selector, side: PromNode) => {
    const filters = s.matchers.filter((m) => m.label !== 'le' && m.label !== '__name__');
    return `${plain(r, side, [s.core])} ${filters
      .map((m) => plain(r, { ...s, from: m.from, to: m.to }, []))
      .sort()
      .join()}`;
  };
  if (form(a, n.left) !== form(b, n.right)) return null;
  return isAverage
    ? { fn: 'histogram_average', of: n.left }
    : { fn: 'histogram_share', of: n.left, limit: limit?.value ?? '' };
}

/** A metric that is always 1, by how people name them. */
const isInfo = (n: PromNode): boolean =>
  n.kind === 'selector' && n.metric?.endsWith('_info') === true;

/**
 * The step of the metric that lends a label: `group by (…)` round the metric alone, or as people write it for one that is
 * 1 by its name, `max by (…)` or nothing. Any other sign multiplies by the values of the metric, which is no label.
 */
function lenderOf(n: Binary): PromNode | null {
  if (n.fn !== '*' || (n.group?.labels?.names.length ?? 0) === 0) return null;
  const one = n.group?.many === 'left' ? n.right : n.left;
  const isBare = (x: PromNode) =>
    x.kind === 'selector' && x.window === null && x.offset === null && x.at === null;
  if (isBare(one)) return isInfo(one) ? one : null;
  if (one.kind !== 'aggregate' || !isBare(one.of)) return null;
  return one.fn === 'group' || (one.fn === 'max' && isInfo(one.of)) ? one : null;
}

/** The rows of a query, in the order in which its functions work. */
export function viewOf(r: PromReading, typeOf: (metric: string) => MetricKind): readonly Row[] {
  const parents = parentsOf(r.root);
  const up = (n: PromNode) => parents.get(n);
  const pieces = new Map<PromNode, Step>();
  for (const s of r.steps) if (s.what === 'piece') pieces.set(s.node, s);
  const indexOf = (n: PromNode | undefined) => (n === undefined ? undefined : pieces.get(n)?.index);

  const hidden = new Set<number>();
  const twins = new Map<number, number[]>();
  const units = new Map<number, RateUnit>();
  /** What stands for several steps, and the piece that it is. */
  const wholes = new Map<number, Partial<Row>>();
  const pieceOf = new Map<number, PromNode>();
  /** Signs that are no fork to look at: one of their sides is part of a row. */
  const folded = new Set<Binary>();
  const hide = (...all: readonly (number | undefined)[]) => {
    for (const i of all) if (i !== undefined) hidden.add(i);
  };
  const isIn = (s: Step, n: PromNode) => n.from <= s.node.from && s.node.to <= n.to;

  /** The right side is a copy of a piece on the left: its steps go with those there. */
  const pair = (n: Binary, copied: PromNode): void => {
    folded.add(n);
    const of = (side: PromNode) => r.steps.filter((s) => s.what !== 'offset' && isIn(s, side));
    const right = of(n.right);
    of(copied).forEach((s, k) => {
      const twin = right[k];
      if (twin === undefined) return;
      hide(twin.index);
      twins.set(s.index, [...(twins.get(s.index) ?? []), twin.index]);
    });
  };

  for (const n of pieces.keys()) {
    if (n.kind === 'range' && isRate(n)) {
      const at = unitAt(parents, n);
      const own = indexOf(n);
      if (at === null || own === undefined) continue;
      units.set(own, at.unit);
      hide(at.sign === null ? undefined : indexOf(at.sign));
      continue;
    }
    if (n.kind !== 'binary' || !hasSides(n)) continue;
    const own = indexOf(n);
    if (own === undefined || n.byHand) continue;
    const copy = copyOf(r, n, up, typeOf);
    if (copy !== null) {
      pair(n, copy.of);
      if (copy.fn === 'change') {
        const [minus, times] = [indexOf(up(n)), indexOf(up(up(n) ?? n))];
        const [first, ...others] = r.steps.filter((s) => s.what === 'offset' && isIn(s, n.right));
        if (first === undefined || minus === undefined || times === undefined) continue;
        hide(own, minus, times, ...others.map((s) => s.index));
        wholes.set(first.index, { fn: copy.fn, parts: [times, minus, own] });
        pieceOf.set(first.index, n);
        twins.set(
          first.index,
          others.map((s) => s.index),
        );
      } else {
        const { fn, limit } = copy;
        wholes.set(own, { fn, ...(limit === undefined ? {} : { limit }) });
        // Its two rates are of the same time, so neither has a unit that shows.
        for (const s of r.steps) if (isIn(s, n.left)) units.delete(s.index);
      }
      continue;
    }
    const lender = lenderOf(n);
    if (lender !== null) {
      folded.add(n);
      hide(indexOf(lender));
      wholes.set(own, { fn: 'label_from' });
      continue;
    }
    const over = up(n);
    if (n.fn === '/' && over?.kind === 'binary' && over.fn === '*' && over.left === n) {
      const times = indexOf(over);
      if (times === undefined || !isNumberOf(over.right, '100')) continue;
      hide(times);
      wholes.set(own, { fn: 'share_of', parts: [times, own] });
    }
  }

  const sidesOf = (n: PromNode): ('left' | 'right')[] => {
    const out: ('left' | 'right')[] = [];
    for (let kid = n, p = up(n); p !== undefined; kid = p, p = up(p))
      if (p.kind === 'binary' && hasSides(p) && !folded.has(p))
        out.unshift(p.left === kid ? 'left' : 'right');
    return out;
  };
  const twoOf = (n: PromNode): FnId | null =>
    hasSides(n) && !isNumber(n) ? (TWO[(n as Binary).fn] ?? null) : null;

  /** The copies of a step, and the copies of those: each once, though a side that is compared may have copies in it too. */
  const twinsOf = (at: number, found = new Set<number>()): readonly number[] => {
    for (const t of twins.get(at) ?? []) {
      if (found.has(t)) continue;
      found.add(t);
      twinsOf(t, found);
    }
    return [...found];
  };

  /** The last first, so that the numbers of those before it stay. */
  const down = (all: readonly number[]) => [...new Set(all)].toSorted((a, b) => b - a);

  return r.steps.flatMap((step): Row[] => {
    if (hidden.has(step.index)) return [];
    const whole = wholes.get(step.index);
    const unit = units.get(step.index);
    const mine = twinsOf(step.index);
    return [
      {
        step,
        fn: functionAt(step) ?? twoOf(step.node),
        twins: mine,
        sides: sidesOf(pieceOf.get(step.index) ?? step.node),
        isWhole: whole !== undefined,
        ...(unit === undefined ? {} : { unit }),
        ...whole,
        // Each of its steps goes with its copies.
        parts: down((whole?.parts ?? [step.index]).flatMap((k) => [k, ...twinsOf(k)])),
      },
    ];
  });
}

/** Whether one side of the query is the other once more, so that nobody looks at one of them alone. */
export const isCompared = (rows: readonly Row[]): boolean =>
  rows.some((r) => r.fn === 'change' || r.fn === 'histogram_average' || r.fn === 'histogram_share');

/** The edits that take a row out of the query, with all that it stands for. */
export function takenOut(r: PromReading, row: Row): readonly PromEdit[] {
  if (row.fn === 'histogram_average' || row.fn === 'histogram_share')
    return [{ do: 'add', fn: 'histogram_quantile' }];
  const drops = row.parts.map((step) => ({ do: 'drop' as const, step }));
  if (row.fn !== 'label_from' || row.step.node.kind !== 'binary') return drops;
  // Without the join nothing has its labels.
  const lent = row.step.node.group?.labels?.names ?? [];
  const groups = groupsOf(r.root);
  return [
    ...lent
      .filter((l) => groups.includes(l))
      .map((label) => ({ do: 'group' as const, label, on: false })),
    ...drops,
  ];
}
