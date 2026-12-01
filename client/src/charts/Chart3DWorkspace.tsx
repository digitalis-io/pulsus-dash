/**
 * The 3D workspace (owner decision 2026-11-30; T27 §4.3, ADR-0044): a line chart's 3D view opens
 * in a large modal that zooms from the panel (the kit `ModalDialog`, #282). Its chart is the
 * panel's own frame data drawn by a second frame, so opening it queries nothing; the chart morphs
 * 2D → 3D once drawn. Close (the button, Esc or the overlay; owner decision 2026-12-01) never
 * waits on the engine: the modal shrinks back into the panel at once (a CSS transform and opacity,
 * `motion.zoom-close`; a cut under reduced motion) while its chart stops drawing, and the chart's
 * frame is torn down in idle time once the modal is gone.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { askClose3d, noteClose3d } from './close3d';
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
  /** A close was asked: the host closes the modal at once (it shrinks back). */
  readonly onBack: () => void;
  /**
   * The workspace's chart: `closing` once a close was asked (it stops drawing at once); `look` the
   * toggle's choice; `colour` the Colour control's (T30 §4.3).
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
  const close = (reason: 'button' | 'dismiss'): void => {
    if (closing) return;
    askClose3d(reason);
    setClosing(true);
    onBack();
  };
  return (
    <ModalDialog
      title={title}
      tag={t('chart.view3dTag')}
      material="glass"
      isOpen={isOpen}
      size="wide"
      origin={origin}
      onCloseRequest={() => {
        // Esc or the overlay: the host closes the modal at once.
        close('dismiss');
        return false;
      }}
      onOpenChange={(o) => {
        if (!o) onBack();
      }}
    >
      <HiddenNote />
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
            close('button');
          }}
        >
          {t('panel.close')}
        </Button>
      </div>
    </ModalDialog>
  );
}

/** Notes the close's `hidden` step as the modal's content unmounts (`pulsus 3d: close hidden`). */
function HiddenNote() {
  useEffect(
    () => () => {
      noteClose3d('hidden');
    },
    [],
  );
  return null;
}
