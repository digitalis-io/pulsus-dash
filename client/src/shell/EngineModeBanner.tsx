/**
 * The engine mode banner (plan #68 C2d2 §4.4; T03 §9.2): one status line under the header while
 * the chart engine runs single-threaded, with the text for its reason, or while the page draws on
 * Canvas 2D because the engine failed in this session, with a Retry GPU action: it clears the
 * session's failure count (`failFlag.ts`) and reloads, so the engine boots again. Nothing in any
 * other mode, or before the page's first frame booted an engine. No close button: the condition is
 * the page's.
 */
import type { EngineMode } from '../engine/mode';
import { clearSessionFailed } from '../engine/failFlag';
import { t } from '../i18n/start';
import styles from './EngineModeBanner.module.css';
import { cx } from '../kit/cx';

const KEY = {
  isolation: 'engine.st.isolation',
  waitAsync: 'engine.st.waitAsync',
  forced: 'engine.st.forced',
  fallback: 'engine.st.fallback',
} as const;

/** Retry GPU: the failures cleared, the page reloaded (its first frame boots the engine). */
function retryGpu(): void {
  clearSessionFailed();
  location.reload();
}

export function EngineModeBanner({
  mode,
  onRetry = retryGpu,
}: {
  readonly mode: EngineMode | null;
  /** Retry GPU's action (tests); default: clear the failures and reload. */
  readonly onRetry?: () => void;
}) {
  if (mode?.mode === 'canvas2d' && mode.reason === 'failed') {
    return (
      <p className={cx(styles['banner'])} role="status" data-engine-mode-banner="failed">
        {t('engine.failed')}{' '}
        <button type="button" className={cx(styles['retry'])} onClick={onRetry}>
          {t('engine.retryGpu')}
        </button>
      </p>
    );
  }
  if (mode?.mode !== 'st') return null;
  return (
    <p className={cx(styles['banner'])} role="status" data-engine-mode-banner={mode.reason}>
      {t(KEY[mode.reason])}
    </p>
  );
}
