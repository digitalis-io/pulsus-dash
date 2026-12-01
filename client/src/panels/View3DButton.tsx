/**
 * The 3D toggle of a chart (#69 Part 1, plan §3.6; ADR-0044, T27-012, VIZ-031). A board panel's
 * header and Explore's toolbar show `View3dTool`, an icon button among their actions (owner
 * request 2026-11-30) that opens the 3D workspace; a chart without such a host (the dev gallery's
 * in-place morph, full screen) keeps `View3DButton`, a small pressed key in its corner that
 * morphs or opens. On Canvas 2D both are disabled and say why ("3D needs the GPU engine").
 */
import type { ColourSource } from '../engine/api';
import { useId } from 'react';
import type { View3dEntry } from '../charts/view3dSlot';
import { IconButton } from '../kit/IconButton';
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

export interface View3dToolProps {
  /** The chart's entry; null hides the tool (no chart with a 3D form). */
  readonly entry: View3dEntry | null;
  readonly 'aria-label': string;
  /** The element the workspace zooms from (the panel); null: the chart's host. */
  readonly origin?: () => Element | null;
  readonly className?: string;
}

/**
 * The 3D button among a host's actions: a kit icon button with a cube, "View in 3D (T)" on hover.
 * Hidden for kinds without a 3D form; disabled with the reason where the engine has no 3D.
 */
export function View3dTool({ entry, origin, className, ...props }: View3dToolProps) {
  const id = useId();
  if (entry === null) return null;
  const { available } = entry.state;
  return (
    <span
      className={cx(styles['tool'])}
      title={available ? t('chart.view3dOpenKey') : t('chart.view3dUnavailable')}
    >
      <IconButton
        icon="cuboid"
        aria-label={props['aria-label']}
        data-view3d-button=""
        isDisabled={!available}
        {...(className === undefined ? {} : { className })}
        {...(available ? {} : { 'aria-describedby': id })}
        onPress={() => {
          entry.open(origin?.() ?? null);
        }}
      />
      {!available && (
        <span id={id} hidden>
          {t('chart.view3dUnavailable')}
        </span>
      )}
    </span>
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

export interface View3dColourProps {
  readonly colour: ColourSource;
  readonly onChange: (c: ColourSource) => void;
  /** The chart has a threshold step: "Series + thresholds" is offered (and its default). */
  readonly thresholds?: boolean;
}

/**
 * The 3D workspace's colour source (T30 §4.3, #485): Series + thresholds (with a threshold step;
 * owner decision 2026-12-01), Series (the legend's colours), Value or Thresholds, without Auto;
 * session view state, never saved.
 */
export function View3dColour({ colour, onChange, thresholds = false }: View3dColourProps) {
  return (
    <div className={cx(styles['look'])} data-view3d-colour={colour}>
      <SegmentedControl
        label={t('chart.view3dColour')}
        options={[
          ...(thresholds || colour === 'seriesThresholds'
            ? [{ id: 'seriesThresholds' as const, label: t('chart.view3dColourSeriesThresholds') }]
            : []),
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
