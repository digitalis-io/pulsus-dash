/**
 * The 3D workspace (owner decision 2026-11-30; T27 §4.3, ADR-0044): a line chart's 3D view opens
 * in a large modal that zooms from the panel (the kit `ModalDialog`, #282). Its chart is the
 * panel's own frame data drawn by a second frame, so opening it queries nothing; the chart morphs
 * 2D → 3D once drawn. Close (Esc or the button) reverses: 3D → 2D, then the modal shrinks back
 * into the panel. Reduced motion cuts both.
 */
import { useState, type ReactNode } from 'react';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { ModalDialog } from '../kit/Dialog';
import { View3dColour, View3dLabels, View3dLook } from '../panels/View3DButton';
import type { ColourSource } from '../engine/api';
import styles from './Chart3DWorkspace.module.css';

export interface Chart3DWorkspaceProps {
  readonly title: string;
  readonly isOpen: boolean;
  /** The panel's chart it zooms open from and back into. */
  readonly origin: () => Element | null;
  /** The chart is back in 2D after a close: the host closes the modal (it shrinks back). */
  readonly onBack: () => void;
  /**
   * The workspace's chart: `closing` once a close was asked (it morphs back to 2D, then calls
   * `onBack`); `look` the toggle's choice; `colour` the Colour control's (T30 §4.3).
   */
  readonly chart: (
    closing: boolean,
    look: 'waterfall' | 'perspective',
    labels: 'along' | 'facing',
    colour: ColourSource | null,
  ) => ReactNode;
  /** The look it opens in (the panel's last choice this session, else by its lane count). */
  readonly initialLook: 'waterfall' | 'perspective';
  /** The toggle chose a look (remembered for the panel). */
  readonly onLook: (look: 'waterfall' | 'perspective') => void;
  /** How the lane labels lie when it opens (the user's last choice this session). */
  readonly initialLabels: 'along' | 'facing';
  /** The "Labels" option chose (remembered for the session). */
  readonly onLabels: (labels: 'along' | 'facing') => void;
  /**
   * The colour source it opens in (T30 §4.3): the panel's resolved 3D source, or its last choice
   * this session; null: a chart without a colour source (no control).
   */
  readonly initialColour?: ColourSource | null;
  /** The Colour control chose a source (session view state, remembered for the panel). */
  readonly onColour?: (c: ColourSource) => void;
}

export function Chart3DWorkspace({
  title,
  isOpen,
  origin,
  onBack,
  chart,
  initialLook,
  onLook,
  initialLabels,
  onLabels,
  initialColour = null,
  onColour,
}: Chart3DWorkspaceProps) {
  const [closing, setClosing] = useState(false);
  const [look, setLook] = useState<'waterfall' | 'perspective'>(initialLook);
  const [labels, setLabels] = useState<'along' | 'facing'>(initialLabels);
  const [colour, setColour] = useState<ColourSource | null>(initialColour);
  // A new opening starts in 2D again (state adjusted while rendering, not in an effect).
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setClosing(false);
      setLook(initialLook);
      setLabels(initialLabels);
      setColour(initialColour);
    }
  }
  return (
    <ModalDialog
      title={title}
      tag={t('chart.view3dTag')}
      material="glass"
      isOpen={isOpen}
      size="wide"
      origin={origin}
      onCloseRequest={() => {
        // A close morphs the chart back to 2D first; `onBack` then closes the modal.
        setClosing(true);
        return false;
      }}
      onOpenChange={(o) => {
        if (!o) onBack();
      }}
    >
      <div className={cx(styles['body'])} data-workspace-3d="">
        {chart(closing, look, labels, colour)}
      </div>
      <div className={cx(styles['actions'])}>
        <View3dLabels
          labels={labels}
          onChange={(l) => {
            setLabels(l);
            onLabels(l);
          }}
        />
        <View3dLook
          look={look}
          onChange={(l) => {
            setLook(l);
            onLook(l);
          }}
        />
        {colour !== null && (
          <View3dColour
            colour={colour}
            onChange={(c) => {
              setColour(c);
              onColour?.(c);
            }}
          />
        )}
        <Button
          variant="primary"
          onPress={() => {
            setClosing(true);
          }}
        >
          {t('panel.close')}
        </Button>
      </div>
    </ModalDialog>
  );
}
