/**
 * A saved bar gauge's body (#415, ADR-0047): `BarGaugeChart` with the bar chart's pick context
 * (the board's filters, the origin and the Context window) and the pick decided by `barAction`
 * (select, inspect, filter), and the panel's table toggle. Memoised on stable props.
 */
import { memo, useContext, useMemo } from 'react';
import { BarGaugeChart } from '../../charts/BarGaugeChart';
import type { FrameSize } from '../../charts/ChartFrame';
import type { PanelView } from '../../boards/panelRun';
import type { PickEvent } from '../../engine/api';
import type { BoardFilter } from '../../state/boardParams';
import { useTimeContext } from '../../state/useTimeContext';
import { barAction, type BarContext } from '../../vis/barAction';
import { BoardFiltersContext } from '../../boards/boardFilters';
import type { PanelCategory } from './PanelFrame';

type GaugeView = Extract<PanelView, { kind: 'bargauge' }>;

const NO_FILTERS: readonly BoardFilter[] = Object.freeze([]);

export const GaugePanel = memo(function GaugePanel({
  title,
  view,
  sizeMemo,
  onNarrow,
  category,
}: {
  title: string;
  view: GaugeView;
  sizeMemo: { current: FrameSize | null } | undefined;
  onNarrow: () => void;
  category: PanelCategory | undefined;
}) {
  const board = useContext(BoardFiltersContext);
  const filters = board?.filters ?? NO_FILTERS;
  const { window: win } = useTimeContext();
  const { fromMs, toMs } = win;
  const origin = category?.origin;
  const context = useMemo<Omit<BarContext, 'model'> | undefined>(
    () =>
      origin === undefined
        ? undefined
        : { surface: 'board', filters, origin, window: { fromMs, toMs } },
    [origin, filters, fromMs, toMs],
  );
  const decide = category?.onPick;
  const model = view.model;
  const onPick = useMemo(
    () =>
      decide === undefined || context === undefined
        ? undefined
        : (e: PickEvent, returnFocus: HTMLElement | null): void => {
            decide(barAction(e, { ...context, model }), e, returnFocus);
          },
    [decide, context, model],
  );
  return (
    <BarGaugeChart
      model={model}
      title={title}
      onNarrow={onNarrow}
      {...(sizeMemo === undefined ? {} : { sizeMemo })}
      {...(onPick === undefined ? {} : { onPick })}
      {...(context === undefined ? {} : { context })}
      table={category?.table ?? false}
      {...(category?.onTable === undefined ? {} : { onTable: category.onTable })}
    />
  );
});
