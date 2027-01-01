/**
 * Share (#794; #792 §4.6): one press copies a link and says so, where it was pressed and to a screen
 * reader. Where the browser refuses the clipboard, a popover holds the link, selected. As an icon in a
 * row, and with its word elsewhere.
 */
import { useEffect, useRef, type JSX } from 'react';
import { t } from '../../../i18n/start';
import { th } from '../../../alerts/history/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { Icon } from '../../../kit/Icon';
import { Popover } from '../../../kit/Popover';
import { CopyResult } from '../../../shell/CopyResult';
import { useCopyLink } from '../../../shell/useCopyLink';
import { StateEncoding } from '../../../theme/stateEncoding';
import styles from './ShareButton.module.css';

/** How long the answer stands. */
const SAID_MS = 2_500;

export function ShareButton(p: {
  /** The button's name. */
  readonly label: string;
  /** Its word; none in a row, which the arrows go through. */
  readonly text?: string;
  /** It stands alone, without a word: Tab stops at it. */
  readonly isStop?: boolean;
  /** The link, made when it is asked for. */
  readonly url: () => string;
}): JSX.Element {
  const button = useRef<HTMLButtonElement>(null);
  const link = useCopyLink();
  const { status, reset } = link;
  const copied = status === 'copied';
  useEffect(() => {
    // `link` is another one after each press, so the answer to the last one stands its whole time.
    if (link.status !== 'copied') return undefined;
    const id = window.setTimeout(link.reset, SAID_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [link]);
  const inRow = p.text === undefined;
  return (
    <span className={cx(styles['share'], StateEncoding.ok.className)}>
      <Button
        ref={button}
        variant={inRow ? 'ghost' : 'secondary'}
        aria-label={p.label}
        excludeFromTabOrder={inRow && p.isStop !== true}
        className={cx(styles['button'], inRow && styles['inRow'])}
        data-share=""
        {...(copied ? { 'data-copied': '' } : {})}
        onPress={() => {
          link.copy(p.url());
        }}
      >
        <Icon name={copied ? 'check' : 'share-2'} />
        {!inRow && (
          // Both words hold their place, so nothing beside the button moves.
          <span className={cx(styles['words'])}>
            <span data-off={copied ? '' : undefined}>{p.text}</span>
            <span data-off={copied ? undefined : ''}>{th('share.copied')}</span>
          </span>
        )}
      </Button>
      <span role="status" className={cx(inRow ? styles['said'] : styles['srOnly'])}>
        {copied && t('time.linkCopied')}
      </span>
      <Popover
        wash
        triggerRef={button}
        placement="bottom end"
        isOpen={status === 'failed' || status === 'tooLong'}
        onOpenChange={(open) => {
          if (!open) reset();
        }}
      >
        <Dialog aria-label={p.label} className={cx(styles['byHand'])}>
          <CopyResult {...link} />
        </Dialog>
      </Popover>
    </span>
  );
}
