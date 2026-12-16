/**
 * The shown list as a pipeline (T26-020; #288, #372, #373): the held rows, then Filter lines'
 * matches when it has text, then the context rows around them when Context is not None, then
 * dedupe's groups when it is not Off. With no stage active the unfiltered list
 * shows (`derived` false); otherwise the derived list shows `seq`. The hook also makes the polite
 * announcements once a stage's scan is done: the filter's count (T08-018) and dedupe's "120 rows
 * for 3,400 loaded lines" (T26-022).
 */
import { useEffect, useMemo } from 'react';
import { t } from '../i18n/t';
import { contextSequence, type ContextLines } from './context';
import { matchSequence, type DedupeMode, type ShownSequence } from './dedupe';
import type { DerivedState } from './derived';
import type { LogPager, LogPagerState } from './logPager';
import { useDedupe } from './useDedupe';
import { useLineFilter, type LineFilterView } from './useLineFilter';

const COUNT = new Intl.NumberFormat('en-GB');

export interface ShownList {
  /** Filter lines' scan; null without text or before its first slice. */
  readonly filter: LineFilterView | null;
  readonly filtering: boolean;
  /** A stage is active: the derived list shows. */
  readonly derived: boolean;
  /** The derived list's rows; null until every active stage has published its first slice. */
  readonly seq: ShownSequence | null;
  /** Changes whenever `seq`'s rows change. */
  readonly version: string;
  /** The stages for the derived list's notes. */
  readonly stages: Omit<DerivedState, 'capped'>;
}

export function useShownList(
  pager: LogPager,
  state: LogPagerState,
  filterText: string,
  dedupe: DedupeMode,
  context: ContextLines,
  announce: (text: string) => void,
): ShownList {
  const filtering = filterText !== '';
  const filter = useLineFilter(pager, state, filterText);
  // Context (T26-023): the hits with their held neighbours, rebuilt in one pass over the hits
  // whenever the filter publishes or the held range changes.
  const contextOn = filtering && context !== 0;
  const firstOrd = state.firstOrd;
  const endOrd = state.endOrd;
  const contextSeq = useMemo<ShownSequence | null>(
    () =>
      !filtering || context === 0 || filter === null
        ? null
        : contextSequence(
            filter.index.ords,
            filter.index.ords.length,
            { from: firstOrd, to: endOrd },
            context,
          ),
    [filtering, context, filter, firstOrd, endOrd],
  );
  const deduping = dedupe !== 'off';
  const groups = useDedupe(pager, state, dedupe, filtering, filter, contextSeq);
  const matches = filter?.index.ords.length ?? 0;
  const filterDone = filter?.index.complete ?? false;
  const held = filter?.held ?? 0;
  const dedupeDone = groups?.complete ?? false;
  const rows = groups?.seq.length ?? 0;
  const lines = rows + (groups?.hidden ?? 0);

  // The match count, politely, once the scan has reached every held line (T08-018).
  useEffect(() => {
    if (!filtering || !filterDone) return;
    announce(
      matches === 0
        ? t('logs.filter.announce.none')
        : t('logs.filter.announce', { n: COUNT.format(matches), total: COUNT.format(held) }),
    );
  }, [filtering, filterDone, matches, held, announce]);

  // Dedupe's rows for the lines it read, once every stage is done (T26-022).
  const complete = (!filtering || filterDone) && (!deduping || dedupeDone);
  useEffect(() => {
    if (!deduping || !complete || groups === null) return;
    announce(
      t(rows === 1 ? 'logs.dedupe.announce.one' : 'logs.dedupe.announce', {
        rows: COUNT.format(rows),
        total: COUNT.format(lines),
      }),
    );
  }, [deduping, complete, groups, rows, lines, announce]);

  const seq = useMemo<ShownSequence | null>(() => {
    if (deduping) return groups?.seq ?? null;
    if (contextOn) return contextSeq;
    if (filtering) return filter === null ? null : matchSequence(filter.index.ords, matches);
    return null;
  }, [deduping, groups, contextOn, contextSeq, filtering, filter, matches]);
  const version = `${String(filter?.version ?? -1)}.${String(groups?.version ?? -1)}.${String(
    contextOn ? context : 0,
  )}.${String(firstOrd)}.${String(endOrd)}`;
  const stages = useMemo(
    () => ({
      filter: filtering,
      context: contextOn,
      dedupe: deduping,
      complete,
      hidden: groups?.hidden ?? 0,
      matches,
      text: filterText,
    }),
    [filtering, contextOn, deduping, complete, groups, matches, filterText],
  );
  return { filter, filtering, derived: filtering || deduping, seq, version, stages };
}
