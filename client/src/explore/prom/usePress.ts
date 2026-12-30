/**
 * A press on a list is an edit of the text (T09-020): made at once when the lists have read what it needs, else as soon as
 * that is read. What it did beside, or why it can't be done, is said under the query.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  editProm,
  type AutoStep,
  type PromEdit,
  type Refusal,
  type Said,
} from '../../editor/lang/promql/edit';
import { readProm, type PromReading } from '../../editor/lang/promql/read';
import type { TextChange } from '../../editor/view';
import { remember } from '../query/remember';
import type { TextQuery } from '../query/useTextQuery';
import { filtersOf, groupsOf } from './asked';
import { factsFor, type FactNeed } from './facts';
import { metricsOf, NO_METRICS, type Metrics } from './metrics';
import { readNeeds, startMetrics, type PromScope } from './reads';

export interface PressNotice {
  readonly no: Refusal | null;
  readonly said: readonly Said[];
}

export interface Press {
  /** All of the edits, or none. */
  readonly press: (edits: readonly PromEdit[]) => void;
  /** The steps of a text that were set for the person in this visit. */
  readonly autoOf: (text: string) => readonly AutoStep[];
  readonly notice: PressNotice | null;
  readonly clear: () => void;
  /** Something is read for the press. */
  readonly waits: boolean;
}

const NO_AUTO: readonly AutoStep[] = Object.freeze([]);
/** One answer may lead to another question. */
const ROUNDS = 4;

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
function matters(edits: readonly PromEdit[], r: PromReading): boolean {
  if (edits.some((e) => e.do !== 'metric') || r.selectors.length > 1) return true;
  return filtersOf(r.selectors).size > 0 || groupsOf(r.root).length > 0;
}

const lists = new WeakMap<object, Metrics>();
/** The metrics as they have been read. */
export function metricsNow(scope: PromScope): Metrics {
  const start = scope.queryClient.getQueryData(startMetrics(scope).queryKey);
  if (start === undefined) return NO_METRICS;
  let m = lists.get(start);
  if (m === undefined) lists.set(start, (m = metricsOf(start.metrics)));
  return m;
}

export function usePress(scope: PromScope, query: TextQuery, rate: boolean): Press {
  const [autos] = useState(() => new Map<string, readonly AutoStep[]>());
  const [notice, setNotice] = useState<PressNotice | null>(null);
  const [waits, setWaits] = useState(false);
  const running = useRef<AbortController | null>(null);
  const { draft, now, change } = query;
  useEffect(
    () => () => {
      running.current?.abort();
    },
    [],
  );

  const press = useCallback(
    (edits: readonly PromEdit[]) => {
      running.current?.abort();
      const mine = new AbortController();
      running.current = mine;
      const go = async (): Promise<void> => {
        let asked = '';
        for (let round = 1; ; round++) {
          const before = draft.get();
          const r = readProm(before);
          const needs: FactNeed[] = [];
          const facts = factsFor(r, scope.facts, metricsNow(scope), needs);
          const done = editProm(before, edits, facts, {
            auto: autos.get(before) ?? [],
            // Another metric begins anew.
            rate: rate || edits.some((e) => e.do === 'metric'),
          });
          // An answer that leaves the same open will leave it so again.
          const open = JSON.stringify([before, needs]);
          if (needs.length > 0 && open !== asked && round < ROUNDS && matters(edits, r)) {
            asked = open;
            setWaits(true);
            const read = await readNeeds(scope, needs);
            if (mine.signal.aborted) return;
            setWaits(false);
            if (read || draft.get() !== before) continue;
          }
          if (!done.ok) {
            setNotice({ no: done.reason, said: [] });
            // It was typed and never run.
            if (done.reason === 'same' && before !== now()) query.run(before);
            return;
          }
          remember(autos, done.text, done.auto);
          const { splices, said } = done;
          change(done.text, { before, splices, stretches: stretchesOf(splices) });
          setNotice(said.length === 0 ? null : { no: null, said });
          return;
        }
      };
      setWaits(false);
      void go();
    },
    [scope, draft, now, change, query, autos, rate],
  );
  const autoOf = useCallback((text: string) => autos.get(text) ?? NO_AUTO, [autos]);
  const clear = useCallback(() => {
    setNotice(null);
  }, []);
  return useMemo(
    () => ({ press, autoOf, notice, clear, waits }),
    [press, autoOf, notice, clear, waits],
  );
}
