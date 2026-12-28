/**
 * The dialogs of service accounts (#60 §8): add, edit, disable, enable. As with the users, a change of an account that somebody else changed
 * meanwhile writes nothing: the dialog says what changed and goes on from there. A name that is taken leads to the account that has it.
 */
import { useEffect, useRef, useState, type JSX, type SyntheticEvent } from 'react';
import type { ServiceAccount, Token, TokensApi } from '../../api/tokens';
import type { Role } from '../../api/types';
import { tk } from '../../i18n/messages.tokens';
import { tu } from '../../i18n/messages.users';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { TextField } from '../../kit/TextField';
import { useUnsaved } from '../../state/unsaved';
import { Actions, Alert, RolePicker, Shell, useChange, useOwn } from './dialogParts';
import { WhichAccount } from './TokenDialogs';
import {
  accountEdit,
  accountRefusal,
  doesMore,
  tokensOf,
  type AccountRefusal,
} from './tokensModel';
import { roleName } from './usersModel';
import styles from './Users.module.css';

export type AccountDialog =
  | { readonly kind: 'add' }
  | { readonly kind: 'edit' | 'disable' | 'enable'; readonly account: ServiceAccount };

export interface AccountDialogsProps {
  readonly open: AccountDialog;
  readonly tokens: () => Promise<TokensApi>;
  /** Of the account that the dialog is about: whether a change lets a live one do more. */
  readonly held: readonly Token[];
  readonly onChanged: (account: ServiceAccount, said: string, added?: boolean) => void;
  /** The account that has the name somebody wanted. */
  readonly onOther: (account: ServiceAccount) => void;
  readonly onStale: (fatal: boolean) => void;
  readonly onClose: () => void;
}

export function AccountDialogs(p: AccountDialogsProps): JSX.Element {
  const { open } = p;
  if (open.kind === 'add' || open.kind === 'edit') {
    return <AccountForm {...p} first={open.kind === 'add' ? null : open.account} />;
  }
  return (
    <Switch key={open.account.id} {...p} first={open.account} enable={open.kind === 'enable'} />
  );
}

const useAccountChange = (p: AccountDialogsProps, first: ServiceAccount | null) =>
  useChange<ServiceAccount, AccountRefusal>({
    first,
    secret: false,
    word: accountRefusal,
    onStale: p.onStale,
  });

function AccountForm(p: AccountDialogsProps & { readonly first: ServiceAccount | null }) {
  const change = useAccountChange(p, p.first);
  const { was, busy, refusal, setRefusal } = change;
  const [name, setName] = useState(was?.name ?? '');
  const [role, setRole] = useState<Role>(was?.role ?? 'viewer');
  const edit = was === null ? {} : accountEdit(was, name, role);
  const dirty = was === null ? name !== '' : Object.keys(edit).length > 0;
  useUnsaved(dirty);
  // A new one has no token, so it is no access yet.
  const asks = was !== null && doesMore(p.held, was, { active: was.active, role });
  const own = useOwn(asks, change, { warning: null });
  // What somebody else changed shows here at once, unless this person had changed it too.
  const [base, setBase] = useState(was);
  if (was !== null && base !== null && was !== base) {
    if (name === base.name) setName(was.name);
    if (role === base.role) setRole(was.role);
    setBase(was);
  }
  const form = useRef<HTMLFormElement>(null);
  const wrongName = refusal?.at === 'name' ? refusal.text : null;
  const other = refusal !== null && 'other' in refusal ? refusal.other : undefined;
  useEffect(() => {
    if (wrongName !== null) form.current?.querySelector('input')?.focus();
  }, [wrongName, refusal]);
  const send = (): void => {
    if (name.trim() === '') {
      setRefusal({ at: 'name', text: tk('error.accountName') });
      return;
    }
    if (was !== null && !dirty) {
      p.onClose();
      return;
    }
    if (own.missing()) return;
    const proof = own.password === undefined ? {} : { password: own.password };
    void change.run(async (now) => {
      const api = await p.tokens();
      if (now === null) {
        const made = await api.addAccount(name.trim(), role);
        p.onChanged(made, tk('said.accountAdded', { name: made.name }), true);
      } else {
        const after = await api.editAccount(now.id, now.etag, { ...edit, ...proof });
        p.onChanged(after, tk('said.accountSaved', { name: after.name }));
      }
      p.onClose();
    });
  };
  return (
    <Shell
      title={tk(was === null ? 'account.addTitle' : 'account.editTitle')}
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
          {was !== null && <WhichAccount account={was} />}
          <div className={cx(styles['withHint'])}>
            <TextField
              label={tu('users.name')}
              name="name"
              autoComplete="off"
              spellCheck="false"
              autoFocus
              isReadOnly={busy}
              value={name}
              onChange={(v) => {
                setName(v);
                setRefusal(null);
              }}
              error={wrongName}
              description={tk('account.nameHint')}
            />
            {other !== undefined && (
              <span>
                <Button
                  onPress={() => {
                    p.onOther(other);
                  }}
                >
                  {tk(other.active ? 'account.openIt' : 'account.enableIt')}
                </Button>
              </span>
            )}
          </div>
          <RolePicker
            value={role}
            onChange={(r) => {
              setRole(r);
              setRefusal(null);
            }}
            text={(r) => tk(`role.${r}`)}
            isReadOnly={busy}
          />
          {was !== null && role !== was.role && (
            <p className={cx(styles['hint'])}>{tk('account.follow')}</p>
          )}
          {own.field}
        </div>
        <Alert refusal={refusal} />
        <Actions
          busy={busy}
          confirm={was === null ? tk('account.addConfirm') : tu('users.save')}
          isDisabled={was !== null && !dirty}
        />
      </form>
      {own.form(send)}
    </Shell>
  );
}

/** Disable and enable. */
function Switch(
  p: AccountDialogsProps & { readonly first: ServiceAccount; readonly enable: boolean },
) {
  const { enable } = p;
  const change = useAccountChange(p, p.first);
  const { busy, refusal } = change;
  const was = change.was ?? p.first;
  const live = p.held.filter((t) => t.state === 'live');
  const asks = doesMore(p.held, was, { role: was.role, active: enable });
  const own = useOwn(asks, change, { warning: null, first: true });
  const send = (): void => {
    if (own.missing()) return;
    const proof = own.password === undefined ? {} : { password: own.password };
    void change.run(async () => {
      const api = await p.tokens();
      const after = await api.editAccount(was.id, was.etag, { active: enable, ...proof });
      const said = enable ? 'said.accountEnabled' : 'said.accountDisabled';
      p.onChanged(after, tk(said, { name: after.name }));
      p.onClose();
    });
  };
  return (
    <Shell
      title={tk(enable ? 'account.enableTitle' : 'account.disableTitle')}
      icon={enable ? 'play' : 'pause'}
      busy={busy}
      onClose={p.onClose}
    >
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
          <WhichAccount account={was} />
          {!enable && live.length > 0 && (
            <p className={cx(styles['line'])}>
              {tk('account.disableTokens', { tokens: tokensOf(live.length) })}
            </p>
          )}
          <p className={cx(styles['line'])}>
            {tk(enable ? 'account.enableBody' : 'account.disableBody', {
              name: was.name,
              role: roleName(was.role),
            })}
          </p>
          {own.field}
        </div>
        <Alert refusal={refusal} />
        <Actions
          busy={busy}
          confirm={tk(enable ? 'account.enableConfirm' : 'account.disableConfirm')}
        />
      </form>
      {own.form(send)}
    </Shell>
  );
}
