/**
 * The note that time bars are merged (#849, T02 §4.4): how many steps each bar is the highest of, or
 * adds up. It stands outside the chart, in a panel's header or Explore's toolbar (`BarsNoteContext`), as over the
 * plot it would cover the newest bars; a chart without a host for it has it over its oldest. It is quiet text,
 * short where there is little room (`BarsNote.module.css`), the whole sentence its name and tooltip.
 */
import { createContext, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react';
import type { FrameSummary, VisSpec } from '../engine/api';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './BarsNote.module.css';

type Binned = FrameSummary['binned'];

/** What the chart says and the host shows: a store, so that a change renders the note alone. */
export interface BarsNoteStore {
  readonly get: () => Binned;
  readonly set: (b: Binned) => void;
  readonly subscribe: (cb: () => void) => () => void;
}

function store(): BarsNoteStore {
  let now: Binned;
  const all = new Set<() => void>();
  return {
    get: () => now,
    set: (b) => {
      if (b?.steps === now?.steps && b?.by === now?.by) return;
      now = b;
      for (const cb of all) cb();
    },
    subscribe: (cb) => {
      all.add(cb);
      return () => {
        all.delete(cb);
      };
    },
  };
}

export const BarsNoteContext = createContext<BarsNoteStore | null>(null);

/** A host's store, for `BarsNote` and, as the context, for the chart inside. */
export function useBarsNote(): BarsNoteStore {
  return useState(store)[0];
}

/** A new number of steps is said once it has stood this long: a zoom's frames each have another. */
const SETTLE_MS = 500;
/** While an answer is on its way: it mostly ends the merge. */
const FETCHING_MS = 3_000;

/** Reports the chart's merge to `to`: its first drawing's at once, later ones when they stay. */
export function useReportBars(
  to: BarsNoteStore,
  kind: VisSpec['kind'],
  summary: FrameSummary | null,
  fetching: boolean,
): void {
  const first = useRef(true);
  const bars = kind === 'bars';
  const drawn = summary?.kind === 'bars';
  const steps = summary?.binned?.steps ?? 1;
  const by = summary?.binned?.by ?? 'highest';
  useEffect(() => {
    if (!bars) {
      first.current = true;
      to.set(undefined);
      return;
    }
    if (!drawn) return;
    const say = (): void => {
      to.set(steps > 1 ? { steps, by } : undefined);
    };
    if (first.current) {
      first.current = false;
      say();
      return;
    }
    const id = window.setTimeout(say, fetching ? FETCHING_MS : SETTLE_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [to, bars, drawn, steps, by, fetching]);
  useEffect(
    () => () => {
      to.set(undefined);
    },
    [to],
  );
}

export function BarsNote({
  store: s,
  className,
  left,
}: {
  readonly store: BarsNoteStore;
  readonly className?: string | undefined;
  /** CSS px from the chart's left edge, over the plot. */
  readonly left?: number;
}): JSX.Element | null {
  const b = useSyncExternalStore(s.subscribe, s.get);
  if (b === undefined) return null;
  const text = t(`chart.binned.${b.by}`, { n: b.steps });
  return (
    <span
      role="note"
      aria-label={text}
      title={text}
      className={cx(styles['note'], className)}
      data-bars-note=""
      {...(left === undefined ? {} : { style: { left } })}
    >
      <span className={cx(styles['long'])}>{text}</span>
      <span className={cx(styles['short'])}>{t(`chart.binned.${b.by}.short`, { n: b.steps })}</span>
    </span>
  );
}
