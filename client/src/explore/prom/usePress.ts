/**
 * A press on a list is an edit of the text (T09-020): made at once when the lists have read what it needs, else as soon as
 * that is read. What it did beside, or why it can't be done, is said under the query.
 *
 * Presses that wait, and what was said of the last ones, are about one text of one scope: they are one `Line`. Whatever
 * else changes the text or the scope ends it whole, so nothing is ever written on another text, tenant or range. A press is
 * about what was seen when it was made: when its turn comes, that is found again in the text by then (`carry.ts`).
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  editProm,
  type AutoStep,
  type PromEdit,
  type Refusal,
  type Said,
} from '../../editor/lang/promql/edit';
import type { PromReading } from '../../editor/lang/promql/read';
import type { TextChange } from '../../editor/view';
import { remember } from '../query/remember';
import type { TextQuery } from '../query/useTextQuery';
import { reportCaught } from '../../app/caughtErrors';
import { filtersOf, groupsOf, reading } from './asked';
import { carried, carryOf, type Change, type Make } from './carry';
import { factsFor, type FactNeed } from './facts';
import { metricsOf, NO_METRICS, UNREAD_METRICS, type Metrics } from './metrics';
import { readNeeds, startMetrics, type PromScope } from './reads';

/** `full`: there is no room for another query. `gone`: what was pressed isn't in the query any more. `broken`: an error that nobody expected. */
export type PressRefusal = Refusal | 'gone' | 'full' | 'broken';

export interface PressNotice {
  readonly no: PressRefusal | null;
  readonly said: readonly Said[];
  /** The steps of Undo that take back what is said. */
  readonly steps: number;
}

export interface Press {
  /** All of the edits, or none. After those that wait. `seen`: the text that they are about; the one now when absent. */
  readonly press: (edits: readonly PromEdit[] | Make, seen?: string) => void;
  /**
   * Another query beside those there are: the one in hand with this metric in place of its own, so with the filters, groups
   * and functions that it can have.
   */
  readonly add: (metric: string) => void;
  /** On or off, against what is seen or, when the same was pressed and waits, against that. */
  readonly toggle: (t: Toggle, seen: string) => void;
  /** The steps of a text that were set for the person in this visit. */
  readonly autoOf: (text: string) => readonly AutoStep[];
  readonly notice: PressNotice | null;
  /** Ends the presses that wait, and takes away what was said; true when any waited. */
  readonly stop: () => boolean;
  /** Something is read for a press. */
  readonly waits: boolean;
}

type Edits = readonly PromEdit[];

export interface Toggle {
  /** The same for each press on the same thing. */
  readonly key: string;
  /** As it is seen. */
  readonly isOn: boolean;
  readonly on: Make;
  readonly off: Make;
  /** Takes off what isn't there yet, only pressed. Absent: `off` does. */
  readonly offAgain?: Make;
  /** Of those with the same `of` one is on at a time: another one takes its place. */
  readonly instead?: { readonly of: string; readonly as: string };
  /** The row stood there from before, and nobody knows yet whether the metric has it. */
  readonly kept?: boolean;
}

/** A press that waits its turn. */
interface Job {
  readonly make: Make;
  readonly seen: string;
  /** What it puts on or off. */
  readonly toggle: (Pick<Toggle, 'key' | 'instead'> & { readonly on: boolean }) | null;
  /** Where it puts another metric, when it does nothing else. */
  readonly place: string | null;
  readonly kept: boolean;
  /** It makes a query of its own, with this metric. */
  readonly beside?: string;
}

/** Presses made one after the other, on the text that the one before left. */
interface Line {
  readonly waiting: Job[];
  /** The text that the next one is made on. */
  on: string;
  no: PressRefusal | null;
  said: readonly Said[];
  steps: number;
}

const NO_AUTO: readonly AutoStep[] = Object.freeze([]);
/** One answer may lead to another question. */
const ROUNDS = 5;
/** Changes kept to find things again. */
const MOST_CHANGES = 50;

/** Where the new pieces stand in the new text, to light them up. */
export function stretchesOf(splices: TextChange['splices']): TextChange['stretches'] {
  let shift = 0;
  return splices
    .toSorted((a, b) => a.from - b.from)
    .map((s) => {
      const from = s.from + shift;
      shift += s.insert.length - (s.to - s.from);
      return { from, to: from + s.insert.length };
    });
}

/** Whether an answer could change what is written: the first metric needs nothing of its labels. */
function matters(edits: Edits, r: PromReading, needs: readonly FactNeed[]): boolean {
  if (needs.some((n) => n.kind === 'start')) return true;
  if (edits.some((e) => e.do !== 'metric') || r.selectors.length > 1) return true;
  return filtersOf(r.selectors).size > 0 || groupsOf(r.root).length > 0;
}

