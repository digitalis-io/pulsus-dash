/**
 * The 3D toggle of a chart (#69 Part 1, plan §3.6; ADR-0044, T27-012, VIZ-031): a small pressed
 * button in the chart's corner. On the GPU engine it morphs the chart between 2D and 3D (`T` does
 * the same); on Canvas 2D it is disabled and says why ("3D needs the GPU engine").
 */
import { useId } from 'react';
import { SegmentedControl } from '../kit/SegmentedControl';
import type { View3dState } from '../engine/api';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './View3DButton.module.css';

export interface View3DButtonProps {
  readonly state: View3dState;
  readonly onToggle: () => void;
}

export function View3DButton({ state, onToggle }: View3DButtonProps) {
  const id = useId();
  const on = state.view === '3d';
  return (
    <>
      <button
        type="button"
        className={cx(styles['button'])}
        data-view3d-button=""
        aria-label={t('chart.view3d')}
        aria-pressed={on}
        disabled={!state.available}
        title={state.available ? t('chart.view3dKey') : t('chart.view3dUnavailable')}
        {...(state.available ? {} : { 'aria-describedby': id })}
        onClick={onToggle}
      >
        3D
      </button>
      {!state.available && (
        <span id={id} hidden>
          {t('chart.view3dUnavailable')}
        </span>
      )}
    </>
  );
}

export interface View3dLookProps {
  readonly look: 'waterfall' | 'perspective';
  readonly onChange: (s: 'waterfall' | 'perspective') => void;
}

/**
 * The 3D workspace's look (owner decision 2026-11-30; T27 §4.3): the oblique waterfall or the
 * perspective view on a level floor.
 */
export function View3dLook({ look, onChange }: View3dLookProps) {
  return (
    <div className={cx(styles['look'])} data-view3d-look={look}>
      <SegmentedControl
        label={t('chart.view3dLook')}
        options={[
          { id: 'waterfall', label: t('chart.view3dWaterfall') },
          { id: 'perspective', label: t('chart.view3dPerspective') },
        ]}
        value={look}
        onChange={onChange}
      />
    </div>
  );
}

export interface View3dLabelsProps {
  readonly labels: 'along' | 'facing';
  readonly onChange: (labels: 'along' | 'facing') => void;
}

/**
 * The 3D workspace's "Labels" option (owner decision 2026-11-30; T27 §4.3): the lane labels lie
 * along the lanes (the default) or face the viewer. A view preference only.
 */
export function View3dLabels({ labels, onChange }: View3dLabelsProps) {
  return (
    <div className={cx(styles['look'])} data-view3d-labels={labels}>
      <span className={cx(styles['caption'])} aria-hidden="true">
        {t('chart.view3dLabels')}
      </span>
      <SegmentedControl
        label={t('chart.view3dLabels')}
        options={[
          { id: 'along', label: t('chart.view3dLabelsAlong') },
          { id: 'facing', label: t('chart.view3dLabelsFacing') },
        ]}
        value={labels}
        onChange={onChange}
      />
    </div>
  );
}
