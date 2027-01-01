/** The findings of the worker, its sentence and its lanes in words (T23-045). */
import type { TraceAttribute } from '../../../api/traces';
import { count, inWords, to } from '../../../i18n/messages.tracesOne';
import { atWork } from '../../../traces/draw/find';
import type { LaneWords } from '../../../traces/draw/paint';
import { hueOf, type Scene } from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import {
  ANSWER,
  FLAG,
  KIND,
  WAIT_BIT,
  WAITED,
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

/** The steps of a lane as a part of a sentence: its name, or what they have in common. */
function laneSaid(t: Trace, l: number): string {
  const lane = t.facts.lanes[l];
  if (lane === undefined || lane.more > 0)
    return to('lane.others', { n: count(lane === undefined ? 0 : lane.more) });
  return lane.value === null
    ? to('lane.stepsWithout', { by: attributeWords(t.facts.by) })
    : lane.value;
}

const saidOfStep = (t: Trace, i: number): string => laneSaid(t, t.facts.laneOf[i] ?? 0);

/** The step that called the first one wasn't received, so this is a part of a trace. */
export const isPart = ({ cols }: Pick<Trace, 'cols'>): boolean =>
  !cols.madeUp && ((cols.flags[0] ?? 0) & (FLAG.orphan | FLAG.ring)) !== 0;

/** Whether the end of the first step is the answer to who called. */
export const isAnswer = ({ cols }: Pick<Trace, 'cols'>): boolean =>
  cols.kind[0] === KIND.server && !cols.madeUp && !isPart({ cols });

/** What the lanes say that held nothing: that nobody waited, only where that is known from the lane's own steps. */
function idleLanes({ cols, facts }: Trace): string[] {
  const { laneOf, lanes, waited } = facts;
  const [heard, doubt] = [new Uint8Array(lanes.length), new Uint8Array(lanes.length)];
  /** 1: going up through its lane one comes to a step that nobody waited for. */
  const unheard = new Uint8Array(cols.n);
  waited.forEach((w, i) => {
    if (cols.madeUp && i === 0) return;
    const l = laneOf[i] ?? 0;
    const p = cols.parent[i] ?? -1;
    if ((w & ANSWER) === WAITED.no || (p >= 0 && laneOf[p] === l && unheard[p] === 1))
      unheard[i] = 1;
    else heard[l] = 1;
    if ((w & WAIT_BIT.doubt) !== 0 && (w & WAIT_BIT.unheard) === 0) doubt[l] = 1;
  });
  return lanes.map((_, l) =>
    to(heard[l] !== 1 ? 'lane.nobody' : doubt[l] === 1 ? 'lane.unsure' : 'lane.nothingHeld'),
  );
}

/** What splits the trace, of a step; null where that is its name, which is said already. */
export const placeOfStep = (t: Trace, i: number): string | null =>
  isName(t.facts.by) ? null : laneName(t, t.facts.laneOf[i] ?? 0);

export const isName = (by: TraceAttribute): boolean => 'intrinsic' in by && by.intrinsic === 'name';

const KIND_SAYS = ['none', 'internal', 'server', 'client', 'producer', 'consumer'] as const;
/** The colours that are named; the rest is counted. */
const NAMED = 8;

export interface Legend {
  readonly title: string;
  readonly of: readonly { readonly hue: number; readonly name: string }[];
  readonly more: number;
}

/** What the colours of the rows say, the most frequent first; null: lanes, which have their names. */
export function legendOf(t: Trace): Legend | null {
  const { cols, facts } = t;
  const { rows } = facts;
  if (rows === null) return null;
  const all = new Map<number, { n: number; name: string }>();
  for (let i = cols.madeUp ? 1 : 0; i < cols.n; i++) {
    const hue = hueOf(facts, i);
    const was = all.get(hue);
    if (was !== undefined) {
      was.n++;
      // The last colour may be that of several names.
      if (rows.tells === 'name' && was.name !== '' && was.name !== stepName(t, i)) was.name = '';
      continue;
    }
    const name =
      rows.tells === 'split'
        ? laneName(t, hue)
        : rows.tells === 'name'
          ? stepName(t, i)
          : to(`colour.${KIND_SAYS[cols.kind[i] ?? 0] ?? 'none'}`);
    all.set(hue, { n: 1, name });
  }
  const title =
    rows.tells === 'split'
      ? to('colour.split', { by: attributeWords(facts.by) })
      : to(`colour.by.${rows.tells}`);
  const of = [...all].sort(([x, a], [y, b]) =>
    rows.tells === 'kind' ? b.n - a.n || x - y : x - y,
  );
  return {
    title,
    of: of
      .slice(0, NAMED)
      .map(([hue, { name }]) => ({ hue, name: name === '' ? to('colour.rest') : name })),
    more: Math.max(0, of.length - NAMED),
  };
}

/** Under half of a thousandth of the whole it isn't worth a word beside a name. */
const NOTHING = 0.0005;

/** `note`: what changed in the lane of who held longest. */
export function laneWords(t: Trace, note: string): LaneWords[] {
  const { cols, facts } = t;
  const top = facts.sentence.t === 'held' ? facts.sentence.by.lane : -1;
  const idle = idleLanes(t);
  return facts.lanes.map((lane, l) => {
    const beyond = lane.beyond > 0 ? to('lane.beyond', { n: count(lane.beyond) }) : '';
    const name = laneName(t, l);
    if (facts.path === null) {
      const steps = to(lane.steps === 1 ? 'lane.unread.one' : 'lane.unread', {
        n: count(lane.steps),
      });
      return { name, held: steps, brief: count(lane.steps), note: beyond };
    }
    return {
      name,
      held: lane.held > 0 ? to('lane.held', { ns: took(lane.held) }) : (idle[l] ?? ''),
      brief: lane.held < cols.length * NOTHING ? '' : took(lane.held),
      note: l === top && note !== '' ? note : beyond,
    };
  });
}

/** A step's own time, or that it isn't known. */
export const ownWords = (ns: number | undefined): string =>
  ns === undefined || Number.isNaN(ns) ? to('unknown') : took(ns);

/** How long the request took. */
export const wholeOf = ({ cols }: Pick<Trace, 'cols'>): number =>
  (cols.end[0] ?? 0) - (cols.start[0] ?? 0);

/** The second half of the sentence: a finding about the one who is named. */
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
    case 'errors': {
      const n = inWords(f.n);
      if (typeof f.stopped === 'string') return to(`also.errors.${f.stopped}${one}`, { n });
      return to(`also.errors${one}`, { n, where: saidOfStep(t, f.stopped.at) });
    }
  }
}

