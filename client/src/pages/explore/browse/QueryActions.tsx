/**
 * What is asked and what can be done with it, over every query page (SRF-093), as the row over a board: what is chosen at the
 * left; at the right, in this order, Undo, Clear, Saved, Save, Create alert, Share, and Run in blue. What a page can't do
 * isn't there. Run is pale as long as the query that is written is the one that shows.
 */
import { useEffect, useRef, type JSX, type ReactNode, type Ref, type RefObject } from 'react';
import { tw } from '../../../i18n/messages.queryFrame';
import { t } from '../../../i18n/t';
import { Bar } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Tooltip } from '../../../kit/Tooltip';
import { ShareView } from '../../../shell/ShareView';
import styles from './frame.module.css';

/** Null: there is nothing to do, and the button is pale. */
export type Act = (() => void) | null;

export interface QueryActionsProps {
  readonly onUndo: Act;
  /** Takes the focus of a button that goes with its own press. */
  readonly undoRef?: Ref<HTMLButtonElement>;
  readonly onClear: Act;
  readonly saved?: ReactNode;
  readonly save?: ReactNode;
  /** Absent: this page or person makes none. */
  readonly alert?:
    | {
        readonly on: Act;
        readonly hint?: string | undefined;
        /** Pressed while there is nothing to do: why is said on the page. */
        readonly onWhy?: () => void;
      }
    | undefined;
  readonly run: {
    readonly on: () => void;
    /** What is written isn't what shows, and it can run. */
    readonly isReady: boolean;
    readonly label?: string;
    readonly describedBy?: string;
    readonly ref?: Ref<HTMLButtonElement>;
  };
}

/** What takes the focus in place of Run while that is pale. */
const lastOf = (row: Element | null | undefined): HTMLElement | undefined =>
  row == null ? undefined : [...row.querySelectorAll<HTMLElement>('button:not(:disabled)')].at(-1);

/** From the text to Run, or while that is pale to the action before it. */
export function focusRun(run: RefObject<HTMLButtonElement | null>): void {
  const button = run.current;
  if (button?.disabled === false) button.focus();
  else lastOf(button?.closest('[data-bar-actions]'))?.focus();
}

export function QueryBar({
  run,
  alert,
  before,
  children,
  ...p
}: QueryActionsProps & {
  /** Before the actions: what opens the lists where they have no room of their own. */
  readonly before?: ReactNode;
  /** What is asked. */
  readonly children: ReactNode;
}): JSX.Element {
  const row = useRef<HTMLDivElement>(null);
  const isPressed = useRef(false);
  // A button that turns pale under the focus loses it.
  useEffect(() => {
    if (run.isReady || !isPressed.current) return;
    isPressed.current = false;
    lastOf(row.current)?.focus();
  }, [run.isReady]);
  const toAlert = alert !== undefined && (
    <Button
      variant="ghost"
      // One that says why it can't can still be pointed at and reached by the keys.
      {...(alert.on === null && alert.hint !== undefined
        ? { 'aria-disabled': true }
        : { isDisabled: alert.on === null })}
      onPress={() => {
        (alert.on ?? alert.onWhy)?.();
      }}
    >
      <Icon name="bell" />
      {t('explore.createAlert')}
    </Button>
  );
  return (
    <Bar
      ref={row}
      isWide
      chosen={children}
      label={tw('actions')}
      actions={
        <>
          {before}
          <Tooltip label={tw('undo')} placement="bottom end">
            <Button
              {...(p.undoRef === undefined ? {} : { ref: p.undoRef })}
              variant="ghost"
              className={cx(styles['icon'])}
              aria-label={tw('undo')}
              isDisabled={p.onUndo === null}
              onPress={() => p.onUndo?.()}
            >
              <span className={cx(styles['undoIcon'])} aria-hidden="true" />
            </Button>
          </Tooltip>
          <Button variant="ghost" isDisabled={p.onClear === null} onPress={() => p.onClear?.()}>
            <Icon name="x" />
            {tw('clear')}
          </Button>
          {p.saved}
          {p.save}
          {toAlert !== false &&
            (alert.hint === undefined ? (
              toAlert
            ) : (
              <Tooltip label={alert.hint} placement="bottom end">
                {toAlert}
              </Tooltip>
            ))}
          <ShareView title={tw('share')} />
          <Button
            variant="primary"
            {...(run.ref === undefined ? {} : { ref: run.ref })}
            isDisabled={!run.isReady}
            {...(run.describedBy === undefined ? {} : { 'aria-describedby': run.describedBy })}
            onPress={() => {
              isPressed.current = true;
              run.on();
            }}
          >
            {run.label ?? t('explore.query.run')}
          </Button>
        </>
      }
    />
  );
}
