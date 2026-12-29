/**
 * Change password (#60): the current one, and the new one twice. Afterwards the user's other sessions
 * have ended and this browser has a new one; their access tokens go on, which it says. What is typed is in the fields and
 * the request only.
 */
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { LOCAL_USER, USER_HEADER } from '../api/sessionGate';
import { chunkLoader } from '../app/chunkLoader';
import { sessionGate } from '../app/sessionEnd';
import { useChunk } from '../app/useChunk';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { ModalDialog } from '../kit/Dialog';
import { TextField } from '../kit/TextField';
import { t } from '../i18n/t';
import { changePassword, type Answer } from '../signin/answers';
import { say, text, weak } from '../signin/text';
import { StateEncoding } from '../theme/stateEncoding';
import styles from './ChangePasswordDialog.module.css';

const tokensLoader = chunkLoader(() => import('./AccessTokensDialog'));

/** They work without the password, so somebody who knew it may have made one: how many go on and the way to them, then the dialog itself. */
function OwnTokens(p: { readonly onShow: () => void } | { readonly onClose: () => void }) {
  const chunk = useChunk(tokensLoader);
  if (chunk.kind !== 'ready') return null;
  const { AccessTokensDialog, TokensGoOn } = chunk.value;
  return 'onShow' in p ? <TokensGoOn {...p} /> : <AccessTokensDialog {...p} />;
}

type At = 'current' | 'own' | 'again' | 'form';

/** What a refusal says, and at which field. */
function refusal(a: Answer): { readonly at: At; readonly text: string } {
  switch (a.kind) {
    case 'current':
      return { at: 'current', text: text.currentWrong };
    case 'weak':
      return { at: 'own', text: weak[a.rule] ?? text.rules };
    case 'wait': {
      const [n, unit] =
        a.seconds > 90 ? [Math.ceil(a.seconds / 60), text.minutes] : [a.seconds, text.seconds];
      return { at: 'form', text: say(text[a.why], { time: say(unit, { n: String(n) }) }) };
    }
    case 'proxies':
    case 'origin':
      return { at: 'form', text: text[a.kind] };
    default:
      return { at: 'form', text: text.away };
  }
}

export function ChangePasswordDialog({
  email,
  onClose,
}: {
  readonly email: string;
  readonly onClose: () => void;
}) {
  const [values, setValues] = useState({ current: '', own: '', again: '' });
  const [wrong, setWrong] = useState<{ readonly at: At; readonly text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [tokens, setTokens] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const refuse = (at: At, why: string): void => {
    setWrong({ at, text: why });
    form.current?.querySelector<HTMLInputElement>(`[name="${at}"]`)?.focus();
  };
  const send = async (): Promise<void> => {
    if (busy) return;
    if (values.current === '') {
      refuse('current', text.noPassword);
      return;
    }
    if (values.own !== values.again) {
      refuse('again', text.differ);
      return;
    }
    setBusy(true);
    setWrong(null);
    const a = await changePassword(values.current, values.own, {
      [USER_HEADER]: sessionGate.user() ?? LOCAL_USER,
    });
    setBusy(false);
    if (a.kind === 'ok') {
      setValues({ current: '', own: '', again: '' });
      setDone(true);
      return;
    }
    if (a.kind === 'ended') {
      // As any other call of the page; nothing typed stays beneath the cover.
      setValues({ current: '', own: '', again: '' });
      sessionGate.shut(a.why);
      return;
    }
    const r = refusal(a);
    refuse(r.at, r.text);
  };
  const doneRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);
  const field = (name: 'current' | 'own' | 'again', label: string, complete: string) => (
    <TextField
      label={label}
      name={name}
      type="password"
      autoComplete={complete}
      isReadOnly={busy}
      value={values[name]}
      onChange={(v) => {
        setValues((x) => ({ ...x, [name]: v }));
        setWrong(null);
      }}
      error={wrong?.at === name ? wrong.text : null}
    />
  );
  if (done && tokens) return <OwnTokens onClose={onClose} />;
  return (
    <ModalDialog
      title={t(done ? 'user.passwordChanged' : 'user.changeTitle')}
      icon="lock"
      isOpen
      onOpenChange={onClose}
    >
      {done ? (
        <>
          <p ref={doneRef} tabIndex={-1} className={cx(styles['line'])}>
            {text.changedOut}
          </p>
          <OwnTokens
            onShow={() => {
              setTokens(true);
            }}
          />
          <div className={cx(styles['actions'])}>
            <Button variant="primary" slot="close">
              {text.done}
            </Button>
          </div>
        </>
      ) : (
        <form
          ref={form}
          className={cx(styles['form'])}
          noValidate
          onSubmit={(e: SyntheticEvent) => {
            e.preventDefault();
            void send();
          }}
        >
          {/* For password managers: whose password this is. */}
          <input type="text" autoComplete="username" value={email} readOnly hidden />
          {field('current', text.current, 'current-password')}
          {field('own', text.own, 'new-password')}
          <p className={cx(styles['hint'])}>{text.rules}</p>
          {field('again', text.again, 'new-password')}
          <p role="alert" className={cx(styles['error'], StateEncoding.failing.className)}>
            {wrong?.at === 'form' ? `${StateEncoding.failing.glyph} ${wrong.text}` : ''}
          </p>
          <div className={cx(styles['actions'])}>
            <Button slot="close">{text.cancel}</Button>
            <Button variant="primary" type="submit" isPending={busy}>
              {text.change}
            </Button>
          </div>
        </form>
      )}
    </ModalDialog>
  );
}
