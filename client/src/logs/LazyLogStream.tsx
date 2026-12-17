/**
 * The log stream on demand (#752): `LogStream` is a dynamic entry (`LogStream-*`), so a board
 * without a LogQL stream panel loads none of it. A stream panel starts the import as it mounts
 * (`preloadLogStream`), beside its first query, so the stream is usually in before its lines.
 * Until the chunk arrives the body shows the stream's own pending line in the panel's message
 * style, in the same box; a chunk that fails to load shows a notice instead. The component is
 * fixed at mount (the loaded one once its chunk has arrived), so a chunk arriving later never
 * remounts a stream and its scroll position. Explore › Logs imports `LogStream` directly: its
 * first view is the stream.
 */
import { lazy, Suspense, useState, type ComponentType, type JSX } from 'react';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from '../pages/board/Board.module.css';
import { ChunkBoundary } from '../widgets/text/ChunkBoundary';
import type { LogStreamProps } from './LogStream';

let loaded: ComponentType<LogStreamProps> | null = null;

const load = () =>
  import('./LogStream').then((m) => {
    loaded = m.LogStream;
    return { default: m.LogStream };
  });

const Lazy = lazy(load);

/** Starts the log stream's import (a no-op once loaded); a failure shows when the stream renders. */
export function preloadLogStream(): void {
  load().catch(() => undefined);
}

export function LazyLogStream(props: LogStreamProps): JSX.Element {
  const [Stream] = useState<ComponentType<LogStreamProps>>(() => loaded ?? Lazy);
  return (
    <ChunkBoundary
      fallback={
        <p role="alert" className={cx(styles['message'])}>
          {t('panel.logs.loadFailed')}
        </p>
      }
    >
      <Suspense
        fallback={
          <p className={cx(styles['message'])} aria-busy="true">
            {t('logs.loading')}
          </p>
        }
      >
        <Stream {...props} />
      </Suspense>
    </ChunkBoundary>
  );
}
