/**
 * What a query must still mean after a press (T09-020 rule 7), looked at in one place for every edit. An edit works on the
 * whole query or on the piece it names; whatever it did, the new text is compared with the old one here:
 *
 * - two sides that differed must not become the same, or the comparison is gone;
 * - two sides must still have the labels that pair them, or no line finds its partner;
 * - they must not be asked for values of such a label that the other side is asked not to have;
 * - an aggregation must still get the labels it is by, or its lines are thrown together;
 * - what counts as one number must stay one line, or it is none;
 * - the side of a join that has one line for several must still have only one for each of them.
 *
 * What was so before is the person's own, and stays allowed.
 */
import type { Facts } from './facts';
import { Lines } from './meet';
import { outputs, pairedBy, selectorsIn } from './labels';
import { childrenOf, type Binary, type PromNode, type PromReading, type Selector } from './read';
import { hasSides, outerGroup, refuse } from './work';

/** Whether series go into both sides of a sign, also as one number (`a / scalar(b)`). */
export const isTwoSided = (n: PromNode): n is Binary =>
  n.kind === 'binary' && selectorsIn(n.left).length > 0 && selectorsIn(n.right).length > 0;

const wordsOf = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * A piece as a text in which spaces, comments, brackets round it and the order of filters don't count, nor filters on
 * labels in `without`.
 */
function plain(r: PromReading, n: PromNode, without: ReadonlySet<string>): string {
  if (n.kind === 'selector') return selectorPlain(r, n, without);
  let out = '';
  let at = n.from;
  const own = (to: number) => {
    for (const c of r.comments) {
      if (c.from < at || c.to > to) continue;
      out += r.text.slice(at, c.from);
      at = c.to;
    }
    out += r.text.slice(at, to);
  };
  for (const c of childrenOf(n)) {
    own(c.outer.from);
    out += `(${plain(r, c, without)})`;
    at = c.outer.to;
  }
  own(n.to);
  return out.replace(/\s+/g, '');
}

/** The filters of a selector, each in one way of writing. */
const filtersOf = (r: PromReading, s: Selector, without: ReadonlySet<string> = new Set()) =>
  s.matchers
    .filter((m) => m.label !== '__name__' && !without.has(m.label))
    .map((m) => {
      const value = m.values?.toSorted().join('|');
      return `${m.label}${m.op}${value ?? r.text.slice(m.valueAt.from, m.valueAt.to)}`;
    })
    .sort();

function selectorPlain(r: PromReading, s: Selector, without: ReadonlySet<string>): string {
  const rest = [s.window, s.offset, s.at].map((x) =>
    x === null ? '' : wordsOf(r.text.slice(x.from, x.to)),
  );
  return [s.metric ?? '', ...filtersOf(r, s, without), ...rest].join(' ');
}

interface Faults {
  /** Signs with the same on both sides. */
  readonly alike: readonly string[];
  /** For each sign the labels that only one side has, and those it can't bring over. */
  readonly unpaired: readonly { readonly fn: string; readonly labels: readonly string[] }[];
  /** Labels whose filters on the two sides of a sign leave nothing, by what the text alone says. */
  readonly apart: readonly string[];
  /** Labels to group by that no line has. */
  readonly lost: readonly string[];
  /** How many `scalar(…)` get lines with labels, so more than one. */
  readonly many: number;
  /** Of each side that must have one line for a pair, whether it is added up, and which labels tell lines apart there that nothing pairs by. */
  readonly ones: readonly { readonly isAdded: boolean; readonly labels: readonly string[] }[];
}

const SETS: ReadonlySet<string> = new Set(['and', 'or', 'unless']);

/** Whether every line of a piece has the same value of a label, by its filters. */
const isOneValue = (n: PromNode, label: string): boolean =>
  selectorsIn(n).every((s) =>
    s.matchers.some((m) => m.label === label && !m.op.startsWith('!') && m.values?.length === 1),
  );

function faultsOf(r: PromReading, facts: Facts): Faults {
  const alike: string[] = [];
  const unpaired: { fn: string; labels: string[] }[] = [];
  const lost: string[] = [];
  let many = 0;
  const ones: { isAdded: boolean; labels: string[] }[] = [];
  const names = new Set<string>(
    r.selectors.flatMap((s) => (s.metric === null ? [] : (facts.labelsOf(s.metric) ?? []))),
  );
  const walk = (n: PromNode): void => {
    if (isTwoSided(n) && isAlike(r, n, names, facts)) alike.push(n.fn);
    if (hasSides(n)) {
      const labels = unpairedLabels(n, names, facts);
      if (labels.length > 0) unpaired.push({ fn: n.fn, labels });
      if (n.match?.how === 'on' && !SETS.has(n.fn)) {
        const known = [...n.match.names, ...(n.group?.labels?.names ?? [])];
        const { group, match } = n;
        // Without one of the labels on both sides no line finds another.
        const isPaired =
          group !== null ||
          match.names.every((l) =>
            [n.left, n.right].every((side) => outputs(side, l, facts) !== false),
          );
        const single =
          group === null ? [n.left, n.right] : [group.many === 'left' ? n.right : n.left];
        for (const one of single) {
          const apart = [...names].filter(
            (l) => !known.includes(l) && outputs(one, l, facts) === true && !isOneValue(one, l),
          );
          ones.push({ isAdded: isPaired && outerGroup(one) !== null, labels: apart });
        }
      }
    }
    if (n.kind === 'aggregate' && n.grouping?.how === 'by')
      lost.push(...n.grouping.names.filter((l) => outputs(n.of, l, facts) === false));
    if (n.kind === 'call' && n.fn === 'scalar') {
      const [of] = n.args;
      if (of !== undefined && [...names].some((l) => outputs(of, l, facts) === true)) many++;
    }
    childrenOf(n).forEach(walk);
  };
  if (r.root !== null) walk(r.root);
  const filtered = new Set(
    r.selectors.flatMap((s) => s.matchers.filter((m) => m.values !== null).map((m) => m.label)),
  );
  const { root } = r;
  const apart =
    root === null || r.selectors.length < 2
      ? []
      : [...filtered].filter((l) => new Lines(facts, l, 'never').isEmpty(root));
  return { alike, unpaired, apart, lost, many, ones };
}

