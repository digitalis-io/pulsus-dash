/**
 * The inspect props of a chart or a log stream (T25-005, plan #192 §3): `onInspect` builds the
 * `InspectRequest` from the origin, the Context window at the moment of the gesture and the
 * target's selection; `onEmptyClick` clears the selection; `onSelect` writes a selection without
 * inspecting (a bar chart's brush, plan #173 Part 3b §3.1). All are absent without a host, and all
 * are stable while the origin's fields are, so memoised panels do not render again.
 */
import { useLayoutEffect, useMemo, useRef } from 'react';
import { selectionOf } from '../charts/inspectTarget';
import type { ChartFrameProps } from '../charts/ChartFrame';
import { useTimeContext } from '../state/useTimeContext';
import { useInspector } from './host';
import type { InspectOrigin, Selection, SelectionSource } from './types';

export interface ChartInspect extends Pick<ChartFrameProps, 'onInspect' | 'onEmptyClick'> {
  readonly onSelect?: (s: Selection | null, kind: SelectionSource['kind']) => void;
}

export function useChartInspect(
  o: Omit<InspectOrigin, 'window'>,
  /** Of a chart of several queries: the one that a series is of, or null for one that can't be inspected. */
  queryOf?: (key: string) => InspectOrigin['query'],
): ChartInspect {
  const api = useInspector();
  const { window: win } = useTimeContext();
  const latest = useRef({ o, win, queryOf });
  useLayoutEffect(() => {
    latest.current = { o, win, queryOf };
  });
  const panelId = o.panelId;
  return useMemo(() => {
    if (api === null) return {};
    return {
      onInspect: (target, source, returnFocus) => {
        const { o: all, win: w, queryOf: of } = latest.current;
        const selection = selectionOf(target);
        const [key] = selection.keys;
        const own = of === undefined || key === undefined ? all.query : of(key);
        if (own === null && all.query !== null) return;
        const origin = { ...all, query: own };
        // A state run names its query (T21 §5 `StateInspectorTarget`): the origin's.
        const q = origin.query;
        const filled =
          target.type === 'stateRun' && target.target.query === null && q !== null
            ? { ...target, target: { ...target.target, query: { lang: q.lang, expanded: q.text } } }
            : target;
        api.inspect({
          origin: { ...origin, window: { fromMs: w.fromMs, toMs: w.toMs } },
          target: filled,
          selection,
          source,
          returnFocus,
        });
      },
      onEmptyClick: () => {
        api.select(null, { kind: 'mark', panelId });
      },
      onSelect: (s, kind) => {
        api.select(s, { kind, panelId });
      },
    };
  }, [api, panelId]);
}
