/**
 * One field of an integration's form (#763 §3.4), by its type: a kind adds fields in the registry
 * and none here. `data-field` is what the error summary focuses.
 */
import { useId, type JSX } from 'react';
import type { ContactError } from '../../../alerts/contacts/errors';
import {
  randomId,
  nameMember,
  renameHeader,
  savedHeaders,
  sameValue,
  secretAt,
  type FieldDef,
  type Form,
  type FormValue,
  type HeaderRow,
  type Json,
} from '../../../alerts/contacts/form';
import { hintOf, newHeader } from '../../../alerts/contacts/kinds';
import { needed, savedStatus, typed, type SecretDraft } from '../../../alerts/contacts/secret';
import { tc } from '../../../alerts/contacts/t';
import { Button } from '../../../kit/Button';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { IconButton } from '../../../kit/IconButton';
import { Select } from '../../../kit/Select';
import { TextArea } from '../../../kit/TextArea';
import { TextField } from '../../../kit/TextField';
import { CheckField } from './CheckField';
import styles from './Contacts.module.css';
import { SavedText, SecretField } from './SecretField';

export interface FieldProps {
  readonly uid: string;
  readonly def: FieldDef;
  readonly form: Form;
  /** The form as saved, and the settings it was read from (null: new). */
  readonly savedForm: Form;
  readonly settings: Json | null;
  /** The form before this page's last save. */
  readonly beforeForm: Form | null;
  readonly errors: readonly ContactError[];
  readonly readOnly: boolean;
  /** The kind's name. */
  readonly name: string;
  readonly labelOf: (pointer: string) => string;
  readonly onChange: (values: Readonly<Record<string, FormValue>>, field: string) => void;
}

const FULL = new Set(['addresses', 'list', 'pem', 'certificate', 'headers', 'details', 'switch']);
const MAX_ROWS = 20;

/** The first error of a field, or of `rest` below it. */
function errorOf(errors: readonly ContactError[], field: string, rest = ''): string | null {
  const hit = errors.find(
    (e) => e.field === field && (rest === '' || e.rest === rest || e.rest === ''),
  );
  return hit?.text ?? null;
}

/** The named rows of a `headers` or `details` field; only a header can be a secret. */
function Rows(p: FieldProps): JSX.Element {
  const { pointer } = p.def;
  const member = nameMember(p.def);
  const plain = member === 'key';
  const words = p.def.rows?.words ?? (plain ? 'contacts.detail' : 'contacts.header');
  const rows = p.form[pointer] as readonly HeaderRow[];
  const names = savedHeaders(p.settings);
  const set = (next: readonly HeaderRow[]): void => {
    p.onChange({ [pointer]: next }, pointer);
  };
  const put = (i: number, row: HeaderRow): void => {
    set(rows.map((r, at) => (at === i ? row : r)));
  };
  const whole = p.errors.find((e) => e.field === pointer && e.rest === '')?.text;
  const at = (i: number, member: string): string | null =>
    p.errors.find((e) => e.field === pointer && e.rest === `/${String(i)}/${member}`)?.text ?? null;
  return (
    <div className={cx(styles['headers'])}>
      <span className={cx(styles['fieldLabel'])}>{tc(p.def.label)}</span>
      {rows.map((r, i) => {
        const n = i + 1;
        const value = tc(`${words}.value`, { n });
        return (
          <div key={r.id} className={cx(styles['headerRow'])}>
            <div data-field={`${p.uid}|${pointer}/${String(i)}/${member}`}>
              <TextField
                label={tc(`${words}.name`, { n })}
                mono
                autoComplete="off"
                isReadOnly={p.readOnly}
                value={r.name}
                onChange={(name) => {
                  put(i, plain ? { ...r, name } : renameHeader(r, name, names));
                }}
                error={at(i, member)}
              />
            </div>
            <div
              data-field={`${p.uid}|${pointer}/${String(i)}/${r.secret ? 'secretValue' : 'value'}`}
            >
              {r.secret ? (
                <SecretField
                  label={value}
                  value={r.slot}
                  onChange={(slot) => {
                    put(i, { ...r, slot });
                  }}
                  error={at(i, 'secretValue')}
                  readOnly={p.readOnly}
                  was={null}
                />
              ) : (
                <TextField
                  label={value}
                  mono
                  autoComplete="off"
                  isReadOnly={p.readOnly}
                  value={r.value}
                  onChange={(v) => {
                    put(i, { ...r, value: v });
                  }}
                  error={at(i, 'value')}
                />
              )}
            </div>
            {!p.readOnly && (
              <span className={cx(styles['headerActions'])}>
                {!plain && (
                  <Checkbox
                    isSelected={r.secret}
                    onChange={(secret) => {
                      put(i, renameHeader({ ...r, secret }, r.name, names));
                    }}
                  >
                    {tc('contacts.header.secret')}
                  </Checkbox>
                )}
                <IconButton
                  icon="trash-2"
                  aria-label={tc(`${words}.remove`, { n })}
                  onPress={() => {
                    set(rows.filter((_, x) => x !== i));
                  }}
                />
              </span>
            )}
          </div>
        );
      })}
      {whole !== undefined && <p className={cx(styles['fieldError'])}>{whole}</p>}
      {!p.readOnly && rows.length < MAX_ROWS && (
        <Button
          variant="ghost"
          className={cx(styles['quiet'])}
          onPress={() => {
            set([...rows, newHeader(randomId(8))]);
          }}
        >
          <Icon name="plus" />
          {tc(`${words}.add`)}
        </Button>
      )}
    </div>
  );
}

