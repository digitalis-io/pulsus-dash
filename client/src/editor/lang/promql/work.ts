/** One press on a PromQL text while it is worked out: what it reads as now, what changed and what is to be said. */
import { Changes, type Splice } from '../change';
import type { Facts } from './facts';
import {
  isNumber,
  readProm,
  type Aggregate,
  type Binary,
  type NumberNode,
  type PromNode,
  type PromReading,
  type RangeFn,
  type Selector,
} from './read';
import { Draft, parentsOf, type AutoStep } from './rewrite';

export type FitReason =
  | 'needsCounter'
  | 'needsHistogram'
  | 'needsGauge'
  /** The rate of a counter is worked out before anything else. */
  | 'rateFirst'
  /** The query has several sides, or metrics: one must be chosen. */
  | 'oneSide'
  | 'noLabel'
  /** Both sides have the label, but no value of it in common. */
  | 'noCommonValue'
  | 'manyToMany'
  /** Some series would get several values of a label that is brought over. */
  | 'severalValues'
  /** Nothing would be left, or no line with the value that was chosen. */
  | 'wouldEmpty'
  | 'labelsUnknown'
  /** Only the lending side of a join has the label, and nobody knows yet whether it can be brought over. */
  | 'onlyLent'
  /** Both sides would be the same: what they compare would be gone. */
  | 'sameSides'
  /** The query is compared with an earlier time, which must go first. */
  | 'compared'
  /** The lines of the two sides wouldn't find each other any more. */
  | 'unpaired'
  | 'tooLong';

export type Refusal =
  /** The text doesn't parse. */
  | 'error'
  /** The query is so already. */
  | 'same'
  /** The piece is written by hand: change it in the text. */
  | 'hand'
  | 'noMetric'
  /** Nothing is written, since more than the one thing would change. */
  | 'wouldChange'
  | FitReason;

/** What the page says after a press, beside what the text shows. */
export type SaidKey =
  /** The filters on a label went. */
  | 'filterWent'
  /** Values asked for before gave way. */
  | 'valuesWent'
  /** A step went: `fn`. */
  | 'stepWent'
  /** `* 60` or `* 3600` went with the rate `fn`, whose unit it was. */
  | 'unitWent'
  /** A step was written that the chart didn't have before: `fn`. */
  | 'stepCame'
  /** `without (…)` became `by (…)`. */
  | 'withoutWent'
  /** The label went from several steps. */
  | 'groupsWent'
  /** Both sides are added up first. */
  | 'bothSides'
  /** `on (…)` or `ignoring (…)` went. */
  | 'wordsWent'
  /** Some values are only in `metric`, and their lines go. */
  | 'onlyIn'
  /** The value is written only on `metric`. */
  | 'valueOnlyIn'
  /** The lines of `metric` stay, since it hasn't the value. */
  | 'linesStay'
  /** `metric` is added up to one for all lines of the other side. */
  | 'oneForAll'
  /** `count` series have no partner in `metric`. */
  | 'leftOut'
  /** The label isn't compared between the two metrics. */
  | 'notCompared'
  /** The side of `metric` went. */
  | 'sideWent'
  /** The top is chosen anew at each moment. */
  | 'eachMoment';

export interface Said {
  readonly key: SaidKey;
  readonly label?: string;
  readonly metric?: string;
  readonly fn?: string;
  readonly count?: number;
}

export interface EditOptions {
  /** The steps set for the person, as the edit before answered them; none once somebody typed. */
  readonly auto?: readonly AutoStep[];
  /** `false`: the server doesn't draw a bare counter as its rate, so none is written. */
  readonly rate?: boolean;
}

export class Refused extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super(reason);
    this.reason = reason;
  }
}

export function refuse(reason: Refusal): never {
  throw new Refused(reason);
}

export const RATE_WINDOW = '$__rate_interval';
/** The functions of the `Counters` group, of which one stands at a time. */
export const COUNTER_FNS: ReadonlySet<string> = new Set(['rate', 'irate', 'increase', 'resets']);
/** Aggregations that pick series instead of putting them together. */
export const PICKS: ReadonlySet<string> = new Set(['topk', 'bottomk', 'limitk', 'limit_ratio']);

/** Functions of the samples themselves: never of a rate that was set for the person. */
export const OF_SAMPLES: ReadonlySet<string> = new Set([
  'changes',
  'count_over_time',
  'present_over_time',
  'absent_over_time',
]);
/** Calls that are about the series or their times: never of a rate that was set for the person. */
export const OF_SERIES: ReadonlySet<string> = new Set([
  'absent',
  'timestamp',
  'hour',
  'minute',
  'day_of_week',
  'day_of_month',
  'day_of_year',
  'days_in_month',
  'month',
  'year',
]);
/** Aggregations that count series, not their values. */
export const COUNTS: ReadonlySet<string> = new Set(['count', 'group']);

/**
 * Whether a selector is asked about itself: whether it is there, how often it changed, or how long ago its value is. No rate
 * belongs round it then.
 */
