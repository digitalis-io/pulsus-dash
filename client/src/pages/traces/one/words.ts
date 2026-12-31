/** The findings of the worker, its sentence and its lanes in words (T23-045). */
import type { TraceAttribute } from '../../../api/traces';
import { count, inWords, to } from '../../../i18n/messages.tracesOne';
import type { LaneWords } from '../../../traces/draw/paint';
import { took } from '../../../traces/draw/took';
import {
  KIND,
  type Found,
  type Holder,
  type TraceColumns,
  type TraceFacts,
} from '../../../traces/read/protocol';

interface Trace {
  readonly cols: TraceColumns;
  readonly facts: TraceFacts;
}

/** An attribute as the page shows it: its own name, or what every step has. */
export function attributeWords(by: TraceAttribute): string {
  if (!('intrinsic' in by)) return by.key;
  const id = { name: 'split.stepName', kind: 'split.kind', status: 'split.status' } as const;
  return to(id[by.intrinsic]);
}

export function stepName({ cols }: Pick<Trace, 'cols'>, i: number): string {
  if (cols.madeUp && i === 0) return to('title.beginnings');
  return cols.names[cols.name[i] ?? 0] ?? '';
}

export function laneName({ cols, facts }: Trace, l: number): string {
  const lane = facts.lanes[l];
  if (lane === undefined) return '';
  if (lane.more > 0) return to('lane.more', { n: count(lane.more) });
  if (lane.value !== null) return lane.value;
  // The first step alone, which was made up: between the beginnings nothing was recorded.
  if (cols.madeUp && lane.steps === 1 && facts.laneOf[0] === l) return to('lane.nothing');
  return to('lane.without', { by: attributeWords(facts.by) });
}

export const laneOfStep = (t: Trace, i: number): string => laneName(t, t.facts.laneOf[i] ?? 0);

/** Under half of a thousandth of the whole it isn't worth a word. */
const NOTHING = 0.0005;

/** `note`: what changed in the lane of who held longest. */
export function laneWords(t: Trace, note: string): LaneWords[] {
  const { cols, facts } = t;
  const top = facts.sentence.t === 'held' ? facts.sentence.by.lane : -1;
  return facts.lanes.map((lane, l) => {
    const beyond = lane.beyond > 0 ? to('lane.beyond', { n: count(lane.beyond) }) : '';
    const name = laneName(t, l);
    if (facts.path === null) {
      const steps = to(lane.steps === 1 ? 'lane.unread.one' : 'lane.unread', {
        n: count(lane.steps),
      });
      return { name, held: steps, brief: count(lane.steps), note: beyond };
    }
    const held = lane.held < cols.length * NOTHING ? '' : took(lane.held);
    return {
      name,
      held: held === '' ? to('lane.nobody') : to('lane.held', { ns: held }),
      brief: held,
      note: l === top && note !== '' ? note : beyond,
    };
  });
}

/** How long the request took. */
export const wholeOf = ({ cols }: Pick<Trace, 'cols'>): number =>
  (cols.end[0] ?? 0) - (cols.start[0] ?? 0);

/** The second half of the sentence: a finding of the same lane. */
function alsoWords(t: Trace, f: Found): string {
  const one = f.t === 'errors' && f.n === 1 ? '.one' : '';
  switch (f.t) {
    case 'attempts':
      return f.alike && f.failed === f.n
        ? to('also.attempts', { n: inWords(f.n), each: took(f.ns / f.n) })
        : to('also.attempts.unlike', {
            n: inWords(f.n),
            failed: count(f.failed),
            ns: took(f.to - f.from),
          });
    case 'row':
      return to('also.row', { n: inWords(f.n) });
    case 'together':
      return to('also.together', { n: inWords(f.n), at: took(f.to) });
    case 'silent':
      return to('also.silent', { ns: took(f.ns) });
    case 'errors':
      if (f.stopped === null) return to(`also.errors.lost${one}`, { n: inWords(f.n) });
      if (f.stopped < 0) return to(`also.errors.caller${one}`, { n: inWords(f.n) });
      return to(`also.errors${one}`, { n: inWords(f.n), where: laneOfStep(t, f.stopped) });
  }
}

export interface Said {
  readonly text: string;
  /** The lane it is about, -1: none. */
  readonly lane: number;
}

export function sentenceWords(t: Trace): Said {
  const { cols, facts } = t;
  const { sentence } = facts;
  const all = took(wholeOf(t));
  const who = (h: Holder): string => laneName(t, h.lane);
  switch (sentence.t) {
    case 'cut':
      return { text: to('cut', { n: count(cols.total) }), lane: -1 };
    case 'nobody': {
      const [a, b, c] = sentence.first;
      const of = (h: Holder | undefined): string => (h === undefined ? '' : stepName(t, h.i));
      const ns = (h: Holder | undefined): string => (h === undefined ? '' : took(h.ns));
      const n = Math.min(3, sentence.first.length) as 0 | 1 | 2 | 3;
      const values = { a: of(a), x: ns(a), b: of(b), y: ns(b), c: of(c), z: ns(c), all };
      return { text: to(`nobody.${n}`, values), lane: -1 };
    }
    case 'held': {
      const { by, also } = sentence;
      const kind = cols.kind[0] === KIND.server ? 'held.request' : 'held.trace';
      const step = stepName(t, by.i);
      const same = who(by) === step ? '.same' : '';
      const first = to(`${kind}${same}`, { who: who(by), ns: took(by.ns), all, step });
      const more = also === null ? undefined : facts.findings[also];
      return { text: more === undefined ? first : `${first} ${alsoWords(t, more)}`, lane: by.lane };
    }
  }
}

export interface FindWords {
  readonly strong: string;
  readonly plain: string;
  readonly failed: boolean;
}

export function findWords(t: Trace, f: Found): FindWords {
  const step = stepName(t, f.i);
  const said = (strong: string, plain: string, failed = false): FindWords => ({
    strong,
    plain,
    failed,
  });
  switch (f.t) {
    case 'attempts':
      return said(
        to('find.attempts', { n: count(f.n) }),
        to('find.attempts.detail', { step, ns: took(f.to - f.from) }),
      );
    case 'row':
      return said(
        to('find.row', { n: count(f.n) }),
        to('find.row.detail', { step, ns: took(f.to - f.from) }),
      );
    case 'together':
      return said(
        to('find.together', { n: count(f.n) }),
        to('find.together.detail', { step, at: took(f.to) }),
      );
    case 'silent':
      return said(to('find.silent', { ns: took(f.ns) }), to('find.silent.detail', { step }));
    case 'errors':
      return said(
        to(f.n === 1 ? 'find.errors.one' : 'find.errors', {
          n: count(f.n),
          where: laneOfStep(t, f.i),
        }),
        f.stopped === null
          ? to('find.errors.lost')
          : f.stopped < 0
            ? to('find.errors.caller')
            : to('find.errors.stopped', { where: laneOfStep(t, f.stopped) }),
        true,
      );
  }
}
