/**
 * What brings a panel back that threw while it was drawn (#888), with nobody there to press Try again: a new answer
 * to its queries, or, for one without any, a refresh, another time or another pick of a variable.
 *
 * In place of the panel it asks the panel's queries itself, under the same keys. So a try starts only when the
 * answer is in, and draws in that same render: while it fails again the panel's place doesn't change, and it is
 * tried once per answer. It draws nothing.
 */
import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { DataPanelSpec, PanelSpec } from '../../api/types';
import { BoardRunContext } from '../../boards/boardRunContext';
import { logPanelPath } from '../../boards/logPanel';
import { isNewerPanel } from '../../boards/newer';
import { primaryQuery } from '../../boards/panelQueries';
import { usePanelRuns } from '../../boards/usePanelRuns';
import { useTimeContext } from '../../state/useTimeContext';
import { isDataPanel } from '../../widgets/kinds';
import { PanelBoundary } from './PanelBoundary';

interface Retry {
  readonly again: () => void;
}

/** Calls `again` when `now` changes; the first one is what the panel failed on. */
function useOnNew(now: unknown, again: () => void): void {
  const failedOn = useRef<{ readonly now: unknown } | null>(null);
  const retry = useEffectEvent(again);
  useEffect(() => {
    if (failedOn.current === null) {
      failedOn.current = { now };
      return;
    }
    if (Object.is(failedOn.current.now, now)) return;
    failedOn.current = { now };
    retry();
  }, [now]);
}

/** A new time, a refresh or another pick. */
function OnRefresh({ again }: Retry) {
  const { window: w, refreshEpoch } = useTimeContext();
  const { states } = useContext(BoardRunContext);
  const [at, setAt] = useState({ states, n: 0 });
  if (at.states !== states) setAt({ states, n: at.n + 1 });
  useOnNew(`${String(w.fromMs)}:${String(w.toMs)}:${String(refreshEpoch)}:${String(at.n)}`, again);
  return null;
}

/** A new answer to the panel's queries, while it is in view. */
function OnAnswer({ panel, tenant, again }: Retry & { panel: DataPanelSpec; tenant: string }) {
  const { widths, visibility } = useContext(BoardRunContext);
  const mark = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const frame = mark.current?.closest('[data-panel]');
    return frame == null ? undefined : visibility.observe(frame, setVisible);
  }, [visibility]);
  const { run } = usePanelRuns({ tenant, panel, enabled: visible, widthPx: widths.get(panel.id) });
  const { outcome } = run;
  return (
    <span ref={mark} hidden>
      {outcome !== null && <Answered outcome={outcome} again={again} />}
    </span>
  );
}

/** Mounted with the first answer, which is the one that the panel failed on. */
function Answered({ outcome, again }: Retry & { outcome: unknown }) {
  useOnNew(outcome, again);
  return null;
}

export function PanelRetry({
  panel,
  tenant,
  again,
}: Retry & { readonly panel: PanelSpec; readonly tenant: string }) {
  const asks =
    isDataPanel(panel) &&
    !isNewerPanel(panel) &&
    // Log lines are read page by page, by the panel itself.
    !(primaryQuery(panel).lang === 'logql' && logPanelPath(panel.vis.kind) === 'stream');
  const onRefresh = <OnRefresh again={again} />;
  // What threw may be what asks: then a refresh alone tries again.
  return asks ? (
    <PanelBoundary of={panel} fallback={() => onRefresh}>
      <OnAnswer panel={panel} tenant={tenant} again={again} />
    </PanelBoundary>
  ) : (
    onRefresh
  );
}