export interface Said {
  readonly text: string;
  /** The step it is about, -1: none. */
  readonly i: number;
}

export function sentenceWords(t: Trace): Said {
  const { cols, facts } = t;
  const { sentence } = facts;
  const all = took(wholeOf(t));
  // Of a lane without a name of its own the step says who it was.
  const who = (h: Holder): string => {
    const lane = facts.lanes[h.lane];
    const own = lane === undefined || lane.more > 0 ? null : lane.value;
    return own === null || own === '' ? stepName(t, h.i) : own;
  };
  switch (sentence.t) {
    case 'cut':
      return { text: to('cut', { n: count(cols.total) }), i: -1 };
    case 'nobody': {
      const [a, b, c] = sentence.first;
      const of = (h: Holder | undefined): string => (h === undefined ? '' : stepName(t, h.i));
      const ns = (h: Holder | undefined): string => (h === undefined ? '' : took(h.ns));
      const n = Math.min(3, sentence.first.length) as 0 | 1 | 2 | 3;
      const values = { a: of(a), x: ns(a), b: of(b), y: ns(b), c: of(c), z: ns(c), all };
      return { text: to(`nobody.${n}`, values), i: -1 };
    }
    case 'unsure': {
      const [ns, step] = [took(sentence.ns), sentence.i === null ? '' : stepName(t, sentence.i)];
      return {
        text: step === '' ? to('unsure.some', { ns, all }) : to('unsure', { ns, all, step }),
        i: -1,
      };
    }
    case 'held': {
      const { by, also } = sentence;
      const kind = isPart(t)
        ? 'held.part'
        : !cols.madeUp && cols.kind[0] === KIND.server
          ? 'held.request'
          : 'held.trace';
      const step = stepName(t, by.i);
      const same = who(by) === step ? '.same' : '';
      const first = to(`${kind}${same}`, { who: who(by), ns: took(by.ns), all, step });
      const more = also === null ? undefined : facts.findings[also];
      return { text: more === undefined ? first : `${first} ${alsoWords(t, more)}`, i: by.i };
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
          where: saidOfStep(t, f.i),
        }),
        typeof f.stopped !== 'string'
          ? to('find.errors.stopped', { where: saidOfStep(t, f.stopped.at) })
          : f.stopped === 'caller'
            ? to('find.errors.caller')
            : to(`find.errors.${f.stopped}${f.n === 1 ? '.one' : ''}`),
        true,
      );
  }
}

export interface WorkWords {
  /** Where the moment is after the first step; blank: not after it. */
  readonly before: string;
  /** How many steps are at work, or that none is. */
  readonly text: string;
  /** Those that are, by lane, the most first. */
  readonly lanes: readonly {
    readonly l: number;
    readonly name: string;
    readonly n: number;
    /** The place of their colour. */
    readonly hue: number;
  }[];
}

/** What is at work at a moment beside `held`, the one who holds; -1: nobody. */
export function workWords(scene: Scene, ns: number, held: number): WorkWords {
  const { cols, facts } = scene;
  const { n, lanes, first } = atWork(scene, ns, held);
  const holds = held > 0 || (held === 0 && !cols.madeUp);
  const after = !holds && ns > facts.answeredAt;
  // Of a trace that isn't here as a whole nothing is said of the rest.
  const steps = cols.n - (cols.madeUp ? 1 : 0);
  const some = cols.cut !== null || cols.total > steps ? '.shown' : '';
  return {
    before: after ? to(isAnswer(scene) ? 'moment.after' : 'moment.afterFirst') : '',
    text:
      n === 0
        ? to(`${holds ? 'moment.alone' : 'moment.nothing'}${some}`)
        : some !== ''
          ? to('moment.work.shown', { n: count(n) })
          : to(n === 1 ? 'moment.work.one' : 'moment.work', { n: count(n) }),
    lanes: [...lanes]
      .map((of, l) => ({
        l,
        name: laneName(scene, l),
        n: of,
        hue: hueOf(facts, first[l] ?? 0),
      }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n || a.l - b.l),
  };
}
