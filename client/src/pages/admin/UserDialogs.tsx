/**
 * The dialogs of the Users page (#60): add, edit, a new temporary password, disable, enable. The server's
 * refusal is worded in place. When somebody else has changed the user meanwhile nothing is written: the dialog
 * says what changed and goes on from there. A temporary password is in this component's state only, while it shows.
 */
import { useEffect, useId, useRef, useState, type JSX, type SyntheticEvent } from 'react';
import type { TemporaryPassword, User, UsersApi } from '../../api/users';
import type { Token, TokensApi } from '../../api/tokens';
import type { Role } from '../../api/types';
import { formatDate, formatMoment, formatTime } from '../../i18n/format';
import { tk } from '../../i18n/messages.tokens';
import { tu, type UsersMessageId } from '../../i18n/messages.users';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Icon } from '../../kit/Icon';
import { TextField } from '../../kit/TextField';
import { useUnsaved } from '../../state/unsaved';
import { StateEncoding } from '../../theme/stateEncoding';
import {
  Actions,
  Alert,
  RolePicker,
  Shell,
  useChange,
  useCopy,
  useFocusBack,
  useOwn,
  useStay,
} from './dialogParts';
import { TokenList } from './TokenParts';
import { RevokeDialog } from './TokenDialogs';
import { RoleTag, Tile } from './UserParts';
import { asksOwn, boardsOf, editOf, refusalOf, roleName } from './usersModel';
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
  readonly tokens: () => Promise<TokensApi>;
  /** The menu button of somebody's row: the focus goes back there. */
  readonly rowOf: (user: User) => HTMLElement | null;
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
    return (
      <PasswordDialog
        made={made}
        now={p.now()}
        zone={p.timeZone}
        tokens={p.tokens}
        rowOf={p.rowOf}
        onStale={p.onStale}
        onClose={p.onClose}
      />
    );
  }
  if (p.open.kind === 'add' || p.open.kind === 'edit') {
    return <UserForm {...p} was={p.open.kind === 'add' ? null : p.open.user} onMade={setMade} />;
  }
  return <Confirm {...p} kind={p.open.kind} was={p.open.user} onMade={setMade} />;
}

const useUserChange = (p: UserDialogsProps, first: User | null, secret: boolean) =>
  useChange<User>({
    first,
    secret,
    word: (e, was) => refusalOf(e, was, secret),
    onStale: p.onStale,
  });

type MadeProps = UserDialogsProps & { readonly onMade: (m: TemporaryPassword) => void };

/** Add and Edit. The e-mail is fixed once the user exists. */
function UserForm(p: MadeProps & { readonly was: User | null }): JSX.Element {
  const changing = useUserChange(p, p.was, p.was === null);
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
    void run(async (user) => {
      const api = await p.users();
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
            text={(r) => tu(`users.role.${r}`)}
            {...(was?.kept === undefined ? {} : { kept: tu(`users.kept.${was.kept}`) })}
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
  const change = useUserChange(p, p.was, kind === 'reset');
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
    void run(async () => {
      const api = await p.users();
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
  readonly tokens: () => Promise<TokensApi>;
  readonly rowOf: UserDialogsProps['rowOf'];
  readonly onStale: (fatal: boolean) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { user, temporaryPassword, madeTokens } = p.made;
  const [made, setMade] = useState<readonly Token[]>(madeTokens ?? []);
  const copyButton = useRef<HTMLButtonElement>(null);
  const [revoking, setRevoking] = useState<Token | null>(null);
  const text = useRef<HTMLElement>(null);
  // A reload would lose it: the browser asks first.
  useUnsaved(true);
  // The dialog that asked for it is gone, and with it the way back.
  useFocusBack(() => p.rowOf(user));
  const [tried, setTried] = useState(false);
  useStay(true, () => {
    setTried(true);
  });
  const { copied, copy } = useCopy(temporaryPassword, text);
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
        {made.length > 0 && (
          <section className={cx(styles['madeTokens'])}>
            <p className={cx(styles['line'])}>{tk('made.title', { name: user.name })}</p>
            <p className={cx(styles['hint'])}>{tk('made.body')}</p>
            <TokenList
              label={tk('made.title', { name: user.name })}
              tokens={made}
              now={p.now}
              zone={p.zone}
              owners
              onRevoke={setRevoking}
            />
          </section>
        )}
      </div>
      <div className={cx(styles['dialogActions'])}>
        <p role="status" className={cx(styles['copied'])}>
          {copied === 'yes'
            ? tu('users.copied')
            : copied === 'byHand'
              ? tu('users.copyByHand')
              : tried
                ? tu('users.passwordStay')
                : ''}
        </p>
        <Button ref={copyButton} variant="primary" autoFocus onPress={copy}>
          <Icon name={copied === 'yes' ? 'check' : 'copy'} />
          {tu('users.copy')}
        </Button>
        <Button slot="close">{tu('users.done')}</Button>
      </div>
      {revoking !== null && (
        <RevokeDialog
          backTo={copyButton}
          token={revoking}
          now={p.now}
          zone={p.zone}
          revoke={async (id) => (await p.tokens()).revoke(id)}
          onRevoked={(t) => {
            setMade((was) => was.map((x) => (x.id === t.id ? t : x)));
          }}
          onStale={p.onStale}
          onClose={() => {
            setRevoking(null);
          }}
        />
      )}
    </ModalDialog>
  );
}
