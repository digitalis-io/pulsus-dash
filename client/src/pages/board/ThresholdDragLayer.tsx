/**
 * Drag-to-create on a board panel (#673 §4.5; VIZ-059, T27-013 (d)): over a line or bars panel
 * with display thresholds, with alerting on and the board not in Edit mode, a display handle per
 * threshold step (`ValueHandle kind="display"`, its notch hollow), in the tab order after the
 * chart's crosshair target and shown on hover and focus. Keys or a drag move a dashed ghost and
 * its chip; the release or Enter asks, in a popover, to create an alert at that value; Create
 * opens the alert window seeded with it and the thresholds' direction; Esc drops the ghost. The
 * board spec never changes. Where Add alert is refused (`addAlertBlock`), Create is disabled with
 * the reason.
 */
import { useContext, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { useCan } from '../../app/can';
import { Dialog } from 'react-aria-components';
import type { DataPanelSpec } from '../../api/types';
import { useAlertAuthoring } from '../../alerts/authoring';
import { addAlertBlock } from '../../alerts/fromPanel';
import { ta } from '../../alerts/t';
import { CAPABILITIES } from '../../app/capabilities';
import { BoardRunContext } from '../../boards/boardRunContext';
import { ValueHandle } from '../../charts/ValueHandle';
import { px } from '../../charts/valueY';
import type { AxisScale, FrameSummary } from '../../engine/api';
import { formatValue } from '../../i18n/format';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Popover } from '../../kit/Popover';
import { stepsInForce } from '../../vis/thresholds';
import { unitOf } from '../../vis/units';
import styles from './ThresholdDragLayer.module.css';

export interface ThresholdDragLayerProps {
  readonly panel: DataPanelSpec;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  /** The board is in Edit mode: no handles. */
  readonly editing: boolean;
}

export function ThresholdDragLayer(p: ThresholdDragLayerProps): JSX.Element | null {
  const { panel, summary } = p;
  const authoring = useAlertAuthoring();
  const mayWrite = useCan('alert.rule.write');
  const { vars, states } = useContext(BoardRunContext);
  const box = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const [ask, setAsk] = useState<{ readonly step: number; readonly value: number } | null>(null);
  const [reset, setReset] = useState(0);
  const t = stepsInForce(panel.vis);
  const unit = panel.vis.unit;
  const fmt = (v: number): string =>
    formatValue(v, unit === undefined ? { kind: 'none' } : unitOf(unit));
  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return;
    el.style.left = px(summary.plot.x);
    el.style.top = px(summary.plot.y);
    el.style.width = px(summary.plot.width);
    el.style.height = px(summary.plot.height);
  });
  if (
    authoring === null ||
    !mayWrite ||
    !CAPABILITIES.alerting ||
    p.editing ||
    t === null ||
    t.steps.length === 0 ||
    summary.valueAxis === null
  ) {
    return null;
  }
  const block = addAlertBlock(panel, authoring.savedPanel(panel.id), vars, states);
  const drop = (): void => {
    setAsk(null);
    setReset((n) => n + 1);
  };
  return (
    <div className={cx(styles['layer'], ask !== null && styles['asking'])}>
      <div ref={box} className={cx(styles['plotBox'])} data-threshold-layer="" aria-hidden="true">
        <div ref={anchor} className={cx(styles['anchor'])} />
      </div>
      {t.steps.map((s, i) => (
        <ValueHandle
          key={`${String(i)}:${String(s.value)}`}
          kind="display"
          health={s.state}
          value={s.value}
          summary={summary}
          scale={p.scale}
          label={ta('alerts.handle.display', { value: fmt(s.value) })}
          text={fmt}
          commitOnKey={false}
          reset={reset}
          onLive={() => undefined}
          onCommit={(value) => {
            setAsk({ step: i, value });
          }}
          onCancel={drop}
        />
      ))}
      <Popover
        placement="top end"
        isOpen={ask !== null}
        onOpenChange={(open) => {
          if (!open) drop();
        }}
        triggerRef={anchor}
      >
        <Dialog
          aria-label={ta('alerts.drag.create', { value: fmt(ask?.value ?? 0) })}
          className={cx(styles['ask'])}
        >
          <Button
            variant="primary"
            isDisabled={block !== null}
            onPress={() => {
              if (ask === null) return;
              authoring.open({
                kind: 'create',
                panelId: panel.id,
                threshold: { value: ask.value, op: t.direction },
              });
              setAsk(null);
            }}
          >
            {ta('alerts.drag.create', { value: fmt(ask?.value ?? 0) })}
          </Button>
          <Button variant="ghost" onPress={drop}>
            {ta('alerts.drag.cancel')}
          </Button>
          {block !== null && (
            <p className={cx(styles['reason'])}>{ta(`alerts.panel.block.${block}`)}</p>
          )}
        </Dialog>
      </Popover>
    </div>
  );
}
