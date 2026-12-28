/**
 * The dialogs of the Users page (#60): add, edit, a new temporary password, disable, enable. The server's
 * refusal is worded in place. When somebody else has changed the user meanwhile nothing is written: the dialog
 * says what changed and goes on from there. A temporary password is in this component's state only, while it shows.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { Label, RadioButton, RadioField, RadioGroup, Text } from 'react-aria-components';
import { useBlocker } from 'react-router';
import type { TemporaryPassword, User, UsersApi } from '../../api/users';
import type { Role } from '../../api/types';
import { formatDate, formatMoment, formatTime } from '../../i18n/format';
import { tu, type UsersMessageId } from '../../i18n/messages.users';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog, type ModalDialogProps } from '../../kit/Dialog';
import { Icon } from '../../kit/Icon';
import { TextField } from '../../kit/TextField';
import { useUnsaved } from '../../state/unsaved';
import { StateEncoding } from '../../theme/stateEncoding';
import { RoleTag, Tile } from './UserParts';
import { asksOwn, boardsOf, editOf, refusalOf, ROLES, roleName, type Refusal } from './usersModel';
import styles from './Users.module.css';

export type UserDialog =
  | { readonly kind: 'add' }
  | {
      readonly kind: 'edit' | 'reset' | 'disable' | 'enable' | 'share' | 'delete';
      readonly user: User;
    };

export interface UserDialogsProps {
  readonly open: UserDialog;
  readonly users: () => Promise<UsersApi>;
  readonly now: () => number;
  readonly timeZone: string;
  /** A change was made: the user after it, and what to say; `shared`: boards of theirs went to Shared. */
  readonly onChanged: (user: User, said: string, shared?: boolean) => void;
  /** Nothing was made, but the list may be old. `fatal`: the caller may not manage users any more. */
  readonly onStale: (fatal: boolean) => void;
  readonly onClose: () => void;
}

const ICON = {
  edit: 'pencil',
  reset: 'lock',
  disable: 'pause',
  enable: 'play',
  share: 'share-2',
  delete: 'trash-2',
} as const;

export function UserDialogs(p: UserDialogsProps): JSX.Element {
  const [made, setMade] = useState<TemporaryPassword | null>(null);
  if (made !== null) {
    return <PasswordDialog made={made} now={p.now()} zone={p.timeZone} onClose={p.onClose} />;
  }
  if (p.open.kind === 'add' || p.open.kind === 'edit') {
    return <UserForm {...p} was={p.open.kind === 'add' ? null : p.open.user} onMade={setMade} />;
  }
  return <Confirm {...p} kind={p.open.kind} was={p.open.user} onMade={setMade} />;
}

/**
 * While a password shows, or is on its way, nothing in the app leaves the page: the browser's Back would take it
 * along, and after a reset the old one is gone already. True once somebody has tried.
 */
function useStay(hold: boolean): boolean {
  const [tried, setTried] = useState(false);
  const blocker = useBlocker(() => {
    if (hold) setTried(true);
    return hold;
  });
  useEffect(() => {
    if (blocker.state === 'blocked') blocker.reset();
  }, [blocker]);
  return tried;
}

/** Runs one change at a time and words its refusal. */
function useChange(p: UserDialogsProps, first: User | null, password: boolean) {
  const [was, setWas] = useState(first);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<Refusal<User> | null>(null);
  const run = async (f: (api: UsersApi, was: User | null) => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      await f(await p.users(), was);
    } catch (e) {
      const r = refusalOf(e, was, password);
      setRefusal(r);
      if (r.current !== undefined) setWas(r.current);
      if (r.at === 'form') p.onStale(r.fatal === true);
    } finally {
      setBusy(false);
    }
  };
  useStay(busy && password);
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
function useOwn(
  expected: boolean,
  change: ReturnType<typeof useChange>,
  o: {
    /** The id of a warning that is read with the field, null for none. */
    readonly warning: string | null;
    /** The dialog begins with the field. */
    readonly first?: boolean;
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
          description={tu('users.ownHint')}
        />
      </div>
    ) : null,
  };
}

