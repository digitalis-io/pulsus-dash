/**
 * The log stream on demand (#752): `LogStream` is a dynamic entry (`LogStream-*`), so a board
 * without a LogQL stream panel loads none of it. A stream panel starts the import as it mounts
 * (`preloadLogStream`), beside its first query, so the stream is usually in before its lines.
 * Until the chunk arrives the body shows the stream's own pending line in the panel's message
 * style, in the same box. The import goes through the shared chunk loader (`app/chunkLoader.ts`):
 * once in, the component is the module's own, so a stream never remounts; a failed import shows a
 * notice in the panel that keeps the board's changes, with Retry, which imports again. Explore › Logs
 * imports `LogStream` directly: its first view is the stream.
 */
import type { ComponentType, JSX } from 'react';
import { chunkLoader } from '../app/chunkLoader';
import { useChunk } from '../app/useChunk';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { LoadFailed } from '../kit/LoadFailed';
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

export function LazyLogStream(props: LogStreamProps): JSX.Element {
  const chunk = useChunk(logStreamLoader);
  if (chunk.kind === 'ready') {
    const Stream = chunk.value;
    return <Stream {...props} />;
  }
  if (chunk.kind === 'loading') {
    return (
      <p className={cx(styles['message'])} aria-busy="true">
        {t('logs.loading')}
      </p>
    );
  }
  return (
    <LoadFailed busy={chunk.busy} onRetry={chunk.retry}>
      {t('panel.logs.loadFailed')}
    </LoadFailed>
  );
}
