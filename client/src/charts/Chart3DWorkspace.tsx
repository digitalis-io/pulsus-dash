/**
 * The 3D workspace (owner decision 2026-11-30; T27 §4.3, ADR-0044): a line chart's 3D view opens
 * in a large modal that zooms from the panel (the kit `ModalDialog`, #282). Its chart is the
 * panel's own frame data drawn by a second frame, so opening it queries nothing; the chart morphs
 * 2D → 3D once drawn. Close (the button, Esc or the overlay; owner decision 2026-12-01) never
 * waits on the engine: the modal shrinks back into the panel at once (a CSS transform and opacity,
 * `motion.zoom-close`; a cut under reduced motion) while its chart stops drawing, and the chart's
 * frame is torn down in idle time once the modal is gone.
 *
 * The motion has the graphics card to itself: the 3D scene's first frames cost more than a zoom
 * lasts, and starve it to a jump. So the modal zooms open on a still of the panel's chart, the
 * second frame starts once it has landed (`whenLanded`), and it closes on a still of the scene.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { askClose3d } from './close3d';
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
  /** The chart has a threshold step: the Colour control offers "Series + thresholds". */
  readonly thresholds?: boolean;
}

/** Longer than any zoom: the chart starts by then even if the animation's end never arrives. */
const LANDED_MS = 1_000;

/**
 * Runs `fn` once the zoom of `el`'s modal is over: at once without motion, else when the animations
 * that run by the second frame have finished (they start only after the modal is mounted).
 */
export function whenLanded(el: HTMLElement, fn: () => void): () => void {
  if (document.documentElement.dataset['motion'] !== 'full' || !('getAnimations' in el)) {
    fn();
    return () => undefined;
  }
  let done = false;
  const once = (): void => {
    if (done) return;
    done = true;
    fn();
  };
  const id = window.setTimeout(once, LANDED_MS);
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      const running: Promise<unknown>[] = [];
      for (let e: HTMLElement | null = el; e !== null; e = e.parentElement) {
        for (const a of e.getAnimations()) running.push(a.finished);
      }
      void Promise.allSettled(running).then(once);
    });
  });
  return () => {
    done = true;
    window.clearTimeout(id);
    cancelAnimationFrame(frame);
  };
}

/** Paints what the canvases in `host` show now into `still`, in their places. */
export function paintStill(still: HTMLCanvasElement | null, host: Element | null): void {
  const ctx = still?.getContext('2d') ?? null;
  if (still === null || host === null || ctx === null) return;
  const box = host.getBoundingClientRect();
  const dpr = window.devicePixelRatio;
  still.width = Math.max(1, Math.round(box.width * dpr));
  still.height = Math.max(1, Math.round(box.height * dpr));
  for (const c of host.querySelectorAll('canvas')) {
    const r = c.getBoundingClientRect();
    if (c.width === 0 || c.height === 0 || r.width === 0) continue;
    ctx.drawImage(
      c,
      (r.left - box.left) * dpr,
      (r.top - box.top) * dpr,
      r.width * dpr,
      r.height * dpr,
    );
  }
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
  thresholds = false,
}: Chart3DWorkspaceProps) {
  const [closing, setClosing] = useState(false);
  const [landed, setLanded] = useState(false);
  const still = useRef<HTMLCanvasElement | null>(null);
  const live = useRef<HTMLDivElement | null>(null);
  const [look, setLook] = useState<'waterfall' | 'perspective'>(initialLook);
  const [labels, setLabels] = useState<'along' | 'facing'>(initialLabels);
  const [colour, setColour] = useState<ColourSource | null>(initialColour);
  // A new opening starts in 2D again (state adjusted while rendering, not in an effect).
  const [wasOpen, setWasOpen] = useState(isOpen);
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setClosing(false);
      setLanded(false);
      setLook(initialLook);
      setLabels(initialLabels);
      setColour(initialColour);
    }
  }
  const close = (reason: 'button' | 'dismiss'): void => {
    if (closing) return;
    askClose3d(reason);
    // Closed before the scene started, the panel's own still is there already.
    if (landed) paintStill(still.current, live.current);
    setClosing(true);
    onBack();
  };
  const originRef = useRef(origin);
  useEffect(() => {
    originRef.current = origin;
  });
  // The body arrives with the modal, its zoom already running.
  const cancel = useRef<(() => void) | null>(null);
  const bodyRef = useCallback((el: HTMLDivElement | null) => {
    cancel.current?.();
    cancel.current = null;
    if (el === null) return;
    paintStill(still.current, originRef.current());
    cancel.current = whenLanded(el, () => {
      setLanded(true);
    });
  }, []);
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
      <div
        ref={bodyRef}
        className={cx(styles['body'])}
        data-workspace-3d=""
        data-landed={landed ? '' : undefined}
        data-closing={closing ? '' : undefined}
      >
        <canvas ref={still} className={cx(styles['still'])} aria-hidden="true" />
        <div ref={live} className={cx(styles['live'])}>
          {landed && chart(closing, look, labels, colour)}
        </div>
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
            thresholds={thresholds}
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
