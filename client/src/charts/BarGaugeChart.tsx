/**
 * A bar gauge in a measured cell (ADR-0047; T22-028 to T22-030, T22-023). Stub (tests first).
 */
import type { JSX } from 'react';
import type { PickEvent } from '../engine/api';
import type { BarContext } from '../vis/barAction';
import type { BargaugeModel } from '../vis/bargauge';
import type { FrameSize } from './ChartFrame';

export interface BarGaugeChartProps {
  readonly model: BargaugeModel;
  readonly title: string;
  readonly onNarrow: () => void;
  readonly sizeMemo?: { current: FrameSize | null };
  readonly onPick?: (e: PickEvent, returnFocus: HTMLElement | null) => void;
  /** For the tooltip's filter hint; absent: none. */
  readonly context?: Omit<BarContext, 'model'>;
  readonly table?: boolean;
  readonly onTable?: (on: boolean) => void;
  /** 20 px rows (the board's compact density). */
  readonly density?: 'comfortable' | 'compact';
}

export function BarGaugeChart(p: BarGaugeChartProps): JSX.Element {
  void p;
  return (
    <div data-bargauge-chart="">
      <div data-bargauge-cell="" />
    </div>
  );
}