/** A dialog that can't be left while the server works: its answer may hold a password. */
function Shell({
  busy,
  ...p
}: Pick<ModalDialogProps, 'title' | 'icon'> & {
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

function Alert({ refusal }: { readonly refusal: Refusal | null }): JSX.Element {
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

function RolePicker(p: {
  readonly value: Role;
  readonly onChange: (r: Role) => void;
  readonly kept: User['kept'];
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
        {ROLES.map((r) => (
          <RadioField key={r} value={r} className={cx(styles['roleField'])} data-role={r}>
            <RadioButton className={cx(styles['roleButton'])}>
              <span className={cx(styles['dot'])} aria-hidden="true" />
              <span className={cx(styles['roleName'])}>{roleName(r)}</span>
            </RadioButton>
            <Text slot="description" className={cx(styles['roleText'])}>
              {tu(`users.role.${r}`)}
            </Text>
          </RadioField>
        ))}
      </div>
      {p.kept !== undefined && (
        <Text slot="description" className={cx(styles['hint'])}>
          {tu(`users.kept.${p.kept}`)}
        </Text>
      )}
    </RadioGroup>
  );
}

type MadeProps = UserDialogsProps & { readonly onMade: (m: TemporaryPassword) => void };

/** Add and Edit. The e-mail is fixed once the user exists. */
function UserForm(p: MadeProps & { readonly was: User | null }): JSX.Element {
  const changing = useChange(p, p.was, p.was === null);
  const { was, busy, refusal, setRefusal, run } = changing;
  const [email, setEmail] = useState('');
  const [name, setName] = useState(p.was?.name ?? '');
  const [role, setRole] = useState<Role>(p.was?.role ?? 'viewer');
  const form = useRef<HTMLFormElement>(null);
  const change = was === null ? {} : editOf(was, name, role);
  const warningId = useId();
  const warns = was !== null && role === 'admin' && role !== was.role && wasReset(was);
  const own = useOwn(asksOwn(was, { active: was?.active ?? true, role }), changing, {
    warning: warns ? warningId : null,
  });
  const dirty = was === null ? email !== '' || name !== '' : Object.keys(change).length > 0;
  useUnsaved(dirty);
  // What somebody else changed meanwhile shows here at once, unless this person had changed it too.
  const [base, setBase] = useState(was);
  if (was !== null && base !== null && was !== base) {
    if (name === base.name) setName(was.name);
    if (role === base.role || was.kept !== undefined) setRole(was.role);
    setBase(was);
  }
  const at = refusal?.at;
  useEffect(() => {
    if (at === 'email' || at === 'name') {
      form.current?.querySelector<HTMLInputElement>(`[name="${at}"]`)?.focus();
    }
  }, [at, refusal]);
  const send = (): void => {
    if (was === null && email.trim() === '') {
      setRefusal({ at: 'email', text: tu('users.error.email') });
      return;
    }
    if (name.trim() === '') {
      setRefusal({ at: 'name', text: tu('users.error.name') });
      return;
    }
    if (was !== null && !dirty) {
      p.onClose();
      return;
    }
    if (own.missing()) return;
    const proof = own.password === undefined ? {} : { password: own.password };
    void run(async (api, user) => {
      if (user === null) {
        const made = await api.add({ email, name, role, password: own.password ?? '' });
        p.onChanged(made.user, tu('users.added', { name: made.user.name }));
        p.onMade(made);
        return;
      }
      const after = await api.edit(user.id, user.etag, { ...change, ...proof });
      p.onChanged(after, tu('users.saved', { name: after.name }));
      p.onClose();
    });
  };
  return (
    <Shell
      title={tu(was === null ? 'users.addTitle' : 'users.editTitle')}
      icon={was === null ? 'plus' : 'pencil'}
      busy={busy}
      onClose={p.onClose}
    >
      <form
        ref={form}
        noValidate
        autoComplete="off"
        className={cx(styles['form'])}
        onSubmit={(e: SyntheticEvent) => {
          e.preventDefault();
          send();
        }}
      >
        <div className={cx(styles['fields'])}>
          {was === null ? (
            <div className={cx(styles['withHint'])}>
              <TextField
                label={tu('users.email')}
                name="email"
                // Not type="email": the browser would give an international domain in another spelling.
                inputMode="email"
                spellCheck="false"
                autoComplete="off"
                autoFocus
                isReadOnly={busy}
                value={email}
                onChange={(v) => {
                  setEmail(v);
                  setRefusal(null);
                }}
                error={at === 'email' ? (refusal?.text ?? null) : null}
              />
              <p className={cx(styles['hint'])}>{tu('users.emailHint')}</p>
            </div>
          ) : (
            <Who user={was} />
          )}
          <TextField
            label={tu('users.name')}
            name="name"
            autoComplete="off"
            autoFocus={was !== null}
            isReadOnly={busy}
            value={name}
            onChange={(v) => {
              setName(v);
              setRefusal(null);
            }}
            error={at === 'name' ? (refusal?.text ?? null) : null}
          />
          <RolePicker
            value={role}
            onChange={(r) => {
              setRole(r);
              setRefusal(null);
            }}
            kept={was?.kept}
            isReadOnly={busy}
          />
          {was !== null && role !== was.role && (
            <p className={cx(styles['hint'])}>{tu('users.atOnce')}</p>
          )}
          {warns && (
            <WasReset id={warningId} user={was} text="users.resetWhileAway" zone={p.timeZone} />
          )}
          {own.field}
        </div>
        <Alert refusal={refusal} />
        <Actions
          busy={busy}
          confirm={tu(was === null ? 'users.addConfirm' : 'users.save')}
          isDisabled={was !== null && !dirty}
        />
      </form>
      {own.form(send)}
    </Shell>
  );
}

function Actions(p: {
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

/** Whether their password was replaced while they had no access: whoever did that may be who has it now. */
const wasReset = (u: User): boolean => u.passwordResetAt !== undefined && u.resetWhileAway === true;

/** Says so, before somebody gives them access back. */
function WasReset(p: {
  readonly id: string;
  readonly user: User;
  readonly text: 'users.enableReset' | 'users.resetWhileAway';
  readonly zone: string;
}): JSX.Element {
  const { name, passwordResetAt, resetByYou } = p.user;
  const s = StateEncoding.watch;
  const ms = Date.parse(passwordResetAt ?? '');
  const time = `${formatDate(ms, p.zone)}, ${formatTime(ms, p.zone)}`;
  const by = tu(resetByYou === true ? 'users.byYou' : 'users.bySomebody');
  return (
    <p id={p.id} className={cx(styles['error'], s.className)}>
      <span aria-hidden="true">{s.glyph}</span>
      <span>{tu(p.text, { name, time, by })}</span>
    </p>
  );
}

/** Whom the dialog is about. */
function Who({ user }: { readonly user: User }): JSX.Element {
  return (
    <div className={cx(styles['who'])}>
      <Tile user={user} />
      <span className={cx(styles['person'])}>
        <span className={cx(styles['name'])}>{user.name}</span>
        <span className={cx(styles['email'])}>{user.email}</span>
      </span>
      <RoleTag role={user.role} />
    </div>
  );
}

function Confirm(
  p: MadeProps & {
    readonly kind: Exclude<UserDialog['kind'], 'add' | 'edit'>;
    readonly was: User;
  },
): JSX.Element {
  const { kind } = p;
  const change = useChange(p, p.was, kind === 'reset');
  const { busy, refusal, run } = change;
  const was = change.was ?? p.was;
  const boards = boardsOf(was.personalBoards ?? 0);
  const nothingLeft = (kind === 'share' || kind === 'delete') && was.personalBoards === undefined;
  const asks =
    kind === 'reset' ||
    ((kind === 'enable' || kind === 'disable') &&
      asksOwn(was, { role: was.role, active: kind === 'enable' }));
  const warningId = useId();
  const warns = kind === 'enable' && wasReset(was);
  const own = useOwn(asks, change, { warning: warns ? warningId : null, first: true });
  const send = (): void => {
    if (own.missing()) return;
    const { password } = own;
    void run(async (api) => {
      if (kind === 'reset') {
        const made = await api.reset(was.id, was.etag, password ?? '');
        p.onChanged(made.user, tu('users.wasReset', { name: made.user.name }));
        p.onMade(made);
        return;
      }
      if (kind === 'share' || kind === 'delete') {
        const done = await (kind === 'share'
          ? api.shareBoards(was.id, was.etag)
          : api.deleteBoards(was.id, was.etag));
        const { name } = done.user;
        const n = boardsOf(done.boards);
        p.onChanged(
          done.user,
          kind === 'share'
            ? tu('users.wasShared', { boards: n, title: done.title ?? '' })
            : tu('users.wasDeleted', { boards: n, name }),
          kind === 'share',
        );
        p.onClose();
        return;
      }
      const after = await api.edit(was.id, was.etag, {
        active: kind === 'enable',
        ...(password === undefined ? {} : { password }),
      });
      const said = kind === 'enable' ? 'users.wasEnabled' : 'users.wasDisabled';
      p.onChanged(after, tu(said, { name: after.name }));
      p.onClose();
    });
  };
  const moment = (at: string): string => formatMoment(Date.parse(at), p.now(), p.timeZone);
  const body: UsersMessageId =
    kind !== 'enable' || was.password === 'own'
      ? `users.${kind}Body`
      : was.password === 'expired'
        ? 'users.enableNeeds'
        : 'users.enableTemporary';
  return (
    <Shell title={tu(`users.${kind}Title`)} icon={ICON[kind]} busy={busy} onClose={p.onClose}>
      <form
        noValidate
        autoComplete="off"
        className={cx(styles['question'])}
        onSubmit={(e: SyntheticEvent) => {
          e.preventDefault();
          send();
        }}
      >
        <div className={cx(styles['fields'])}>
          <Who user={was} />
          {!nothingLeft && (
            <p className={cx(styles['line'])}>
              {tu(body, {
                name: was.name,
                role: roleName(was.role),
                boards,
                until: was.temporaryUntil === undefined ? '' : moment(was.temporaryUntil),
              })}
            </p>
          )}
          {kind === 'disable' && was.personalBoards !== undefined && (
            <p className={cx(styles['line'])}>{tu('users.disableBoards', { boards })}</p>
          )}
          {warns && (
            <WasReset id={warningId} user={was} text="users.enableReset" zone={p.timeZone} />
          )}
          {own.field}
        </div>
        <Alert refusal={refusal} />
        <Actions busy={busy} confirm={tu(`users.${kind}Confirm`)} isDisabled={nothingLeft} />
      </form>
      {own.form(send)}
    </Shell>
  );
}

/** Shown once. Only its own button closes it, so that a stray click doesn't lose it. */
function PasswordDialog(p: {
  readonly made: TemporaryPassword;
  readonly now: number;
  readonly zone: string;
  readonly onClose: () => void;
}): JSX.Element {
  const { user, temporaryPassword } = p.made;
  const [copied, setCopied] = useState<'users.copied' | 'users.copyByHand' | null>(null);
  const text = useRef<HTMLElement>(null);
  // A reload would lose it: the browser asks first.
  useUnsaved(true);
  const tried = useStay(true);
  const copy = (): void => {
    // Without https there is no `navigator.clipboard`: the call throws inside the promise.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(temporaryPassword))
      .then(
        () => {
          setCopied('users.copied');
        },
        () => {
          if (text.current !== null) getSelection()?.selectAllChildren(text.current);
          setCopied('users.copyByHand');
        },
      );
  };
  const until = Date.parse(user.temporaryUntil ?? '');
  return (
    <ModalDialog
      title={tu('users.passwordTitle')}
      icon="lock"
      isOpen
      isDismissable={false}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <div className={cx(styles['fields'])}>
        <p className={cx(styles['line'])}>
          {tu('users.passwordFor', { name: user.name, email: user.email })}
        </p>
        <div className={cx(styles['secret'])}>
          <code
            ref={text}
            translate="no"
            aria-label={tu('users.passwordLabel', { name: user.name })}
            className={cx(styles['secretText'])}
          >
            {/* Five at a time to read out; a copy has no gaps. */}
            {(temporaryPassword.match(/.{1,5}/g) ?? []).map((part, i) => (
              <span key={i}>{part}</span>
            ))}
          </code>
        </div>
        <p className={cx(styles['hint'])}>
          {tu('users.passwordOnce', { time: formatMoment(until, p.now, p.zone) })}
        </p>
      </div>
      <div className={cx(styles['dialogActions'])}>
        <p role="status" className={cx(styles['copied'])}>
          {copied !== null ? tu(copied) : tried ? tu('users.passwordStay') : ''}
        </p>
        <Button variant="primary" autoFocus onPress={copy}>
          <Icon name={copied === 'users.copied' ? 'check' : 'copy'} />
          {tu('users.copy')}
        </Button>
        <Button slot="close">{tu('users.done')}</Button>
      </div>
    </ModalDialog>
  );
}
