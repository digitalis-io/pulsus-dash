/**
 * A secret setting (#763 §4.3, ALR-062): a saved one shows only that it is set, with its last 4
 * characters when the server gives them, and can be kept, replaced or (when optional) removed. A
 * typed one is a password input whose text can be shown while it is typed.
 */
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { needed, NO_SECRET, savedStatus, typed } from '../../../alerts/contacts/secret';
import type { SecretDraft, SecretStatus } from '../../../alerts/contacts/secret';
import { tc } from '../../../alerts/contacts/t';
import { formatDate } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { IconButton } from '../../../kit/IconButton';
import { TextField } from '../../../kit/TextField';
import { useTimeContext } from '../../../state/useTimeContext';
import styles from './Contacts.module.css';

/** "Saved, ends 3f9a · Set 1 Dec 2026", or that this page's last save replaced it. */
export function SavedText(p: {
  readonly status: SecretStatus;
  readonly was: SecretStatus | null;
}): JSX.Element {
  const { timeZone } = useTimeContext();
  const { last4, rotated_at: at } = p.status;
  const replaced = p.was?.rotated_at !== undefined && p.was.rotated_at !== at;
  const set =
    at === undefined
      ? ''
      : tc('contacts.secret.set', { date: formatDate(Date.parse(at), timeZone) });
  return (
    <>
      <span className={cx(styles['dots'])} aria-hidden="true">
        ••••
      </span>
      <span>
        {last4 === undefined
          ? tc('contacts.secret.saved')
          : tc('contacts.secret.savedEnds', { last4 })}
      </span>
      <span className={cx(styles['hint'])}>{replaced ? tc('contacts.secret.justNow') : set}</span>
    </>
  );
}

export function SecretField(p: {
  readonly label: string;
  readonly value: SecretDraft;
  readonly onChange: (s: SecretDraft) => void;
  readonly error: string | null;
  readonly readOnly: boolean;
  /** The status before this page's last save. */
  readonly was: SecretStatus | null;
  readonly trim?: boolean;
}): JSX.Element {
  const { label, value } = p;
  const id = useId();
  const [shown, setShown] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  /** Replace and Keep swap the control under the focus: it moves to the one that takes over. */
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    (value.op === 'keep' ? replace : input).current?.focus();
  }, [value.op]);
  const status = savedStatus(value);

  if (value.op === 'keep') {
    return (
      <div className={cx(styles['secret'])}>
        <span className={cx(styles['fieldLabel'])}>{label}</span>
        <div className={cx(styles['saved'])}>
          <SavedText status={value.status} was={p.was} />
          <span className={cx(styles['spacer'])} />
          {!p.readOnly && (
            <Button
              ref={replace}
              variant="ghost"
              className={cx(styles['quiet'])}
              aria-label={tc('contacts.secret.replaceLabel', { label })}
              {...(p.error === null ? {} : { 'aria-describedby': id })}
              onPress={() => {
                moved.current = true;
                setShown(false);
                p.onChange(needed(value.status));
              }}
            >
              {tc('contacts.secret.replace')}
            </Button>
          )}
        </div>
        {p.error !== null && (
          <p id={id} className={cx(styles['fieldError'])}>
            {p.error}
          </p>
        )}
      </div>
    );
  }
  if (p.readOnly) {
    return (
      <div className={cx(styles['secret'])}>
        <span className={cx(styles['fieldLabel'])}>{label}</span>
        <div className={cx(styles['saved'])}>—</div>
      </div>
    );
  }
  return (
    <div className={cx(styles['secret'])}>
      <div className={cx(styles['secretInput'])}>
        <TextField
          label={label}
          inputRef={input}
          type={shown ? 'text' : 'password'}
          autoComplete="new-password"
          spellCheck="false"
          mono
          value={value.op === 'set' ? value.value : ''}
          onChange={(v) => {
            p.onChange(
              typed(value.op === 'set' ? value : NO_SECRET, p.trim === true ? v.trim() : v),
            );
          }}
          error={p.error}
        />
        <IconButton
          icon="eye"
          className={cx(styles['reveal'], shown && styles['revealed'])}
          aria-label={tc(shown ? 'contacts.secret.hide' : 'contacts.secret.show', { label })}
          onPress={() => {
            setShown(!shown);
          }}
        />
      </div>
      {status !== null && (
        <Button
          variant="ghost"
          className={cx(styles['quiet'])}
          aria-label={tc('contacts.secret.keepLabel', { label })}
          onPress={() => {
            moved.current = true;
            p.onChange({ op: 'keep', status });
          }}
        >
          {tc('contacts.secret.keep')}
        </Button>
      )}
    </div>
  );
}