/** The label or value was seen on other metrics than the query has now. */
function isOfOthers(edits: Edits, seen: string, now: PromReading): boolean {
  const metrics = (r: PromReading) => JSON.stringify(r.selectors.map((s) => s.metric));
  return (
    edits.some((e) => (e.do === 'value' || e.do === 'group') && e.on !== false) &&
    metrics(reading(seen)) !== metrics(now)
  );
}

/** The place where a press puts another metric and does nothing else; null for any other press. */
function metricPlace(edits: Edits): string | null {
  const [e] = edits;
  return edits.length === 1 && e?.do === 'metric' ? String(e.at) : null;
}

const lists = new WeakMap<object, Metrics>();
/** The metrics as they have been read. */
export function metricsNow(scope: PromScope): Metrics {
  const { queryKey } = startMetrics(scope);
  const start = scope.queryClient.getQueryData(queryKey);
  // Nobody waits for what couldn't be read.
  if (start === undefined)
    return scope.queryClient.getQueryState(queryKey)?.status === 'error'
      ? NO_METRICS
      : UNREAD_METRICS;
  let m = lists.get(start);
  if (m === undefined) lists.set(start, (m = metricsOf(start.metrics)));
  return m;
}

/** The same, renewed when they come; it asks for nothing itself. */
export function useMetricsNow(scope: PromScope): Metrics {
  const { data, isError } = useQuery({ ...startMetrics(scope), enabled: false });
  return useMemo(
    () => metricsNow(scope),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read anew when the answer is there
    [scope, data, isError],
  );
}

/** The page's query in hand, and how to put another one beside it. */
export interface PressedQuery extends TextQuery {
  readonly add: (text: string) => boolean;
}

/** What another query begins with: the one in hand when it is about a single metric, else nothing. */
function baseOf(text: string): string {
  const r = reading(text);
  const [only, second] = r.selectors;
  return r.error === null && only !== undefined && only.metric !== null && second === undefined
    ? text
    : '';
}