/** The client certificate and its key: two PEM secrets kept, replaced and removed as one. */
function Certificate(p: FieldProps): JSX.Element {
  const { pointer, pair = '' } = p.def;
  const id = useId();
  const label = tc(p.def.label);
  const cert = secretAt(p.form, pointer);
  const key = secretAt(p.form, pair);
  const both = (f: (s: SecretDraft) => SecretDraft): void => {
    p.onChange({ [pointer]: f(cert), [pair]: f(key) }, pointer);
  };
  const status = savedStatus(cert);
  const keep = (s: SecretDraft): SecretDraft => {
    const st = savedStatus(s);
    return st === null ? s : { op: 'keep', status: st };
  };
  if (cert.op === 'keep' || cert.op === 'clear') {
    const gone = cert.op === 'clear';
    const error = errorOf(p.errors, pointer) ?? errorOf(p.errors, pair);
    const described = error === null ? {} : { 'aria-describedby': id };
    return (
      <div className={cx(styles['secret'])} data-field={`${p.uid}|${pointer}`}>
        <span className={cx(styles['fieldLabel'])}>{label}</span>
        <div className={cx(styles['saved'])} data-field={`${p.uid}|${pair}`}>
          {gone ? (
            <span>{tc('contacts.secret.removed')}</span>
          ) : (
            <SavedText
              status={cert.status}
              was={p.beforeForm === null ? null : savedStatus(secretAt(p.beforeForm, pointer))}
            />
          )}
          <span className={cx(styles['spacer'])} />
          {!p.readOnly && gone && (
            <Button
              variant="ghost"
              className={cx(styles['quiet'])}
              aria-label={tc('contacts.secret.undoLabel', { label })}
              {...described}
              onPress={() => {
                both(keep);
              }}
            >
              {tc('contacts.secret.undo')}
            </Button>
          )}
          {!p.readOnly && !gone && (
            <>
              <Button
                variant="ghost"
                className={cx(styles['quiet'])}
                aria-label={tc('contacts.secret.replaceLabel', { label })}
                {...described}
                onPress={() => {
                  both((s) => needed(savedStatus(s)));
                }}
              >
                {tc('contacts.secret.replace')}
              </Button>
              <Button
                variant="ghost"
                className={cx(styles['quiet'])}
                aria-label={tc('contacts.secret.removeLabel', { label })}
                onPress={() => {
                  both((s) => (s.op === 'keep' ? { op: 'clear', status: s.status } : s));
                }}
              >
                {tc('contacts.secret.remove')}
              </Button>
            </>
          )}
        </div>
        {error !== null && (
          <p id={id} className={cx(styles['fieldError'])}>
            {error}
          </p>
        )}
      </div>
    );
  }
  const area = (field: string, name: string, s: SecretDraft): JSX.Element => (
    <div data-field={`${p.uid}|${field}`}>
      <TextArea
        label={name}
        mono
        rows={3}
        autoComplete="off"
        spellCheck="false"
        isReadOnly={p.readOnly}
        value={s.op === 'set' ? s.value : ''}
        onChange={(v) => {
          p.onChange({ [field]: typed(s, v) }, field);
        }}
        error={errorOf(p.errors, field)}
      />
    </div>
  );
  return (
    <div className={cx(styles['certificate'])}>
      <span className={cx(styles['fieldLabel'])}>{label}</span>
      <div className={cx(styles['fields'])}>
        {area(pointer, tc('contacts.field.certificatePem'), cert)}
        {area(pair, tc('contacts.field.keyPem'), key)}
      </div>
      {status !== null && (
        <Button
          variant="ghost"
          className={cx(styles['quiet'])}
          aria-label={tc('contacts.secret.keepLabel', { label })}
          onPress={() => {
            both(keep);
          }}
        >
          {tc('contacts.secret.keep')}
        </Button>
      )}
      {status === null && cert.op === 'set' && cert.status !== null && (
        // The saved pair is gone (a rebase): it is typed again or left out.
        <Button
          variant="ghost"
          className={cx(styles['quiet'])}
          aria-label={tc('contacts.secret.removeLabel', { label })}
          onPress={() => {
            both(() => ({ op: 'none' }));
          }}
        >
          {tc('contacts.secret.remove')}
        </Button>
      )}
    </div>
  );
}

