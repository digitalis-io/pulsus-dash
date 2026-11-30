/**
 * The 3D toggle of a chart (#69 Part 1, plan §3.6; ADR-0044, T27-012, VIZ-031): a small pressed
 * button in the chart's corner. On the GPU engine it morphs the chart between 2D and 3D (`T` does
 * the same); on Canvas 2D it is disabled and says why ("3D needs the GPU engine").
 */
import type { ColourSource } from '../engine/api';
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

export interface View3dColourProps {
  readonly colour: ColourSource;
  readonly onChange: (c: ColourSource) => void;
}

/**
 * The 3D workspace's colour source (T30 §4.3, #485): Series (the look's own colouring), Value or
 * Thresholds, without Auto; session view state, never saved.
 */
export function View3dColour({ colour, onChange }: View3dColourProps) {
  return (
    <div className={cx(styles['look'])} data-view3d-colour={colour}>
      <SegmentedControl
        label={t('chart.view3dColour')}
        options={[
          { id: 'series', label: t('chart.view3dColourSeries') },
          { id: 'value', label: t('chart.view3dColourValue') },
          { id: 'thresholds', label: t('chart.view3dColourThresholds') },
        ]}
        value={colour}
        onChange={onChange}
      />
    </div>
  );
}
