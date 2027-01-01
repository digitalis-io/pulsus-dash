/** The dialog of one change to boards or folders: a form with Cancel and what it does, and the line of what went wrong. */
import { useMutation } from '@tanstack/react-query';
import { useRef, type ReactNode } from 'react';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { DialogBody, ModalDialog, type ModalDialogProps } from '../../kit/Dialog';
import { tt } from './text';
import styles from './TreeDialogs.module.css';

/** A dialog that sends one change; `send` rejects with the server's refusal. */
export function ChangeDialog({
  title,
  icon,
  primary,
  disabled = false,
  send,
  onSent,
  onClose,
  body,
  children,
}: {
  title: string;
  icon: NonNullable<ModalDialogProps['icon']>;
  primary: string;
  disabled?: boolean;
  send: () => Promise<void>;
  onSent: () => void;
  onClose: () => void;
  /** What may be long: it scrolls, over the children. */
  body?: { readonly label: string; readonly content: ReactNode };
  children: ReactNode;
}) {
  const change = useMutation({ mutationFn: send });
  /** At once: `isPending` follows a moment later. */
  const sent = useRef(false);
  const go = (): void => {
    if (sent.current || disabled) return;
    sent.current = true;
    // These two run only while the dialog is there.
    change.mutate(undefined, {
      onSuccess: onSent,
      onError: () => {
        sent.current = false;
      },
    });
  };
  return (
    <ModalDialog
      title={title}
      icon={icon}
      isOpen
      scrolls={body !== undefined}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <form
        className={cx(styles['form'])}
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        {body !== undefined && <DialogBody label={body.label}>{body.content}</DialogBody>}
        {children}
        <div className={cx(styles['actions'])}>
          <Button onPress={onClose}>{tt('cancel')}</Button>
          <Button variant="primary" onPress={go} isDisabled={change.isPending || disabled}>
            {primary}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function Failure({ text }: { text: string }) {
  return (
    <p role="alert" className={cx(styles['failure'])}>
      {text}
    </p>
  );
}
