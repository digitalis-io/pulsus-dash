/** Steps that are there: taken out, moved and given other values (T09 §4.9). */
import { checked, momentText, NUMBER, relabelText, shiftText, WINDOW, type FnArg } from './args';
import { labelList, setLent, underQuantile } from './group';
import { selectorsIn } from './labels';
import { liftStep, settle } from './metric';
import {
  isNumber,
  isWritten,
  type Aggregate,
  type Binary,
  type Call,
  type PromNode,
  type RangeFn,
  type Selector,
  type Step,
  type StepNode,
} from './read';
import { ATOM, tightness, tightOf, type Draft, type Wrap } from './rewrite';
import { isTwoSided } from './sense';
import { isPercentile, needInside, setWindow } from './steps';
import { changeUnit, dropUnits, isRate, timesOf } from './unit';
import { quoteLike } from './values';
import { hasSides, isCounterFn, onlyKid, refuse, type Work } from './work';

const stepAt = (w: Work, at: number): Step => w.reading.steps[at] ?? refuse('same');

const isScalar = (n: PromNode) => n.kind === 'call' && n.fn === 'scalar';

export function dropStep(w: Work, at: number): void {
  const first = stepAt(w, at).node;
  // The unit stands round the rate, so further on in the list.
  if (isRate(first)) dropUnits(w, [first]);
  const step = stepAt(w, at);
  const n = step.node;
  if (step.what !== 'piece' && n.kind === 'selector') {
    const span = (step.what === 'offset' ? n.offset : n.at) ?? refuse('same');
    const before = /\s*$/.exec(w.text.slice(0, span.from))?.[0].length ?? 0;
    w.change((d) => {
      d.own(n, span.from - before, span.to, '');
    });
    return;
  }
  if (isScalar(n) && w.parents.has(n)) refuse('hand');
  if (isTwoSided(n)) {
    const isLeft = n.group?.many === 'right' || (!hasSides(n) && onlyKid(n) === n.right);
    const gone = isLeft ? n.left : n.right;
    const metric = selectorsIn(gone)[0]?.metric;
    const stays = selectorsIn(isLeft ? n.right : n.left).some((s) => s.metric === metric);
    // What was compared with itself is there still.
    if (!stays) w.say('sideWent', metric == null ? {} : { metric });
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
  if (n.kind === 'hand') return { before, after, need: tight + 1, tight };
  if (n.kind !== 'binary') return { before, after };
  const isRight = kid === n.right;
  return { before, after, need: isRight !== (n.fn === '^') ? tight + 1 : tight, tight };
}

export function moveStep(w: Work, at: number, by: 1 | -1): void {
  const step = stepAt(w, at);
  if (step.what !== 'piece') refuse('same');
  const n = step.node;
  const outer = by === 1 ? w.parents.get(n) : n;
  const inner = by === 1 ? n : n.kind === 'range' ? n.of : onlyKid(n);
  if (outer === undefined || inner === null) refuse(hasSides(n) ? 'oneSide' : 'same');
  if (hasSides(outer) || hasSides(inner)) refuse('oneSide');
  // What makes one number of series stays where a number is needed.
  if (isScalar(outer) || isScalar(inner)) refuse('hand');
  if ((outer.kind === 'range' ? outer.of : onlyKid(outer)) !== inner) refuse('oneSide');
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
    if ((step.what === 'offset' ? arg.window : arg.text) === undefined) refuse('wouldChange');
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
  n: Exclude<StepNode, Selector>,
  places: readonly PromNode[],
  numbers: readonly string[],
): void {
  if (numbers.length > places.length) refuse('wouldChange');
  numbers.forEach((v, k) => {
    const old = places[k];
    if (old === undefined) return;
    if (!isWritten(old)) refuse('hand');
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
  const times = timesOf(arg.unit);
  if (!changeUnit(w, d, n, times) && times !== undefined)
    d.wrap(n, { before: '', after: ` * ${times}`, need: tightOf('*'), tight: tightOf('*') });
}

function setAggregate(w: Work, d: Draft, n: Aggregate, arg: FnArg): void {
  if (arg.numbers !== undefined || arg.text !== undefined) {
    const old = n.param ?? refuse('wouldChange');
    if (!isWritten(old) && old.kind !== 'number') refuse('hand');
    const isCounted = n.fn === 'count_values';
    if (isCounted !== (arg.text !== undefined)) refuse('wouldChange');
    if (isCounted && old.kind === 'number')
      d.own(n, old.from, old.to, quoteLike(old.text, arg.text ?? ''));
    else setNumbers(d, n, [old], arg.numbers ?? []);
  }
  if (arg.labels === undefined) return;
  const g = n.grouping;
  if (g !== null && w.hasVariable(g)) refuse('hand');
  const how = arg.how ?? g?.how ?? 'by';
  // A percentile needs it, so it stays, unseen; anywhere else it is a label like any other.
  const isNeeded = how === 'by' && underQuantile(w, n);
  const names = isNeeded ? ['le', ...arg.labels.filter((l) => l !== 'le')] : [...arg.labels];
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
  const places = n.args.filter(
    (a) => isNumber(a) && !(a.kind === 'number' && /^["'`]/.test(a.text)),
  );
  // `round(x)` has a place for one more.
  if (places.length === 0 && n.fn === 'round' && numbers.length === 1) {
    const to = n.args[0]?.outer.to ?? refuse('hand');
    d.own(n, to, to, `, ${checked(numbers[0] ?? '', NUMBER)}`);
  } else setNumbers(d, n, places, numbers);
}

function setSign(w: Work, d: Draft, n: Binary, arg: FnArg): void {
  if (arg.labels !== undefined) {
    setLent(w, d, n, arg.labels);
    return;
  }
  if (arg.numbers !== undefined) {
    const side = isNumber(n.right) ? n.right : isNumber(n.left) ? n.left : refuse('wouldChange');
    const [v = ''] = arg.numbers;
    // `-2 ^ x` is `-(2 ^ x)`.
    const isBare = side.outer.from === side.from && isWritten(side);
    if (n.fn === '^' && side === n.left && isBare && arg.numbers.length === 1 && v.startsWith('-'))
      d.own(n, side.from, side.to, `(${checked(v, NUMBER)})`);
    else setNumbers(d, n, [side], arg.numbers);
  }
  if (arg.bool === undefined || arg.bool === (n.bool !== null)) return;
  if (tightOf(n.fn) !== tightOf('>')) refuse('wouldChange');
  if (n.bool !== null) d.own(n, n.nameAt.to, n.bool.to, '');
  else d.own(n, n.nameAt.to, n.nameAt.to, ' bool');
}
