/**
 * The unit of a rate, `rate(x[5m]) * 60` for each minute (T09 §4.9). The factor belongs to the rate: it is changed with it,
 * and goes when the rate goes, also from outside a step that keeps the unit, such as `sum(rate(x[5m])) * 60`.
 */
import { selectorsIn } from './labels';
import {
  childrenOf,
  isNumber,
  type Binary,
  type NumberNode,
  type PromNode,
  type RangeFn,
} from './read';
import type { Draft } from './rewrite';
import { hasSides, refuse, type Work } from './work';

const TIMES: Readonly<Record<string, string>> = { minute: '60', hour: '3600' };

/** What a rate is multiplied by for a unit; undefined for each second. */
export const timesOf = (unit: string): string | undefined => TIMES[unit];

/** Aggregations and functions whose result is in the unit of what goes in. */
const KEEPS_UNIT: ReadonlySet<string> = new Set([
  ...['sum', 'avg', 'min', 'max', 'quantile', 'stddev', 'topk', 'bottomk', 'limitk', 'limit_ratio'],
  ...['avg_over_time', 'min_over_time', 'max_over_time', 'last_over_time', 'quantile_over_time'],
  ...['abs', 'sort', 'sort_desc', 'sort_by_label', 'label_replace', 'label_join'],
]);

export const isRate = (n: PromNode | undefined): n is RangeFn =>
  n?.kind === 'range' && (n.fn === 'rate' || n.fn === 'irate');

const hasRate = (n: PromNode): boolean => isRate(n) || childrenOf(n).some(hasRate);
const COMPARES = /^(?:[<>]=?|[=!]=)$/;

/** Whether the result of a step is in the unit of `child`, a piece in it. */
function carries(n: PromNode, child: PromNode): boolean {
  switch (n.kind) {
    case 'range':
    case 'aggregate':
      return n.of === child && KEEPS_UNIT.has(n.fn);
    case 'call':
      return n.args[0] === child && KEEPS_UNIT.has(n.fn);
    case 'hand':
      return n.why === 'minus';
    case 'binary': {
      const isLeft = n.left === child;
      const other = isLeft ? n.right : n.left;
      // One rate by another has no unit.
      if (n.fn === '*' || n.fn === '/') return (isLeft || n.fn === '*') && !hasRate(other);
      if (COMPARES.test(n.fn)) return n.bool === null && (isLeft || isNumber(other));
      if (n.fn === 'and' || n.fn === 'unless') return isLeft;
      return hasSides(n) && (n.fn === '+' || n.fn === '-' || n.fn === 'or');
    }
    default:
      return false;
  }
}

/** The number of a sign that is a unit's factor. */
function factorOf(n: PromNode): NumberNode | null {
  if (n.kind !== 'binary' || n.fn !== '*') return null;
  const found = [n.right, n.left].find(
    (x): x is NumberNode => x.kind === 'number' && Object.values(TIMES).includes(x.text),
  );
  return found !== undefined && selectorsIn(n).length > 0 ? found : null;
}

interface Unit {
  readonly sign: Binary;
  readonly factor: NumberNode;
  readonly of: PromNode;
}

/** The factors that belong to a rate, from the inside out. */
function unitsRound(
  { parents }: { readonly parents: ReadonlyMap<PromNode, PromNode> },
  rate: PromNode,
): readonly Unit[] {
  const out: Unit[] = [];
  let child = rate;
  for (let n = parents.get(rate); n !== undefined && carries(n, child); n = parents.get(n)) {
    const factor = factorOf(n);
    if (n.kind === 'binary' && factor !== null)
      out.push({ sign: n, factor, of: factor === n.right ? n.left : n.right });
    child = n;
  }
  return out;
}

/** The rates whose unit a piece is in. */
const ratesIn = (n: PromNode): readonly RangeFn[] =>
  isRate(n)
    ? [n]
    : childrenOf(n)
        .filter((c) => carries(n, c))
        .flatMap(ratesIn);

/** The factors of these rates, which mustn't belong to another rate too. */
function unitsOf(w: Work, rates: readonly RangeFn[], round?: PromNode): readonly Unit[] {
  const all = new Map<Binary, Unit>();
  for (const r of rates)
    for (const u of unitsRound(w, r)) {
      if (round !== undefined && !(u.sign.from <= round.from && round.to <= u.sign.to)) continue;
      if (ratesIn(u.of).some((x) => !rates.includes(x))) refuse('hand');
      all.set(u.sign, u);
    }
  return [...all.values()];
}

/** For how long the amount of a rate is, and the sign that says so; null when it is not of this rate alone. */
export function unitAt(
  parents: ReadonlyMap<PromNode, PromNode>,
  rate: PromNode,
): { readonly unit: 'second' | 'minute' | 'hour'; readonly sign: Binary | null } | null {
  const [first, ...others] = unitsRound({ parents }, rate);
  if (first === undefined) return { unit: 'second', sign: null };
  if (others.length > 0 || ratesIn(first.of).length > 1) return null;
  return { unit: first.factor.text === TIMES['minute'] ? 'minute' : 'hour', sign: first.sign };
}

/** Takes the units of these rates away, before the rates go or become something else. Pieces must be read again then. */
export function dropUnits(w: Work, rates: readonly RangeFn[]): void {
  lift(w, rates, unitsOf(w, rates));
}

/** Takes the units away that stand round a step whose result will be in none. */
export function dropUnitsRound(w: Work, step: PromNode, next: string): void {
  if (KEEPS_UNIT.has(next)) return;
  const rates = ratesIn(step);
  lift(w, rates, unitsOf(w, rates, step));
}

function lift(w: Work, rates: readonly RangeFn[], units: readonly Unit[]): void {
  if (units.length === 0) return;
  w.say('unitWent', { fn: rates[0]?.fn ?? 'rate' });
  w.change((d) => {
    for (const u of units) d.lift(u.sign, u.of);
  });
}

/** Writes another unit where one stands; false when there is none. */
export function changeUnit(w: Work, d: Draft, rate: RangeFn, times: string | undefined): boolean {
  const [first, ...others] = unitsOf(w, [rate]);
  if (first === undefined) return false;
  for (const u of others) d.lift(u.sign, u.of);
  if (times === undefined) d.lift(first.sign, first.of);
  else d.own(first.sign, first.factor.from, first.factor.to, times);
  return true;
}

/** ` * 60` when all rates of the query are for each minute, so that one set beside them is too. */
export function unitText(w: Work): string {
  const walk = (n: PromNode): readonly RangeFn[] => (isRate(n) ? [n] : childrenOf(n).flatMap(walk));
  const all = walk(w.root).map((r) =>
    unitsRound(w, r).reduce((times, u) => times * Number(u.factor.text), 1),
  );
  const [first] = all;
  const isOne = first !== undefined && all.every((x) => x === first);
  return isOne && Object.values(TIMES).includes(String(first)) ? ` * ${first}` : '';
}
