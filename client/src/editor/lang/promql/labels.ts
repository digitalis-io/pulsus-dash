/** Which labels the lines of a piece have, and which two sides are paired by (T09 §4.9). `null`: not known. */
import { unquote } from '../strings';
import { hasLabel, type Facts } from './facts';
import {
  childrenOf,
  isNumber,
  type Aggregate,
  type Binary,
  type PromNode,
  type Selector,
} from './read';
import { onlyKid, PICKS } from './work';

type Maybe = boolean | null;
const and = (a: Maybe, b: Maybe): Maybe =>
  a === false || b === false ? false : a === null || b === null ? null : true;

/** Functions whose lines have none of the labels they were given. */
const BLANK = new Set(['absent', 'absent_over_time']);
const RENAMES = new Set(['label_replace', 'label_join']);

const textOf = (n: PromNode | null | undefined): string | null =>
  n?.kind === 'number' && /^["'`]/.test(n.text) ? unquote(n.text) : null;

/** The label that `label_replace` or `label_join` writes; null for any other piece. */
export const madeLabel = (n: PromNode): string | null =>
  n.kind === 'call' && RENAMES.has(n.fn) ? textOf(n.args[1]) : null;

/** A query whose lines aren't one for each series of its first metric, so nobody can say how many of them pair. */
export type Uncounted =
  { readonly why: 'several' } | { readonly why: 'made'; readonly label: string };

/** Why the pairs of the first metric's series aren't those of the lines of `root`, paired by `on`; null when they are. */
export function uncounted(root: PromNode, on: readonly string[]): Uncounted | null {
  if (selectorsIn(root).length !== 1) return { why: 'several' };
  const made = (n: PromNode): string | null => {
    const label = madeLabel(n);
    if (label !== null && on.includes(label)) return label;
    return childrenOf(n).reduce<string | null>((found, c) => found ?? made(c), null);
  };
  const label = made(root);
  return label === null ? null : { why: 'made', label };
}

/** The label that `count_values` writes. */
export const countedLabel = (n: Aggregate): string | null =>
  n.fn === 'count_values' ? textOf(n.param) : null;

/** Answers by piece: an edit reads its own pieces, and its facts don't change meanwhile. */
const known = new WeakMap<PromNode, Map<string, Maybe>>();

/** Whether the lines of a piece can have a label. */
export function outputs(n: PromNode, label: string, facts: Facts): Maybe {
  let mine = known.get(n);
  if (mine === undefined) known.set(n, (mine = new Map<string, Maybe>()));
  let found = mine.get(label);
  if (found === undefined) mine.set(label, (found = lookUp(n, label, facts)));
  return found;
}

function lookUp(n: PromNode, label: string, facts: Facts): Maybe {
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
      if (countedLabel(n) === label) return true;
      if (n.grouping === null) return false;
      const named = n.grouping.names.includes(label);
      return named === (n.grouping.how === 'by') ? of(n.of) : false;
    }
    case 'binary': {
      if (isNumber(n)) return false;
      if (isNumber(n.left)) return of(n.right);
      if (isNumber(n.right)) return of(n.left);
      // Only what all lines have.
      if (n.fn === 'or') return and(of(n.left), of(n.right));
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

const inside = new WeakMap<PromNode, readonly Selector[]>();

export function selectorsIn(n: PromNode): readonly Selector[] {
  let found = inside.get(n);
  if (found === undefined) {
    found = n.kind === 'selector' ? [n] : childrenOf(n).flatMap(selectorsIn);
    inside.set(n, found);
  }
  return found;
}
