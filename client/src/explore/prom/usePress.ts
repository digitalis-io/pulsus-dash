/**
 * A press on a list is an edit of the text (T09-020): made at once when the lists have read what it needs, else as soon as
 * that is read. What it did beside, or why it can't be done, is said under the query.
 *
 * Presses that wait, and what was said of the last ones, are about one text of one scope: they are one `Line`. Whatever
 * else changes the text or the scope ends it whole, so nothing is ever written on another text, tenant or range.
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
import { filtersOf, groupsOf, reading } from './asked';
import { factsFor, type FactNeed } from './facts';
import { metricsOf, NO_METRICS, UNREAD_METRICS, type Metrics } from './metrics';
import { readNeeds, startMetrics, type PromScope } from './reads';

export interface PressNotice {
  readonly no: Refusal | null;
  readonly said: readonly Said[];
  /** The steps of Undo that take back what is said. */
  readonly steps: number;
}

export interface Press {
  /** All of the edits, or none. After those that wait. */
  readonly press: (edits: readonly PromEdit[]) => void;
  /** The steps of a text that were set for the person in this visit. */
  readonly autoOf: (text: string) => readonly AutoStep[];
  readonly notice: PressNotice | null;
  /** Ends the presses that wait, and takes away what was said; true when any waited. */
  readonly stop: () => boolean;
  /** Something is read for a press. */
  readonly waits: boolean;
}

type Edits = readonly PromEdit[];

/** Presses made one after the other, on the text that the one before left. */
interface Line {
  readonly waiting: Edits[];
  /** The text that the next one is made on. */
  on: string;
  no: Refusal | null;
  said: readonly Said[];
  steps: number;
}

const NO_AUTO: readonly AutoStep[] = Object.freeze([]);
/** One answer may lead to another question. */
const ROUNDS = 5;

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

/** The place where a press puts another metric and does nothing else; null for any other press. */
function metricPlace(edits: Edits | undefined): string | null {
  const [e] = edits ?? [];
  return edits?.length === 1 && e?.do === 'metric' ? String(e.at) : null;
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

export function usePress(scope: PromScope, query: TextQuery, rate: boolean): Press {
  const [autos] = useState(() => new Map<string, readonly AutoStep[]>());
  const [notice, setNotice] = useState<PressNotice | null>(null);
  const [waits, setWaits] = useState(false);
  const line = useRef<Line | null>(null);
  /** A press writes the text just now. */
  const isWriting = useRef(false);
  const latest = useRef({ scope, query, rate });
  useLayoutEffect(() => {
    latest.current = { scope, query, rate };
  });

  const stop = useCallback((): boolean => {
    const waited = line.current !== null;
    line.current = null;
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

  const work = useCallback(
    async (mine: Line): Promise<void> => {
      for (let edits = mine.waiting[0]; edits !== undefined; edits = mine.waiting[0]) {
        let asked = '';
        for (let round = 1; ; round++) {
          const { scope: about, query: q, rate: isRated } = latest.current;
          const r = reading(mine.on);
          const needs: FactNeed[] = [];
          const facts = factsFor(r, about.facts, metricsNow(about), needs);
          const done = editProm(mine.on, edits, facts, {
            auto: autos.get(mine.on) ?? [],
            // Another metric begins anew.
            rate: isRated || edits.some((e) => e.do === 'metric'),
          });
          // An answer that leaves the same open will leave it so again.
          const open = JSON.stringify(needs);
          if (needs.length > 0 && open !== asked && round < ROUNDS && matters(edits, r, needs)) {
            asked = open;
            setWaits(true);
            const read = await readNeeds(about, needs);
            if (line.current !== mine) return;
            if (read) continue;
          }
          mine.waiting.shift();
          if (done.ok) {
            const before = mine.on;
            const { splices, text } = done;
            remember(autos, text, done.auto);
            mine.on = text;
            isWriting.current = true;
            try {
              if (q.change(text, { before, splices, stretches: stretchesOf(splices) }))
                mine.steps++;
            } finally {
              isWriting.current = false;
            }
            mine.said = [...mine.said, ...done.said];
          } else if (done.reason === 'same' && mine.on !== q.now()) q.run(mine.on); // typed, and never run
          if (!done.ok) mine.no = done.reason;
          const { no, said, steps } = mine;
          setNotice(no === null && said.length === 0 ? null : { no, said, steps });
          break;
        }
      }
      line.current = null;
      setWaits(false);
    },
    [autos],
  );

  const press = useCallback(
    (edits: Edits) => {
      const old = line.current;
      const text = latest.current.query.draft.get();
      const place = metricPlace(edits);
      const isInstead = place !== null && metricPlace(old?.waiting.at(-1)) === place;
      if (old !== null && !(isInstead && old.waiting.length === 1)) {
        if (isInstead) old.waiting.pop();
        old.waiting.push(edits);
        return;
      }
      // Instead of the one that is being read about: that one has written nothing.
      const mine: Line = { on: text, no: null, said: [], steps: 0, ...old, waiting: [edits] };
      if (old === null) setNotice(null);
      line.current = mine;
      void work(mine);
    },
    [work],
  );
  const autoOf = useCallback((text: string) => autos.get(text) ?? NO_AUTO, [autos]);
  return useMemo(
    () => ({ press, autoOf, notice, stop, waits }),
    [press, autoOf, notice, stop, waits],
  );
}