/**
 * Whether each line meets itself: `x / x`, and `x{a="1"} / x` too when lines are paired by `a`. For `and`, `or` and `unless`
 * such a filter says something.
 */
function isAlike(r: PromReading, n: Binary, names: ReadonlySet<string>, facts: Facts): boolean {
  if (selectorsIn(n.left).length !== selectorsIn(n.right).length) return false;
  const isSet = SETS.has(n.fn);
  const paired = isSet ? [] : [...names].filter((l) => pairedBy(n, l, facts) === true);
  const without = new Set(paired);
  // `x{a="1"} unless x` leaves nothing: whatever is on the left is on the right.
  if (n.fn === 'unless') {
    const right = selectorsIn(n.right);
    const isWider = selectorsIn(n.left).every((s, k) => {
      const mine = filtersOf(r, s);
      const other = right[k];
      return other !== undefined && filtersOf(r, other).every((f) => mine.includes(f));
    });
    return isWider && plain(r, n.left, names) === plain(r, n.right, names);
  }
  // `100 * x / x` is always 100.
  const [left, right] = n.fn === '/' ? [bare(n.left), bare(n.right)] : [n.left, n.right];
  return plain(r, left, without) === plain(r, right, without);
}

/** A piece without the numbers that it is multiplied or divided by. */
function bare(n: PromNode): PromNode {
  if (n.kind !== 'binary') return n;
  if ((n.fn === '*' || n.fn === '/') && n.right.kind === 'number') return bare(n.left);
  return n.fn === '*' && n.left.kind === 'number' ? bare(n.right) : n;
}

function unpairedLabels(n: Binary, names: ReadonlySet<string>, facts: Facts): string[] {
  const has = (side: PromNode, l: string) => outputs(side, l, facts);
  const out: string[] = [];
  if (n.group !== null) {
    const one = n.group.many === 'left' ? n.right : n.left;
    out.push(...(n.group.labels?.names ?? []).filter((l) => has(one, l) === false));
  }
  if (n.match?.how === 'on')
    return [
      ...out,
      ...n.match.names.filter((l) => has(n.left, l) === false || has(n.right, l) === false),
    ];
  // Lines of both sides are shown, so nothing has to pair.
  if (n.fn === 'or') return out;
  for (const l of names) {
    if (n.match?.names.includes(l) === true) continue;
    const [a, b] = [has(n.left, l), has(n.right, l)];
    if ((a === true && b === false) || (a === false && b === true)) out.push(l);
  }
  return out;
}

/** Refuses a press after which the query no longer means what it did, beside what was pressed. */
export function checkSense(before: PromReading, after: PromReading, facts: Facts): void {
  const now = faultsOf(after, facts);
  const isDouble = now.ones.some((o) => o.labels.length > 0);
  if (
    now.many === 0 &&
    !isDouble &&
    [now.alike, now.unpaired, now.apart, now.lost].every((x) => x.length === 0)
  )
    return;
  const old = faultsOf(before, facts);
  if (now.alike.some((fn) => !old.alike.includes(fn))) refuse('sameSides');
  const isOld = (x: { fn: string; labels: readonly string[] }) =>
    old.unpaired.some((o) => o.fn === x.fn && x.labels.every((l) => o.labels.includes(l)));
  if (!now.unpaired.every(isOld)) refuse('unpaired');
  if (now.apart.length > 0 && old.apart.length === 0) refuse('wouldEmpty');
  if (now.lost.some((l) => !old.lost.includes(l))) refuse('noLabel');
  if (now.many > old.many) refuse('manyToMany');
  // Of a metric as it is nobody knows here whether it has several; of one that was added up it is known.
  const isSame = now.ones.length === old.ones.length;
  const isNew = now.ones.some((o, i) => {
    const was = old.ones[i];
    return was?.isAdded === true && o.labels.some((l) => !was.labels.includes(l));
  });
  if (isSame && isNew) refuse('manyToMany');
}
