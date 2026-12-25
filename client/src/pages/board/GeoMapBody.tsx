/**
 * A geomap panel's body (plan #234 Part 3 §4.10; T24-095): the `GeoMapFrame` chunk on demand. Its
 * import that fails, the map renderer's (`onLoadFailed`, §4.4a) and an error while the frame renders
 * show one notice in the panel (`LoadFailed`), so every other panel stays usable. It takes the focus
 * when that was in the panel. Retry, however often it failed (#769), imports the chunk again, or
 * mounts a new frame, which imports the renderer again (no cache-busting URL).
 */
import { Component, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { chunkLoader } from '../../app/chunkLoader';
import { useChunk } from '../../app/useChunk';
import type { GeoMapFrameHostProps } from '../../charts/GeoMapFrame';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { LoadFailed, type FailedLoad } from '../../kit/LoadFailed';
import styles from './Board.module.css';

export const geoMapLoader = chunkLoader(async () => {
  const m = await import('../../charts/GeoMapFrame');
  return m.default;
});

interface BoundaryProps {
  readonly onError: () => void;
  readonly children: ReactNode;
}

/** Catches an error of the frame's render; the one failure state is the parent's. */
class FrameBoundary extends Component<BoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(): void {
    this.props.onError();
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

export function GeoMapBody(p: Omit<GeoMapFrameHostProps, 'onLoadFailed'>): JSX.Element {
  const chunk = useChunk(geoMapLoader);
  /** How often a new frame was mounted by Retry, and whether this one failed. */
  const [frame, setFrame] = useState({ retries: 0, failed: false });
  const rootRef = useRef<HTMLDivElement>(null);
  /** Focus was in the panel as its frame failed: the notice takes it. */
  const focusIn = useRef(false);
  const panelHasFocus = (): boolean => {
    const root = rootRef.current;
    return (root?.closest('[data-panel-id]') ?? root)?.contains(document.activeElement) === true;
  };
  const fail = (): void => {
    focusIn.current = panelHasFocus();
    setFrame((f) => ({ ...f, failed: true }));
  };
  const failure: FailedLoad | null =
    chunk.kind === 'failed'
      ? chunk
      : frame.failed
        ? {
            busy: false,
            again: frame.retries > 0,
            retry: () => {
              setFrame((f) => ({ retries: f.retries + 1, failed: false }));
            },
          }
        : null;
  const failed = failure !== null;
  useLayoutEffect(() => {
    if (!failed || !(focusIn.current || panelHasFocus())) return;
    focusIn.current = false;
    rootRef.current?.querySelector<HTMLElement>('[data-load-failed] button')?.focus();
  }, [failed]);

  let body: JSX.Element;
  if (failure !== null) {
    body = <LoadFailed load={failure}>{t('geo.load.failed')}</LoadFailed>;
  } else if (chunk.kind === 'ready') {
    const Frame = chunk.value;
    body = (
      <FrameBoundary key={frame.retries} onError={fail}>
        <Frame {...p} onLoadFailed={fail} />
      </FrameBoundary>
    );
  } else {
    body = (
      <p className={cx(styles['message'])} role="status" aria-busy="true">
        {t('panel.loading')}
      </p>
    );
  }
  return (
    <div ref={rootRef} className={cx(styles['geoBody'])} data-geo-body="">
      {body}
    </div>
  );
}