export function isAskedItself(w: Work, s: Selector): boolean {
  let p = w.parents.get(s);
  if (p?.kind === 'aggregate' && COUNTS.has(p.fn)) return true;
  if (p?.kind === 'range') return OF_SAMPLES.has(p.fn);
  for (; p !== undefined; p = w.parents.get(p)) {
    if (p.kind === 'call') return OF_SERIES.has(p.fn);
    if (p.kind === 'binary' && p.fn === '-' && p.left.kind === 'call' && p.left.fn === 'time')
      return true;
    if (p.kind !== 'aggregate' && (p.kind !== 'binary' || hasSides(p))) return false;
  }
  return false;
}

export class Work {
  readonly facts: Facts;
  readonly rate: boolean;
  readonly said: Said[] = [];
  reading: PromReading;
  auto: readonly AutoStep[];
  parents: ReadonlyMap<PromNode, PromNode> = new Map();
  readonly #changes: Changes;

  constructor(text: string, facts: Facts, options: EditOptions) {
    this.facts = facts;
    this.rate = options.rate ?? true;
    this.auto = options.auto ?? [];
    this.#changes = new Changes(text);
    this.reading = readProm(text);
    this.#read();
  }

  get text(): string {
    return this.reading.text;
  }

  get root(): PromNode {
    return this.reading.root ?? refuse('noMetric');
  }

  get selectors(): readonly Selector[] {
    return this.reading.selectors;
  }

  splices(): Splice[] {
    return this.#changes.result().splices;
  }

  #read(): void {
    this.parents = parentsOf(this.reading.root);
  }

  /** An empty text becomes `{}`, which has a place for everything. */
  begin(): void {
    if (this.reading.root !== null) return;
    const end = this.text.length;
    const comment = this.reading.comments.at(-1)?.to === end;
    this.#write(end, end, comment ? '\n{}' : '{}');
  }

  /** The whole query goes, but for comments beside it. */
  clear(): void {
    const { outer } = this.root;
    this.#write(outer.from, outer.to, '');
    this.auto = [];
  }

  #write(from: number, to: number, insert: string): void {
    this.#changes.apply([{ from, to, insert }]);
    this.reading = readProm(this.#changes.text);
    this.#read();
  }

  /** Makes a change and reads the text again. */
  change(make: (d: Draft) => void): void {
    const d = new Draft(this.reading, this.auto);
    make(d);
    if (d.isEmpty) return;
    const done = d.finish();
    this.#changes.apply(done.splices);
    this.auto = done.auto;
    this.reading = done.reading;
    this.#read();
  }

  say(key: SaidKey, more: Omit<Said, 'key'> = {}): void {
    const one: Said = { key, ...more };
    if (!this.said.some((s) => JSON.stringify(s) === JSON.stringify(one))) this.said.push(one);
  }

  autoOf(n: PromNode): AutoStep | undefined {
    if (n.kind !== 'range' && n.kind !== 'aggregate' && n.kind !== 'call') return undefined;
    return this.auto.find((a) => a.from === n.nameAt.from && a.fn === n.fn);
  }

  selector(at: number): Selector {
    return this.selectors[at] ?? refuse('noMetric');
  }

  hasVariable(s: { from: number; to: number }): boolean {
    return this.reading.variables.some((v) => v.from >= s.from && v.to <= s.to);
  }

  /** Whether the text is one bare metric, which the server draws as its rate. */
  isBare(n: PromNode): n is Selector & { readonly window: null } {
    return (
      n === this.reading.root &&
      n.kind === 'selector' &&
      n.outer.from === n.from &&
      n.window === null &&
      n.offset === null &&
      n.at === null
    );
  }
}

/** The one piece with labels among the values of a step; null when there are none or several. */
export function onlyKid(n: PromNode): PromNode | null {
  switch (n.kind) {
    case 'range':
    case 'aggregate':
      return n.of;
    case 'call': {
      const kids = n.args.filter((a) => !isNumber(a));
      return kids.length === 1 ? (kids[0] ?? null) : null;
    }
    case 'binary':
      return isNumber(n.left) ? n.right : isNumber(n.right) ? n.left : null;
    case 'hand':
      return n.why === 'minus' ? (n.inner[0] ?? null) : null;
    default:
      return null;
  }
}

/** The aggregation that puts series together for a piece, found through steps that keep labels. */
export function outerGroup(n: PromNode): Aggregate | null {
  if (n.kind === 'aggregate' && !PICKS.has(n.fn)) return n;
  const kid = isNumber(n) ? null : onlyKid(n);
  return kid === null ? null : outerGroup(kid);
}

/** Two sides, each with series. */
export type TwoSided = Binary & { readonly right: Exclude<PromNode, NumberNode> };
export type CounterStep = RangeFn & {
  readonly fn: 'rate' | 'irate' | 'increase' | 'resets';
};

/** Whether a piece has two sides, each with series. */
export const hasSides = (n: PromNode): n is TwoSided =>
  n.kind === 'binary' && !isNumber(n.left) && !isNumber(n.right);

export const isCounterFn = (n: PromNode | undefined): n is CounterStep =>
  n?.kind === 'range' && COUNTER_FNS.has(n.fn);
