/** "Silence" beside an alert or a rule: opens the short form, which is loaded with the first press. */
import { useState, type JSX } from 'react';
import type { Target } from '../../../alerts/silences/scope';
import { ts } from '../../../alerts/silences/t';
import { useCan } from '../../../app/can';
import { chunkLoader } from '../../../app/chunkLoader';
import { useChunk } from '../../../app/useChunk';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import { Icon } from '../../../kit/Icon';
import { LoadFailed } from '../../../kit/LoadFailed';
import { useReturnFocus } from '../../../kit/returnFocus';
import styles from './SilenceButton.module.css';

const form = chunkLoader(() => import('./QuickSilence').then((m) => m.QuickSilence));
const preload = (): void => {
  form.load().catch(() => undefined);
};

/** The short form over the page that it was opened from. */
export function SilenceDialog(p: {
  readonly target: Target;
  readonly onClose: () => void;
  /** Gets the focus when the button that opened it is gone by then. */
  readonly returnTo?: (() => HTMLElement | null) | undefined;
}): JSX.Element | null {
  useReturnFocus(p.returnTo);
  const chunk = useChunk(form);
  if (chunk.kind === 'loading') return null;
  if (chunk.kind === 'failed') {
    return (
      <ModalDialog
        title={ts('form.silence')}
        isOpen
        onOpenChange={(open) => {
          if (!open) p.onClose();
        }}
      >
        <LoadFailed load={chunk} onClose={p.onClose} />
      </ModalDialog>
    );
  }
  const QuickSilence = chunk.value;
  return <QuickSilence target={p.target} onClose={p.onClose} />;
}

export function SilenceButton(p: {
  readonly target: Target;
  /**
   * `row`: in a list that the arrows go through; `bar`: in a line of buttons; `icon`: in a table's last column; `page`: beside the alert, where a role that
   * may not silence sees the button off, and `describedBy` says why. In a list it sees none.
   */
  readonly as: 'row' | 'bar' | 'icon' | 'page';
  readonly describedBy?: string;
  /** The alert is over: no button, but a form that is open stays. */
  readonly isOver?: boolean;
  /** The page shows the dialog (`SilenceDialog`), for where the button may go while it is open. */
  readonly onOpen?: (target: Target) => void;
  /** As the dialog's. */
  readonly returnTo?: () => HTMLElement | null;
}): JSX.Element | null {
  const may = useCan('alert.silence');
  const [open, setOpen] = useState(false);
  const { target, as } = p;
  if (!open && (p.isOver === true || (!may && as !== 'page'))) return null;
  return (
    <>
      <Button
        className={cx(styles['button'], styles[as === 'bar' ? 'row' : as])}
        // Many stand in a list: each says what it silences.
        {...(as === 'page' ? {} : { 'aria-label': `${ts('form.silence')} ${target.rule.title}` })}
        {...(as === 'icon' ? { variant: 'ghost' as const } : {})}
        excludeFromTabOrder={as === 'row'}
        isDisabled={!may}
        {...(p.describedBy === undefined ? {} : { 'aria-describedby': p.describedBy })}
        data-silence=""
        {...(as === 'row' ? { 'data-quiet': '' } : {})}
        onHoverStart={preload}
        onFocus={preload}
        onPress={() => {
          if (p.onOpen === undefined) setOpen(true);
          else p.onOpen(target);
        }}
      >
        <Icon name="bell-off" />
        {as !== 'icon' && <span>{ts('form.silence')}</span>}
      </Button>
      {open && (
        <SilenceDialog
          target={target}
          returnTo={p.returnTo}
          onClose={() => {
            setOpen(false);
          }}
        />
      )}
    </>
  );
}
