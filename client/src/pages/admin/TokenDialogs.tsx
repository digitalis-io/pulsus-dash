/**
 * The dialogs of access tokens (#60 §8): a new one, its text shown once, and revoking.
 *
 * The text of a token is in the state of `NewTokenDialog` from the answer until the dialog closes, and handed to nobody: `onMade` gets the token
 * without it. There is no `useMutation`, whose cache would hold it.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import type { ServiceAccount, Token, TokenMade, TokenNew } from '../../api/tokens';
import type { Role } from '../../api/types';
import { formatDate } from '../../i18n/format';
import { tk } from '../../i18n/messages.tokens';
import { tu } from '../../i18n/messages.users';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { TextField } from '../../kit/TextField';
import { useUnsaved } from '../../state/unsaved';
import { StateEncoding } from '../../theme/stateEncoding';
import {
  Actions,
  Alert,
  RolePicker,
  select,
  Shell,
  useChange,
  useCopy,
  useFocusBack,
  useOwn,
  useStay,
} from './dialogParts';
import { KeyTile, OwnerTile, TokenName, type At } from './TokenParts';
import {
  lifetimeName,
  lifetimes,
  ownerKind,
  revokeRefusal,
  rolesUpTo,
  tokenRefusal,
  usedAt,
} from './tokensModel';
import { RoleTag } from './UserParts';
import { roleName } from './usersModel';
import own from './Tokens.module.css';
import styles from './Users.module.css';

const DAY = 86_400_000;

/** Which service account a dialog is about. */
export function WhichAccount({ account }: { readonly account: ServiceAccount }): JSX.Element {
  return (
    <div className={cx(styles['who'])}>
      <KeyTile role={account.role} />
      <span className={cx(styles['person'])}>
        <span className={cx(styles['name'])}>{account.name}</span>
      </span>
      <RoleTag role={account.role} />
    </div>
  );
}

export interface NewTokenProps extends At {
  /** The service account that it is for; null for the person themselves. */
  readonly account: ServiceAccount | null;
  /** The owner's role now: no token can have a higher one. */
  readonly role: Role;
  /** The lifetimes as the server says them (`TokenList`). */
  readonly defaultDays: number;
  readonly maxDays: number;
  readonly make: (token: TokenNew) => Promise<TokenMade>;
  /** Without the text. */
  readonly onMade: (token: Token) => void;
  readonly onStale: (fatal: boolean) => void;
  readonly onClose: () => void;
}

/** Whether the dialog may close now; a part that asks first does so when it is called. */
type MayClose = RefObject<() => boolean>;

/** One dialog from the form to the text, so that the focus returns to where it came from. */
export function NewTokenDialog(p: NewTokenProps): JSX.Element {
  const [made, setMade] = useState<TokenMade | null>(null);
  const mayCloseRef = useRef((): boolean => true);
  return (
    <ModalDialog
      title={tk(made === null ? 'new.title' : 'once.title')}
      icon="key"
      isOpen
      onCloseRequest={() => mayCloseRef.current()}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      {made === null ? (
        <NewTokenForm {...p} mayCloseRef={mayCloseRef} onText={setMade} />
      ) : (
        <Once made={made} now={p.now} zone={p.zone} mayCloseRef={mayCloseRef} onClose={p.onClose} />
      )}
    </ModalDialog>
  );
}

