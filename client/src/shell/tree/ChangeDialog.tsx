/**
 * The dialog of one change to boards or folders: a form with Cancel and what it does, and the line of what went wrong. If the
 * server asks something first, the question stands in the dialog and only a press begun after it was there answers it.
 */
import { useMutation } from '@tanstack/react-query';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { DialogBody, ModalDialog, type ModalDialogProps } from '../../kit/Dialog';
import tree from './BoardTree.module.css';
import { tt } from './text';
import styles from './TreeDialogs.module.css';

/** The server's question can't be answered at once: the second press of a double click is not for it. */
export const ANSWER_MS = 400;

/** The question may be answered: it has been there for a while, with all that belongs to it (`ready`). */
function useAnswerable(question: string | null, ready: boolean): boolean {
  const [read, setRead] = useState<string | null>(null);
  useEffect(() => {
    if (question === null || !ready) return undefined;
    const id = window.setTimeout(() => {
      setRead(question);
    }, ANSWER_MS);
    return () => {
      window.clearTimeout(id);
      setRead(null);
    };
  }, [question, ready]);
  return question === null || read === question;
}

/** A dialog that sends one change; `send` rejects with the server's refusal. */
export function ChangeDialog({
  title,
  icon,
  primary,
  disabled = false,
  question = null,
  send,
  onSent,
  onClose,
  body,
  children,
}: {
  title: string;
  icon: NonNullable<ModalDialogProps['icon']>;
  /** With a question it has words of its own, as it then is another button. */
  primary: string;
  disabled?: boolean;
  /** What the press agrees to, when that isn't what the dialog opened with; null: nothing. Its texts come before the press. */
  question?: string | null;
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
  const mayAnswer = useAnswerable(question, !disabled && !change.isPending);
  const line = useRef<HTMLDivElement>(null);
  const isAnswer = useRef(false);
  // The question takes the focus from the button that is gone, and is read.
  useLayoutEffect(() => {
    if (question !== null && isAnswer.current) line.current?.focus();
  }, [question]);
  const go = (): void => {
    if (sent.current || disabled || !mayAnswer) return;
    sent.current = true;
    isAnswer.current = true;
    // The button is disabled now, and another one may take its place: it would lose the focus, or the dialog would give it to whatever comes first. A field that sent it by Enter keeps it.
    if (document.activeElement instanceof HTMLButtonElement) line.current?.focus();
    // These two run only while the dialog is there.
    change.mutate(undefined, {
      onSuccess: onSent,
      onError: () => {
        sent.current = false;
      },
    });
  };
  // A key that is held since an earlier question answers none.
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Enter' || !e.repeat) return;
    e.preventDefault();
    e.stopPropagation();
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
        role="presentation"
        className={cx(styles['form'])}
        onKeyDownCapture={onKeyDown}
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        {body !== undefined && <DialogBody label={body.label}>{body.content}</DialogBody>}
        {/* Always there, so that a screen reader hears its first text too. */}
        <div
          ref={line}
          role="status"
          tabIndex={-1}
          className={cx(question === null ? tree['unseen'] : styles['question'])}
        >
          {question !== null && <p className={cx(styles['body'])}>{question}</p>}
        </div>
        {children}
        <div className={cx(styles['actions'])}>
          <Button onPress={onClose}>{tt('cancel')}</Button>
          {/* Another element once it may be pressed: no press that began before goes on there. */}
          <Button
            key={`${primary} ${String(mayAnswer)}`}
            variant="primary"
            onPress={go}
            isDisabled={change.isPending || disabled || !mayAnswer}
          >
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
