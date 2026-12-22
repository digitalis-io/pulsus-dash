/**
 * The log stream on demand (#752): `LogStream` is a dynamic entry (`LogStream-*`), so a board
 * without a LogQL stream panel loads none of it. A stream panel starts the import as it mounts
 * (`preloadLogStream`), beside its first query, so the stream is usually in before its lines.
 * Until the chunk arrives the body shows the stream's own pending line in the panel's message
 * style, in the same box. The import goes through the shared chunk loader (`app/chunkLoader.ts`):
 * once in, the component is the module's own, so a stream never remounts; a failed import shows a
 * notice in the panel that keeps the board's changes, with Retry, which imports again and first
 * requests any stylesheet whose request failed (review r3). Explore › Logs imports `LogStream`
 * directly: its first view is the stream.
 */
import { useEffect, useState, type ComponentType, type JSX } from 'react';
import { chunkLoader } from '../app/chunkLoader';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import styles from '../pages/board/Board.module.css';
import type { LogStreamProps } from './LogStream';

export const logStreamLoader = chunkLoader<ComponentType<LogStreamProps>>(async () => {
  const m = await import('./LogStream');
  return m.LogStream;
});

/** Starts the log stream's import (a no-op once loaded); a failure shows when the stream renders. */
export function preloadLogStream(): void {
  logStreamLoader.load().catch(() => undefined);
}

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'ready'; readonly Stream: ComponentType<LogStreamProps> };

export function LazyLogStream(props: LogStreamProps): JSX.Element {
  const [phase, setPhase] = useState<Phase>(() => {
    const c = logStreamLoader.loaded();
    return c === null ? { kind: 'loading' } : { kind: 'ready', Stream: c };
  });
  const loading = phase.kind === 'loading';
  useEffect(() => {
    if (!loading) return undefined;
    let live = true;
    logStreamLoader.load().then(
      (Stream) => {
        if (live) setPhase({ kind: 'ready', Stream });
      },
      () => {
        if (live) setPhase({ kind: 'failed' });
      },
    );
    return () => {
      live = false;
    };
  }, [loading]);
  if (phase.kind === 'ready') {
    const { Stream } = phase;
    return <Stream {...props} />;
  }
  if (phase.kind === 'loading') {
    return (
      <p className={cx(styles['message'])} aria-busy="true">
        {t('logs.loading')}
      </p>
    );
  }
  return (
    <div className={cx(styles['message'])}>
      <p role="alert">{t('panel.logs.loadFailed')}</p>
      <Button
        onPress={() => {
          setPhase({ kind: 'loading' });
        }}
      >
        {t('lazy.retry')}
      </Button>
    </div>
  );
}