function NewTokenForm(
  p: NewTokenProps & { readonly mayCloseRef: MayClose; readonly onText: (made: TokenMade) => void },
) {
  const { account } = p;
  const change = useChange<never>({
    first: null,
    secret: true,
    word: tokenRefusal,
    onStale: p.onStale,
  });
  const { busy, refusal, setRefusal } = change;
  const { mayCloseRef } = p;
  useEffect(() => {
    // The answer has the text.
    mayCloseRef.current = () => !busy;
  }, [mayCloseRef, busy]);
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState<Role>('viewer');
  const [days, setDays] = useState(Math.min(p.defaultDays, p.maxDays));
  const asked = useOwn(true, change, { warning: null, hint: tk('new.own') });
  const form = useRef<HTMLFormElement>(null);
  useUnsaved(name !== '');
  // The owner may have got a lower role since the dialog opened.
  const roles = rolesUpTo(p.role);
  const role = roles.includes(chosen) ? chosen : p.role;
  const wrongName = refusal?.at === 'name' ? refusal.text : null;
  useEffect(() => {
    if (wrongName !== null) {
      form.current?.querySelector<HTMLInputElement>('[name="name"]')?.focus();
    }
  }, [wrongName, refusal]);
  const send = (): void => {
    if (name.trim() === '') {
      setRefusal({ at: 'name', text: tk('error.tokenName') });
      return;
    }
    if (asked.missing()) return;
    void change.run(async () => {
      const made = await p.make({
        name: name.trim(),
        role,
        expiresInDays: days,
        password: asked.password ?? '',
      });
      p.onMade(made.token);
      p.onText(made);
    });
  };
  return (
    <>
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
          {account === null ? (
            <p className={cx(styles['line'])}>{tk('new.mine')}</p>
          ) : (
            <WhichAccount account={account} />
          )}
          <TextField
            label={tu('users.name')}
            name="name"
            autoComplete="off"
            autoFocus
            isReadOnly={busy}
            value={name}
            onChange={(v) => {
              setName(v);
              setRefusal(null);
            }}
            error={wrongName}
            description={tk('new.nameHint')}
          />
          <RolePicker
            value={role}
            onChange={(r) => {
              setChosen(r);
              setRefusal(null);
            }}
            text={(r) => tk(`role.${r}`)}
            roles={roles}
            isReadOnly={busy}
            {...(p.role === 'admin'
              ? {}
              : {
                  note:
                    account === null
                      ? tk('new.ownRole', { role: roleName(p.role) })
                      : tk('new.ownerRole', { role: roleName(p.role) }),
                })}
          />
          <div className={cx(styles['withHint'])}>
            <span className={cx(styles['label'])} aria-hidden="true">
              {tk('new.expiry')}
            </span>
            <span className={cx(own['choice'])}>
              <SegmentedControl
                label={tk('new.expiry')}
                options={lifetimes(p.defaultDays, p.maxDays).map((d) => ({
                  id: String(d),
                  label: lifetimeName(d),
                }))}
                value={String(days)}
                onChange={(d) => {
                  setDays(Number(d));
                  setRefusal(null);
                }}
                isDisabled={busy}
              />
            </span>
            <p className={cx(styles['hint'])}>
              {tk('new.until', { day: formatDate(p.now + days * DAY, p.zone) })}
            </p>
          </div>
          {asked.field}
        </div>
        <Alert refusal={refusal} />
        <Actions busy={busy} confirm={tk('new.confirm')} />
      </form>
      {asked.form(send)}
    </>
  );
}

/** The button that has the focus from the moment it is there: what had it before is gone in the same step, and Escape must not get lost between. */
function First(p: { readonly onPress: () => void; readonly children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    ref.current?.focus();
  }, []);
  return <Button ref={ref} variant="primary" {...p} />;
}

