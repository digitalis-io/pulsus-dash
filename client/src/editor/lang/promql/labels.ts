/** Which labels the lines of a piece have, and which two sides are paired by (T09 §4.9). `null`: not known. */
import { unquote } from '../strings';
import { hasLabel, type Facts } from './facts';
import { isNumber, type Binary, type PromNode, type Selector } from './read';
import { onlyKid, PICKS } from './work';

type Maybe = boolean | null;
const and = (a: Maybe, b: Maybe): Maybe =>
  a === false || b === false ? false : a === null || b === null ? null : true;
const or = (a: Maybe, b: Maybe): Maybe =>
  a === true || b === true ? true : a === null || b === null ? null : false;

/** Functions whose lines have none of the labels they were given. */
const BLANK = new Set(['absent', 'absent_over_time']);
const RENAMES = new Set(['label_replace', 'label_join']);

const textOf = (n: PromNode | null | undefined): string | null =>
  n?.kind === 'number' && /^["'`]/.test(n.text) ? unquote(n.text) : null;

/** The label that `label_replace` or `label_join` writes; null for any other piece. */
export const madeLabel = (n: PromNode): string | null =>
  n.kind === 'call' && RENAMES.has(n.fn) ? textOf(n.args[1]) : null;

/** Whether the lines of a piece can have a label. */
export function outputs(n: PromNode, label: string, facts: Facts): Maybe {
  const of = (k: PromNode | null) => (k === null ? false : outputs(k, label, facts));
  switch (n.kind) {
    case 'number':
      return false;
    case 'selector':
      return hasLabel(n, label, facts);
    case 'hand':
      return n.why === 'minus' ? of(onlyKid(n)) : null;
    case 'range':
      return BLANK.has(n.fn) ? false : of(n.of);
    case 'call':
      if (isNumber(n) || BLANK.has(n.fn)) return false;
      if (madeLabel(n) === label) return true;
      if (n.fn === 'histogram_quantile' && label === 'le') return false;
      return of(onlyKid(n));
    case 'aggregate': {
      if (PICKS.has(n.fn)) return of(n.of);
      if (n.fn === 'count_values' && textOf(n.param) === label) return true;
      if (n.grouping === null) return false;
      const named = n.grouping.names.includes(label);
      return named === (n.grouping.how === 'by') ? of(n.of) : false;
    }
    case 'binary': {
      if (isNumber(n)) return false;
      if (isNumber(n.left)) return of(n.right);
      if (isNumber(n.right)) return of(n.left);
      if (n.fn === 'or') return or(of(n.left), of(n.right));
      if (n.fn === 'and' || n.fn === 'unless') return of(n.left);
      if (n.group !== null) {
        if (n.group.labels?.names.includes(label) === true) return true;
        return of(n.group.many === 'left' ? n.left : n.right);
      }
      if (n.match === null) return and(of(n.left), of(n.right));
      const named = n.match.names.includes(label);
      return named === (n.match.how === 'on') ? of(n.left) : false;
    }
  }
}

/** Whether two sides are paired by a label, so that lines with different values of it never meet. */
export function pairedBy(n: Binary, label: string, facts: Facts): Maybe {
  if (n.match?.how === 'on') return n.match.names.includes(label);
  if (n.match?.names.includes(label) === true) return false;
  return and(outputs(n.left, label, facts), outputs(n.right, label, facts));
}

export function selectorsIn(n: PromNode): Selector[] {
  if (n.kind === 'selector') return [n];
  if (n.kind === 'number') return [];
  const kids =
    n.kind === 'binary'
      ? [n.left, n.right]
      : n.kind === 'hand'
        ? n.inner
        : n.kind === 'aggregate'
          ? [n.of]
          : n.args;
  return kids.flatMap(selectorsIn);
}
