/**
 * What the dialogs of users, service accounts and tokens share (#60): one change at a time with its refusal in place, the
 * field for one's own password, the choice of a role, and a text that is shown once.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import { Label, RadioButton, RadioField, RadioGroup, Text } from 'react-aria-components';
import type { Role } from '../../api/types';
import { tu } from '../../i18n/messages.users';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog, type ModalDialogProps } from '../../kit/Dialog';
import { TextField } from '../../kit/TextField';
import { useLeaveGuard } from '../../state/leaveGuard';
import { StateEncoding } from '../../theme/stateEncoding';
import { roleName, ROLES, type Refusal } from './usersModel';
import styles from './Users.module.css';

/**
 * While a password shows, or is on its way, nothing in the app leaves the page: the browser's Back would take it
 * along, and after a reset the old one is gone already. `onTry`: somebody has tried.
 */
export function useStay(hold: boolean, onTry: () => void = () => undefined): void {
  useLeaveGuard(hold, { refuse: onTry });
}

/** When the dialog goes and the focus is lost with what led to it, `find` says where it goes. */
export function useFocusBack(find: () => HTMLElement | null | undefined): void {
  const latest = useRef(find);
  useEffect(() => {
    latest.current = find;
  });
  useEffect(
    () => () => {
      // After the dialog's own return, which is in an animation frame.
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (document.activeElement === document.body) latest.current()?.focus();
        }, 0);
      });
    },
    [],
  );
}

export interface ChangeOptions<T, R extends Refusal<T>> {
  /** What the change is for as the page knows it, null for something new. */
  readonly first: T | null;
  /** The answer may hold a secret: nothing leaves the page until it is there. */
  readonly secret: boolean;
  readonly word: (e: unknown, was: T | null) => R;
  /** Nothing was made, but the list may be old. `fatal`: the caller may not do this any more. */
  readonly onStale: (fatal: boolean) => void;
}

/** Runs one change at a time and words its refusal. */
export function useChange<T, R extends Refusal<T> = Refusal<T>>(o: ChangeOptions<T, R>) {
  const [was, setWas] = useState(o.first);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<R | Refusal | null>(null);
  const run = async (f: (was: T | null) => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      await f(was);
    } catch (e) {
      const r = o.word(e, was);
      setRefusal(r);
      if (r.current !== undefined) setWas(r.current);
      if (r.at === 'form' || r.stale === true) o.onStale(r.fatal === true);
    } finally {
      setBusy(false);
    }
  };
  useStay(busy && o.secret);
  return { was, busy, refusal, setRefusal, run };
}

/**
 * The caller's own password, for what gives somebody access or takes an administrator's away. It is in this state only, while the field shows,
 * and in the request. The server decides: when it asks where the page didn't expect it, the field shows from then on.
 *
 * It proves that the caller is there, so no browser may fill it in: `new-password` is the value for which browsers offer no saved
 * password (they ignore `off` there), and nothing says whose it is. The field has a form of its own, with nothing else in it: beside the
 * e-mail of a new user a browser takes it for that user's password, and offers to save it under their name (seen in Chromium).
 */
export function useOwn(
  expected: boolean,
  change: {
    readonly refusal: Pick<Refusal, 'at' | 'text'> | null;
    readonly setRefusal: (r: Refusal | null) => void;
    readonly busy: boolean;
  },
  o: {
    /** The id of a warning that is read with the field, null for none. */
    readonly warning: string | null;
    /** The dialog begins with the field. */
    readonly first?: boolean;
    /** Why it is asked for, where that isn't what the Users page says. */
    readonly hint?: string;
  },
) {
  const formId = useId();
  const { refusal, setRefusal, busy } = change;
  const [value, setValue] = useState('');
  const [told, setTold] = useState(false);
  const input = useRef<HTMLDivElement>(null);
  const wrong = refusal?.at === 'password';
  if (wrong && !expected && !told) setTold(true);
  const asks = expected || told;
  if (!asks && value !== '') setValue('');
  useEffect(() => {
    if (wrong) input.current?.querySelector<HTMLInputElement>('[name="own"]')?.focus();
  }, [wrong, refusal]);
  return {
    /** What goes into the request; undefined where none is asked for. */
    password: asks ? value : undefined,
    /** Says what is missing, and that the request mustn't be sent. */
    missing: (): boolean => {
      if (!asks || value !== '') return false;
      setRefusal({ at: 'password', text: tu('users.error.own') });
      return true;
    },
    /** Beside the dialog's own form, not in it. `send`: Enter in the field. */
    form: (send: () => void): JSX.Element => (
      <form
        id={formId}
        noValidate
        hidden
        onSubmit={(e: SyntheticEvent) => {
          e.preventDefault();
          send();
        }}
      >
        <button type="submit" tabIndex={-1} />
      </form>
    ),
    field: asks ? (
      <div ref={input}>
        <TextField
          label={tu('users.own')}
          name="own"
          form={formId}
          {...(o.warning === null ? {} : { 'aria-describedby': o.warning })}
          autoFocus={o.first === true && !told}
          type="password"
          autoComplete="new-password"
          isReadOnly={busy}
          value={value}
          onChange={(v) => {
            setValue(v);
            setRefusal(null);
          }}
          error={wrong ? refusal.text : null}
          description={o.hint ?? tu('users.ownHint')}
        />
      </div>
    ) : null,
  };
}