/** The text, this once. Every way out asks first, until it has been copied. */
function Once(
  p: At & {
    readonly made: TokenMade;
    readonly mayCloseRef: MayClose;
    readonly onClose: () => void;
  },
): JSX.Element {
  const { token, secret } = p.made;
  const text = useRef<HTMLElement>(null);
  const id = useRef<HTMLElement>(null);
  const ownerId = token.owner.id ?? '';
  const [asks, setAsks] = useState(false);
  /** What the clipboard got last from here, as far as the page knows. */
  const [clip, setClip] = useState<'token' | 'id' | 'other' | null>(null);
  /** The token was in it once, so it may be where it belongs. */
  const [once, setOnce] = useState(false);
  const [byHand, setByHand] = useState(false);
  const got = (what: 'token' | 'id' | 'other'): void => {
    setClip(what);
    setByHand(false);
    if (what === 'token') {
      setOnce(true);
      setAsks(false);
    }
  };
  const { copy } = useCopy(secret, text, (c) => {
    if (c === 'yes') got('token');
    else setByHand(true);
  });
  const { copy: copyId } = useCopy(ownerId, id, (c) => {
    if (c === 'yes') got('id');
    else setByHand(true);
  });
  const hold = clip !== 'token';
  // A reload would lose it: the browser asks first.
  useUnsaved(hold);
  const ask = (): void => {
    setAsks(true);
  };
  useStay(hold, ask);
  const { mayCloseRef } = p;
  useEffect(() => {
    mayCloseRef.current = () => {
      if (hold) setAsks(true);
      return !hold;
    };
  }, [mayCloseRef, hold]);
  useEffect(() => {
    select(text.current);
  }, []);
  const known = secret.length - token.last4.length;
  const prefix = secret.lastIndexOf('_') + 1;
  // Copied by hand, from the selection: it counts when that is the whole token. Anything else takes its place in the clipboard.
  useEffect(() => {
    const onCopy = (): void => {
      const what = getSelection()?.toString().trim() ?? '';
      if (what !== '') got(what === secret ? 'token' : what === ownerId ? 'id' : 'other');
    };
    document.addEventListener('copy', onCopy);
    return () => {
      document.removeEventListener('copy', onCopy);
    };
  }, [secret, ownerId]);
  const status = byHand
    ? tu('users.copyByHand')
    : clip === 'token'
      ? tk('once.copied')
      : clip === 'id'
        ? tk(once ? 'once.idInstead' : 'once.idCopied')
        : '';
  return (
    <>
      <div className={cx(styles['fields'])}>
        <p className={cx(styles['line'])}>
          {token.owner.kind === 'user'
            ? tk('once.mine', { token: token.name })
            : tk('once.for', { token: token.name, owner: token.owner.name })}
        </p>
        <div className={cx(styles['secret'], own['secret'])}>
          <code
            ref={text}
            translate="no"
            aria-label={tk('once.label', { name: token.name })}
            className={cx(own['secretText'])}
          >
            {/* The parts stand together: a copy has no gaps. */}
            <span className={cx(styles['muted'])}>{secret.slice(0, prefix)}</span>
            {secret.slice(prefix, known)}
            <span className={cx(own['tail'])}>{secret.slice(known)}</span>
          </code>
        </div>
        <p className={cx(styles['hint'])}>
          {tk('once.hint', { day: formatDate(Date.parse(token.expiresAt), p.zone) })}
        </p>
        <div className={cx(styles['withHint'])}>
          <p className={cx(styles['hint'])}>{tk('once.id')}</p>
          <span className={cx(own['id'])}>
            <code ref={id} translate="no" aria-label={tk('once.idLabel')}>
              {ownerId}
            </code>
            <IconButton icon="copy" aria-label={tk('once.copyId')} onPress={copyId} />
          </span>
        </div>
      </div>
      {asks && hold ? (
        <>
          <p role="alert" className={cx(styles['error'], StateEncoding.watch.className)}>
            <span aria-hidden="true">{StateEncoding.watch.glyph}</span>
            <span>{tk(once ? 'once.askAgain' : 'once.ask')}</span>
          </p>
          <div className={cx(styles['dialogActions'])}>
            <First
              onPress={() => {
                setAsks(false);
                select(text.current);
              }}
            >
              {tk('once.back')}
            </First>
            <Button onPress={p.onClose}>{tk('once.leave')}</Button>
          </div>
        </>
      ) : (
        <div className={cx(styles['dialogActions'])}>
          <p role="status" className={cx(styles['copied'])}>
            {status}
          </p>
          <First onPress={copy}>
            <Icon name={clip === 'token' ? 'check' : 'copy'} />
            {tk('once.copy')}
          </First>
          <Button slot="close">{tu('users.done')}</Button>
        </div>
      )}
    </>
  );
}

/** Asks before a token ends, and says whether something still uses it. */
export function RevokeDialog(
  p: At & {
    readonly token: Token;
    readonly revoke: (id: string) => Promise<void>;
    /** The token as it is afterwards. */
    readonly onRevoked: (t: Token) => void;
    /** Gets the focus when the button that led here is gone with the token's end. */
    readonly backTo: RefObject<HTMLElement | null>;
    readonly onStale: (fatal: boolean) => void;
    readonly onClose: () => void;
  },
): JSX.Element {
  const { token, backTo } = p;
  useFocusBack(() => backTo.current);
  const { busy, refusal, run } = useChange<never>({
    first: null,
    secret: false,
    word: revokeRefusal,
    onStale: p.onStale,
  });
  const { lastUsedAt, lastUsedIp } = token;
  const time = lastUsedAt === undefined ? '' : usedAt(lastUsedAt, p.now, p.zone);
  return (
    <Shell title={tk('revoke.title')} icon="x" busy={busy} onClose={p.onClose}>
      <form
        className={cx(styles['question'])}
        onSubmit={(e: SyntheticEvent) => {
          e.preventDefault();
          void run(async () => {
            await p.revoke(token.id);
            p.onRevoked({
              ...token,
              state: 'revoked',
              revokedAt: new Date(p.now).toISOString(),
            });
            p.onClose();
          });
        }}
      >
        <div className={cx(styles['who'])}>
          <OwnerTile token={token} />
          <TokenName token={token} />
          <span className={cx(own['owner'])}>
            <span>{token.owner.name}</span>
            <span className={cx(styles['muted'])}>{ownerKind(token)}</span>
          </span>
        </div>
        <p className={cx(styles['line'])}>
          {lastUsedAt === undefined
            ? tk('revoke.never')
            : lastUsedIp === undefined
              ? tk('revoke.used', { time })
              : tk('revoke.usedFrom', { time, ip: lastUsedIp })}
        </p>
        <p className={cx(styles['line'])}>{tk('revoke.body')}</p>
        <Alert refusal={refusal} />
        <Actions busy={busy} confirm={tk('revoke.confirm')} />
      </form>
    </Shell>
  );
}