export function usePress(scope: PromScope, query: PressedQuery, rate: boolean): Press {
  const [autos] = useState(() => new Map<string, readonly AutoStep[]>());
  const [notice, setNotice] = useState<PressNotice | null>(null);
  const [waits, setWaits] = useState(false);
  const line = useRef<Line | null>(null);
  /** A press writes the text just now. */
  const isWriting = useRef(false);
  /** What presses have written on the text, one after the other. */
  const trail = useRef<readonly Change[]>([]);
  const latest = useRef({ scope, query, rate });
  useLayoutEffect(() => {
    latest.current = { scope, query, rate };
  });

  const stop = useCallback((): boolean => {
    const waited = line.current !== null;
    line.current = null;
    trail.current = [];
    setWaits(false);
    setNotice(null);
    return waited;
  }, []);
  const { draft } = query;
  useLayoutEffect(
    () =>
      draft.subscribe(() => {
        if (!isWriting.current) stop();
      }),
    [draft, stop],
  );
  useLayoutEffect(
    () => () => {
      stop();
    },
    [scope, stop],
  );

  /**
   * Puts `text` beside the queries, in hand; `changes`: how it came of the one before, or null when it didn't. False without
   * room for it: the one in hand stays what the next press is about.
   */
  const putBeside = useCallback(
    (mine: Line, q: PressedQuery, text: string, changes: readonly Change[] | null): boolean => {
      isWriting.current = true;
      try {
        if (!q.add(text)) {
          mine.no = 'full';
          return false;
        }
      } finally {
        isWriting.current = false;
      }
      mine.steps++;
      mine.on = text;
      trail.current = changes === null ? [] : [...trail.current, ...changes];
      return true;
    },
    [],
  );

  /**
   * Makes the press on the text as it is, or gives what must be read before. `asked`: what was read for it last; null: it is
   * made with what is known.
   */
  const make = useCallback(
    (mine: Line, job: Job, asked: string | null): readonly FactNeed[] | null => {
      const { scope: about, query: q, rate: isRated } = latest.current;
      const isBeside = job.beside !== undefined;
      let on = isBeside ? baseOf(mine.on) : mine.on;
      let r = reading(on);
      const edits = isBeside
        ? ([{ do: 'metric', name: job.beside }] as const)
        : job.make(r, carryOf(trail.current, job.seen, on));
      if (edits === null) {
        mine.no = 'gone';
        return null;
      }
      let needs: FactNeed[] = [];
      const edit = () =>
        editProm(on, edits, factsFor(r, about.facts, metricsNow(about), needs), {
          auto: autos.get(on) ?? [],
          // Another metric begins anew.
          rate: isRated || edits.some((e) => e.do === 'metric'),
        });
      let done = edit();
      if (isBeside && !done.ok && done.reason !== 'same' && needs.length === 0) {
        // What stands there can't be about that metric: it begins on its own.
        on = '';
        r = reading(on);
        needs = [];
        done = edit();
      }
      // An answer that leaves the same open will leave it so again.
      const isNew = asked !== null && JSON.stringify(needs) !== asked;
      if (needs.length > 0 && isNew && matters(edits, r, needs)) return needs;
      // What couldn't be read isn't guessed for a row that another metric left behind.
      if (needs.length > 0 && asked === null && (job.kept || isOfOthers(edits, job.seen, r))) {
        mine.no = 'labelsUnknown';
        return null;
      }
      if (!done.ok) {
        // The same once more, to be changed from there.
        if (isBeside && done.reason === 'same') putBeside(mine, q, on, []);
        else mine.no = done.reason;
        if (!isBeside && done.reason === 'same' && mine.on !== q.now()) q.run(mine.on); // typed, and never run
        return null;
      }
      const before = mine.on;
      const { splices, text } = done;
      remember(autos, text, done.auto);
      if (isBeside) {
        const isFrom = on === before;
        const changes = isFrom ? [{ before, after: text, splices }] : null;
        if (putBeside(mine, q, text, changes)) mine.said = [...mine.said, ...done.said];
        return null;
      }
      mine.on = text;
      mine.said = [...mine.said, ...done.said];
      trail.current = [...trail.current, { before, after: text, splices }].slice(-MOST_CHANGES);
      isWriting.current = true;
      try {
        if (q.change(text, { before, splices, stretches: stretchesOf(splices) })) mine.steps++;
      } finally {
        isWriting.current = false;
      }
      return null;
    },
    [autos, putBeside],
  );
  const work = useCallback(
    async (mine: Line): Promise<void> => {
      for (let job = mine.waiting[0]; job !== undefined; job = mine.waiting[0]) {
        try {
          let asked: string | null = '';
          for (let round = 1; ; round++) {
            const needs = make(mine, job, asked);
            // What needs nothing is made at once, in the event of the press.
            if (needs === null) break;
            setWaits(true);
            const read = await readNeeds(latest.current.scope, needs);
            if (line.current !== mine) return;
            asked = read && round < ROUNDS ? JSON.stringify(needs) : null;
          }
        } catch (e) {
          // Those that wait have nothing to do with it.
          reportCaught(e, {});
          if (line.current !== mine) return;
          mine.no = 'broken';
        }
        mine.waiting.shift();
        const { no, said, steps } = mine;
        setNotice(no === null && said.length === 0 ? null : { no, said, steps });
      }
      line.current = null;
      setWaits(false);
    },
    [make],
  );

  const add = useCallback(
    (job: Job) => {
      const old = line.current;
      const isInstead = job.place !== null && old?.waiting.at(-1)?.place === job.place;
      if (old !== null && !(isInstead && old.waiting.length === 1)) {
        if (isInstead) old.waiting.pop();
        old.waiting.push(job);
        return;
      }
      // Instead of the one that is being read about: that one has written nothing.
      const on = latest.current.query.draft.get();
      const mine: Line = { on, no: null, said: [], steps: 0, ...old, waiting: [job] };
      if (old === null) setNotice(null);
      line.current = mine;
      void work(mine);
    },
    [work],
  );
  const press = useCallback<Press['press']>(
    (edits, seen = latest.current.query.draft.get()) => {
      add(
        typeof edits === 'function'
          ? { make: edits, seen, toggle: null, place: null, kept: false }
          : { make: carried(edits), seen, toggle: null, place: metricPlace(edits), kept: false },
      );
    },
    [add],
  );
  const beside = useCallback<Press['add']>(
    (metric) => {
      add({
        make: () => null,
        beside: metric,
        seen: latest.current.query.draft.get(),
        toggle: null,
        place: null,
        kept: false,
      });
    },
    [add],
  );
  const toggle = useCallback<Press['toggle']>(
    (t, seen) => {
      const waiting = (line.current?.waiting ?? []).flatMap((j) => j.toggle ?? []);
      let isOn = t.isOn;
      for (const j of waiting) {
        if (j.key === t.key) isOn = j.on;
        // Another one has taken its place since.
        else if (j.on && t.instead?.of === j.instead?.of && t.instead?.as !== j.instead?.as)
          isOn = false;
      }
      const on = !isOn;
      const isAgain = waiting.some((j) => j.key === t.key);
      const make = on ? t.on : isAgain ? (t.offAgain ?? t.off) : t.off;
      const { key, instead } = t;
      const put = { key, on, ...(instead && { instead }) };
      add({ make, seen, toggle: put, place: null, kept: t.kept === true });
    },
    [add],
  );
  const autoOf = useCallback((text: string) => autos.get(text) ?? NO_AUTO, [autos]);
  return useMemo(
    () => ({ press, add: beside, toggle, autoOf, notice, stop, waits }),
    [press, beside, toggle, autoOf, notice, stop, waits],
  );
}