/** A dialog that can't be left while the server works: its answer may hold a password. */
export function Shell({
  busy,
  ...p
}: Pick<ModalDialogProps, 'title' | 'icon' | 'origin'> & {
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}): JSX.Element {
  const { onClose, ...rest } = p;
  return (
    <ModalDialog
      {...rest}
      isOpen
      onCloseRequest={() => !busy}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    />
  );
}

export function Alert({
  refusal,
}: {
  readonly refusal: Pick<Refusal, 'at' | 'text'> | null;
}): JSX.Element {
  const text = refusal?.at === 'form' ? refusal.text : '';
  return (
    <p role="alert" className={cx(styles['error'], StateEncoding.failing.className)}>
      {text !== '' && (
        <>
          <span aria-hidden="true">{StateEncoding.failing.glyph}</span>
          <span>{text}</span>
        </>
      )}
    </p>
  );
}

export function RolePicker(p: {
  readonly value: Role;
  readonly onChange: (r: Role) => void;
  /** What each may do. */
  readonly text: (r: Role) => string;
  /** All, unless told. */
  readonly roles?: readonly Role[];
  /** Why the role can't be changed. */
  readonly kept?: string;
  readonly note?: string;
  readonly isReadOnly: boolean;
}): JSX.Element {
  return (
    <RadioGroup
      value={p.value}
      onChange={(v) => {
        p.onChange(v as Role);
      }}
      isDisabled={p.kept !== undefined}
      isReadOnly={p.isReadOnly}
      className={cx(styles['roles'])}
    >
      <Label className={cx(styles['label'])}>{tu('users.role')}</Label>
      <div className={cx(styles['roleList'])}>
        {(p.roles ?? ROLES).map((r) => (
          <RadioField key={r} value={r} className={cx(styles['roleField'])} data-role={r}>
            <RadioButton className={cx(styles['roleButton'])}>
              <span className={cx(styles['dot'])} aria-hidden="true" />
              <span className={cx(styles['roleName'])}>{roleName(r)}</span>
            </RadioButton>
            <Text slot="description" className={cx(styles['roleText'])}>
              {p.text(r)}
            </Text>
          </RadioField>
        ))}
      </div>
      {(p.kept ?? p.note) !== undefined && (
        <Text slot="description" className={cx(styles['hint'])}>
          {p.kept ?? p.note}
        </Text>
      )}
    </RadioGroup>
  );
}

export function Actions(p: {
  readonly busy: boolean;
  readonly confirm: string;
  readonly isDisabled?: boolean;
}): JSX.Element {
  return (
    <div className={cx(styles['dialogActions'])}>
      <Button slot="close" isDisabled={p.busy}>
        {tu('users.cancel')}
      </Button>
      <Button variant="primary" isPending={p.busy} isDisabled={p.isDisabled === true} type="submit">
        {p.confirm}
      </Button>
    </div>
  );
}

export type Copied = 'yes' | 'byHand' | null;

/** Copies a text that shows in `shown`; where the browser doesn't allow it, the text is selected instead. */
export function useCopy(
  text: string,
  shown: RefObject<HTMLElement | null>,
  /** Instead of `copied`, where the dialog has more than one text. */
  onCopied?: (c: Copied) => void,
): { readonly copied: Copied; readonly copy: () => void } {
  const [copied, setCopied] = useState<Copied>(null);
  const say = onCopied ?? setCopied;
  const copy = (): void => {
    // Without https there is no `navigator.clipboard`: the call throws inside the promise.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => {
          say('yes');
        },
        () => {
          select(shown.current);
          say('byHand');
        },
      );
  };
  return { copied, copy };
}

export function select(el: HTMLElement | null): void {
  if (el !== null) getSelection()?.selectAllChildren(el);
}
