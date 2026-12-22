/**
 * Asks before unsaved changes are dropped (#763 §4.4): a navigation to another path through a
 * dialog with the page's own text, a reload or a closed tab through the browser.
 */
import { useCallback, useEffect, useRef, type JSX } from 'react';
import { useBlocker } from 'react-router';
import { tc } from '../../../alerts/contacts/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import styles from './Shared.module.css';

export function useUnsavedGuard(
  dirty: boolean,
  body: string,
): { readonly dialog: JSX.Element | null; readonly allow: () => void } {
  const allowed = useRef(false);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !allowed.current && dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!dirty) return undefined;
    const onUnload = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [dirty]);
  /** The next navigation is the page's own (after a create or a delete). */
  const allow = useCallback(() => {
    allowed.current = true;
  }, []);
  if (blocker.state !== 'blocked') return { dialog: null, allow };
  const keep = (): void => {
    blocker.reset();
  };
  const dialog = (
    <ModalDialog
      title={tc('contacts.leave.title')}
      icon="info"
      isOpen
      onOpenChange={(open) => {
        if (!open) keep();
      }}
    >
      <p className={cx(styles['dialogText'])}>{body}</p>
      <div className={cx(styles['dialogActions'])}>
        <Button onPress={keep}>{tc('contacts.leave.keep')}</Button>
        <Button
          variant="primary"
          onPress={() => {
            blocker.proceed();
          }}
        >
          {tc('contacts.leave.discard')}
        </Button>
      </div>
    </ModalDialog>
  );
  return { dialog, allow };
}
