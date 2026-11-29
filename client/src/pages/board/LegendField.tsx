/**
 * The panel editor's Legend (plan #64 Part B §3.10; the list by #295): Table, List or Hidden; a
 * List also has its placement (Bottom or Right) and Last value. The stored legend keeps only what
 * differs from the defaults: no legend for Table, `{ mode: 'list' }` for a list at the bottom with
 * the last value.
 */
import type { JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import { panelLegend, type LegendPlacement } from '../../boards/legend';
import { t, type MessageId } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import styles from './Board.module.css';

type Vis = DataPanelSpec['vis'];
type Mode = 'table' | 'list' | 'hidden';
type Legend = NonNullable<Vis['legend']>;

const MODES: readonly { id: Mode; label: MessageId }[] = [
  { id: 'table', label: 'editor.legend.table' },
  { id: 'list', label: 'editor.legend.list' },
  { id: 'hidden', label: 'editor.legend.hidden' },
];

const PLACEMENTS: readonly { id: LegendPlacement; label: MessageId }[] = [
  { id: 'bottom', label: 'editor.legend.placement.bottom' },
  { id: 'right', label: 'editor.legend.placement.right' },
];

/** `vis` with `legend`, or without the member when it is null (the table). */
function withLegend(vis: Vis, legend: Legend | null): Vis {
  if (legend !== null) return { ...vis, legend };
  return Object.fromEntries(Object.entries(vis).filter(([k]) => k !== 'legend')) as Vis;
}

/** A list legend with only its non-default members. */
function list(placement: LegendPlacement, last: boolean): Legend {
  return {
    mode: 'list',
    ...(placement === 'bottom' ? {} : { placement }),
    ...(last ? {} : { value: 'none' as const }),
  };
}

export function LegendField({
  vis,
  errorAt,
  readOnly,
  onVis,
}: {
  readonly vis: Vis;
  /** The error under `…/vis/legend<suffix>`, or null. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: Vis) => void;
}): JSX.Element {
  const l = panelLegend(vis);
  const extra = errorAt('/placement') ?? errorAt('/value');
  return (
    <div className={cx(styles['legendField'])}>
      <Select
        label={t('editor.legend')}
        value={l.mode}
        options={MODES.map((m) => ({ id: m.id, label: t(m.label) }))}
        onChange={(mode) => {
          onVis(
            withLegend(
              vis,
              mode === 'table' ? null : mode === 'hidden' ? { mode } : list('bottom', true),
            ),
          );
        }}
        error={errorAt('/mode')}
        isDisabled={readOnly}
      />
      {l.mode === 'list' && (
        <div className={cx(styles['legendListOptions'])}>
          <SegmentedControl
            label={t('editor.legend.placement')}
            options={PLACEMENTS.map((p) => ({ id: p.id, label: t(p.label) }))}
            value={l.placement}
            onChange={(placement) => {
              onVis(withLegend(vis, list(placement, l.value === 'last')));
            }}
            isDisabled={readOnly}
          />
          <Checkbox
            isSelected={l.value === 'last'}
            isDisabled={readOnly}
            onChange={(on) => {
              onVis(withLegend(vis, list(l.placement, on)));
            }}
          >
            {t('editor.legend.value')}
          </Checkbox>
        </div>
      )}
      {extra !== null && <p className={cx(styles['optionsError'])}>{extra}</p>}
    </div>
  );
}
