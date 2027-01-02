/**
 * The dialog of one change to boards or folders: a form with Cancel and what it does, and the line of what went wrong. If the
 * server asks something first, the question stands in the dialog and only a press begun after it was there answers it.
 */
import {
  createContext,
  useContext,
  useEffect,
  useId,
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

/**
 * After a refusal the focus goes to the field that it is about, else to what is said of it: always to something in sight. A new question has it already, and
 * who sent it by Enter stays in the field.
 */
function toRefusal(line: HTMLElement | null): void {
  const form = line?.closest('form');
  const find = (what: string): HTMLElement | null | undefined => form?.querySelector(what);
  const field = find('[aria-invalid="true"], [data-invalid] button');
  const now = document.activeElement;
  if (field != null) field.focus();
  else if (now !== line && !(now instanceof HTMLInputElement && form?.contains(now) === true))
    (find('[data-failure]:not(:empty)') ?? form?.closest<HTMLElement>('[role="dialog"]'))?.focus();
}

/** What goes wrong now gets the focus: it is no news besides. */
const GetsFocus = createContext(false);

/** A dialog that sends one change; `send` rejects with the server's refusal. */
export function ChangeDialog({
  title,
  icon,
  primary,
  disabled = false,
  isLoading = false,
  question: asks = null,
  isAsked = false,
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
  /** What it shows is read anew after a refusal: until that is there it stays as high as it was. */
  isLoading?: boolean;
  /** What the press agrees to, when that isn't what the dialog opened with; null: nothing. Its texts come before the press. */
  question?: string | readonly string[] | null;
  /** The server has asked it before the dialog was there: it has the focus from the start. */
  isAsked?: boolean;
  send: () => Promise<void>;
  onSent: () => void;
  onClose: () => void;
  /** What may be long: it scrolls, over the children. */
  body?: { readonly label: string; readonly content: ReactNode };
  children: ReactNode;
}) {
  const texts = asks === null ? [] : typeof asks === 'string' ? [asks] : asks;
  const question = asks === null ? null : texts.join('\n');
  /** At once: what is rendered follows a moment later. */
  const sent = useRef(false);
  /** The button that sent it, while that is under way. */
  const [pressed, setPressed] = useState<string | null>(null);
  const mayAnswer = useAnswerable(question, !disabled && pressed === null);
  const line = useRef<HTMLDivElement>(null);
  const asked = useId();
  const isHere = useRef(false);
  useEffect(() => {
    isHere.current = true;
    return () => {
      isHere.current = false;
    };
  }, []);
  /** From the first press on, a question is the answer to one. */
  const [isAnswer, setAnswer] = useState(isAsked);
  // The question takes the focus from the button that is gone, and is read.
  useLayoutEffect(() => {
    if (question !== null && isAnswer) line.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the press itself asks nothing
  }, [question]);
  /** Nobody is in a field, which would keep the focus: neither was it sent by Enter in one, nor has anybody gone into one since. */
  const [isOutside, setOutside] = useState(false);
  /** How often it was refused. */
  const [refusals, setRefusals] = useState(0);
  useLayoutEffect(() => {
    if (refusals === 0) return;
    // Once this render is done: a field that gets the focus renders anew itself.
    queueMicrotask(() => {
      setOutside(false);
      toRefusal(line.current);
    });
  }, [refusals]);
  const form = useRef<HTMLFormElement>(null);
  /** How high it was at the last press: a dialog that gets lower goes away from under a double click. */
  const [height, setHeight] = useState<number>();
  /** When the last press was refused, or what there is to see since then came. */
  const changed = useRef(-Infinity);
  useLayoutEffect(() => {
    if (refusals > 0) changed.current = performance.now();
  }, [refusals, isLoading]);
  /** Another element once it may be pressed: no press that began before goes on there. While it is sent it is the same, and keeps the focus. */
  const button = `${primary} ${String(mayAnswer)}`;
  const go = (): void => {
    if (sent.current || disabled || !mayAnswer) return;
    sent.current = true;
    setPressed(button);
    setHeight(form.current?.offsetHeight);
    setAnswer(true);
    setOutside(!(document.activeElement instanceof HTMLInputElement));
    // Who has closed the dialog meanwhile isn't told here.
    send().then(
      () => {
        if (isHere.current) onSent();
      },
      () => {
        if (!isHere.current) return;
        sent.current = false;
        setPressed(null);
        setRefusals((n) => n + 1);
      },
    );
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
      // The second press of a double click isn't for the ground either, if the dialog has become lower.
      closesOnPressOutside={() => performance.now() - changed.current >= ANSWER_MS}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <form
        ref={form}
        {...(height !== undefined && (pressed !== null || isLoading)
          ? { style: { minHeight: height } }
          : {})}
        role="presentation"
        className={cx(styles['form'])}
        onKeyDownCapture={onKeyDown}
        onFocusCapture={(e) => {
          if (sent.current) setOutside(!(e.target instanceof HTMLInputElement));
        }}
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
          // With the focus it is read by its name, and isn't news besides.
          {...(isAnswer && question !== null
            ? {
                'aria-live': 'off',
                'aria-labelledby': texts.map((_, i) => `${asked}-${String(i)}`).join(' '),
              }
            : {})}
          className={cx(question === null ? tree['unseen'] : styles['question'])}
        >
          {texts.map((text, i) => (
            <p key={text} id={`${asked}-${String(i)}`} className={cx(styles['body'])}>
              {text}
            </p>
          ))}
        </div>
        <GetsFocus value={isOutside}>{children}</GetsFocus>
        <div className={cx(styles['actions'])}>
          <Button onPress={onClose}>{tt('cancel')}</Button>
          <Button
            key={pressed ?? button}
            variant="primary"
            onPress={go}
            // Not `isPending`: that has the button's name read anew, and leaves a note of it behind that is named by a button that is gone.
            {...(pressed === null ? {} : { 'aria-disabled': true })}
            isDisabled={pressed === null && (disabled || !mayAnswer)}
          >
            {primary}
          </Button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function Failure({ text }: { text: string }) {
  const getsFocus = useContext(GetsFocus);
  const id = useId();
  // As it was when this was said.
  const [said, setSaid] = useState({ text, getsFocus });
  if (said.text !== text) setSaid({ text, getsFocus });
  const isNews = text === '' || !said.getsFocus;
  return (
    <p
      id={id}
      tabIndex={-1}
      data-failure=""
      {...(isNews
        ? { role: 'alert' }
        : { role: 'status', 'aria-live': 'off', 'aria-labelledby': id })}
      className={cx(styles['failure'])}
    >
      {text}
    </p>
  );
}