function Plain(p: FieldProps & { readonly describedBy: string | undefined }): JSX.Element {
  const { def } = p;
  const { pointer } = def;
  const value = p.form[pointer];
  const text = typeof value === 'string' ? value : '';
  const set = (v: FormValue): void => {
    p.onChange({ [pointer]: v }, pointer);
  };
  const error = errorOf(p.errors, pointer);
  const label = tc(def.label);
  const described = p.describedBy === undefined ? {} : { 'aria-describedby': p.describedBy };
  switch (def.type) {
    case 'switch':
      return (
        <CheckField
          isSelected={value === true}
          isDisabled={p.readOnly}
          onChange={set}
          error={error}
        >
          {label}
        </CheckField>
      );
    case 'select':
      return (
        <Select
          label={label}
          value={text}
          options={(def.options ?? []).map((o) => ({
            id: o.id,
            label: typeof o.label === 'string' ? tc(o.label) : o.label.text,
          }))}
          isDisabled={p.readOnly}
          onChange={set}
          error={error}
        />
      );
    case 'secret':
      return (
        <SecretField
          label={label}
          value={secretAt(p.form, pointer)}
          onChange={set}
          error={error}
          readOnly={p.readOnly}
          was={p.beforeForm === null ? null : savedStatus(secretAt(p.beforeForm, pointer))}
          trim={def.trim === true}
        />
      );
    case 'pem':
      return (
        <TextArea
          label={label}
          mono
          rows={3}
          autoComplete="off"
          spellCheck="false"
          isReadOnly={p.readOnly}
          value={text}
          onChange={set}
          error={error}
          {...described}
        />
      );
    default:
      return (
        <TextField
          label={label}
          autoComplete="off"
          spellCheck="false"
          {...(def.type === 'number' ? { inputMode: 'numeric' as const } : {})}
          mono={def.type !== 'text' || def.url !== undefined}
          isReadOnly={p.readOnly}
          isRequired={def.required === true}
          value={text}
          onChange={set}
          error={error}
          {...described}
        />
      );
  }
}

/** A label inside a sentence: "Token" is token, "API token" stays. */
const midSentence = (label: string): string =>
  label.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());

export function FieldControl(p: FieldProps): JSX.Element {
  const { def } = p;
  const id = useId();
  const secret = def.binds === undefined ? null : secretAt(p.form, def.binds);
  // Changing what a saved secret is bound to may ask for it again (§4.3).
  const bound =
    secret?.op === 'keep' && !sameValue(p.form[def.pointer], p.savedForm[def.pointer])
      ? tc('contacts.secret.bound', { label: midSentence(p.labelOf(def.binds ?? '')) })
      : null;
  // Moving a saved integration elsewhere leaves something behind (an open incident or alert).
  const moved =
    def.moved !== undefined &&
    p.settings !== null &&
    !sameValue(p.form[def.pointer], p.savedForm[def.pointer])
      ? tc(def.moved, { name: p.name })
      : null;
  // An error says what the hint would.
  const failed = errorOf(p.errors, def.pointer) !== null;
  const own = hintOf(def, p.form);
  const said = [moved, bound].filter((x) => x !== null).join(' ');
  const hint = failed ? null : said !== '' ? said : own === undefined ? null : tc(own);
  const wide = def.wide ?? (FULL.has(def.type) || def.url !== undefined);
  const rows = def.type === 'headers' || def.type === 'details';
  if (rows && p.readOnly && sameValue(p.form[def.pointer], [])) return <></>;
  return (
    <div
      className={cx(styles['field'], wide && styles['wide'])}
      {...(rows || def.type === 'certificate' ? {} : { 'data-field': `${p.uid}|${def.pointer}` })}
    >
      {rows ? (
        <Rows {...p} />
      ) : def.type === 'certificate' ? (
        <Certificate {...p} />
      ) : (
        <Plain {...p} describedBy={hint === null ? undefined : id} />
      )}
      {hint !== null && (
        <p id={id} className={cx(styles['hint'])} {...(said === '' ? {} : { role: 'status' })}>
          {hint}
        </p>
      )}
    </div>
  );
}
