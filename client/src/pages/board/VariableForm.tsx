/**
 * One variable's form in the Variables dialog (#300; SRF-017, T08-007, T08-008): a field per key
 * of board spec v9's variables. The fields a kind does not take are not rendered: a query
 * variable has a language and a values query, a custom one its values (one per line), a constant
 * its one value and none of the choice keys; Refresh is a query variable's only. Every change
 * goes to the dialog's list at once, and each field shows the first problem the client mirror of
 * the spec rules finds at it. The default is typed as literal values; the `$` escape is applied
 * when it is stored.
 */
import { useState, type ReactElement, type Ref } from 'react';
import type { BoardVariable, QueryLang, VariableKind, VariableSort } from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import {
  decodeDefault,
  encodeDefault,
  linesOf,
  withIncludeAll,
  withKey,
  withKind,
  withMulti,
  type VariableField,
} from '../../boards/variableEditor';
import { t } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { Select, type SelectOption } from '../../kit/Select';
import { TextArea } from '../../kit/TextArea';
import { TextField } from '../../kit/TextField';
import styles from './BoardVariables.module.css';

const KINDS: readonly SelectOption<VariableKind>[] = [
  { id: 'query', label: t('variables.editor.kind.query') },
  { id: 'custom', label: t('variables.editor.kind.custom') },
  { id: 'constant', label: t('variables.editor.kind.constant') },
];
const LANGS: readonly SelectOption<QueryLang>[] = [
  { id: 'promql', label: t('editor.lang.promql') },
  { id: 'logql', label: t('editor.lang.logql') },
];
const SORTS: readonly SelectOption<VariableSort>[] = [
  { id: 'none', label: t('variables.editor.sort.none') },
  { id: 'alphaAsc', label: t('variables.editor.sort.alphaAsc') },
  { id: 'alphaDesc', label: t('variables.editor.sort.alphaDesc') },
  { id: 'numAsc', label: t('variables.editor.sort.numAsc') },
  { id: 'numDesc', label: t('variables.editor.sort.numDesc') },
];
type Refresh = NonNullable<BoardVariable['refresh']>;
const REFRESH: readonly SelectOption<Refresh>[] = [
  { id: 'load', label: t('variables.editor.refresh.load') },
  { id: 'timeChange', label: t('variables.editor.refresh.timeChange') },
];

/**
 * A one-entry-per-line field: its text is kept as typed (a new empty line stays while the user
 * types the next entry), and the list of its non-empty lines is reported.
 */
function LinesField({
  label,
  values,
  error,
  placeholder,
  onChange,
}: {
  label: string;
  values: readonly string[];
  error: string | null;
  placeholder?: string;
  onChange: (values: string[]) => void;
}): ReactElement {
  const [text, setText] = useState(() => values.join('\n'));
  return (
    <TextArea
      label={label}
      value={text}
      mono
      rows={4}
      error={error}
      {...(placeholder === undefined ? {} : { placeholder })}
      onChange={(next) => {
        setText(next);
        onChange(linesOf(next));
      }}
    />
  );
}

export interface VariableFormProps {
  readonly variable: BoardVariable;
  /** The first problem key of each field. */
  readonly problems: ReadonlyMap<VariableField, string>;
  readonly onChange: (next: BoardVariable) => void;
  /** Receives the Name input (focused after Add). */
  readonly nameRef?: Ref<HTMLInputElement>;
}

export function VariableForm({
  variable: v,
  problems,
  onChange,
  nameRef,
}: VariableFormProps): ReactElement {
  const err = (f: VariableField): string | null => {
    const key = problems.get(f);
    return key === undefined ? null : fieldMessage(key);
  };
  const constant = v.kind === 'constant';
  const dflt = decodeDefault(v);
  const setDefault = (values: readonly string[]): void => {
    onChange(withKey(v, 'default', encodeDefault({ all: false, values })));
  };
  const query = v.kind === 'query' ? (v.query ?? { lang: 'promql', text: '' }) : null;

  return (
    <div className={cx(styles['form'])}>
      <div className={cx(styles['row'])}>
        <TextField
          label={t('variables.editor.name')}
          value={v.name}
          mono
          autoComplete="off"
          spellCheck="false"
          error={err('name')}
          {...(nameRef === undefined ? {} : { inputRef: nameRef })}
          onChange={(name) => {
            onChange({ ...v, name });
          }}
        />
        <TextField
          label={t('variables.editor.label')}
          value={v.label}
          autoComplete="off"
          error={err('label')}
          onChange={(label) => {
            onChange({ ...v, label });
          }}
        />
        <Select
          label={t('variables.editor.kind')}
          value={v.kind}
          options={KINDS}
          error={err('kind')}
          onChange={(kind) => {
            onChange(withKind(v, kind));
          }}
        />
      </div>
      {query !== null && (
        <div className={cx(styles['row'], styles['queryRow'])}>
          <Select
            label={t('variables.editor.lang')}
            value={query.lang}
            options={LANGS}
            onChange={(lang) => {
              onChange({ ...v, query: { ...query, lang } });
            }}
          />
          <TextField
            label={t('variables.editor.query')}
            value={query.text}
            mono
            autoComplete="off"
            spellCheck="false"
            placeholder={t('variables.editor.queryHint')}
            error={err('query')}
            onChange={(text) => {
              onChange({ ...v, query: { ...query, text } });
            }}
          />
        </div>
      )}
      {v.kind === 'custom' && (
        <LinesField
          label={t('variables.editor.values')}
          values={v.values ?? []}
          error={err('values')}
          placeholder={t('variables.editor.valuesHint')}
          onChange={(values) => {
            onChange({ ...v, values });
          }}
        />
      )}
      {constant && (
        <TextField
          label={t('variables.editor.value')}
          value={v.values?.[0] ?? ''}
          mono
          autoComplete="off"
          error={err('values')}
          onChange={(value) => {
            onChange({ ...v, values: [value] });
          }}
        />
      )}
      {!constant && (
        <>
          <div className={cx(styles['checks'])}>
            <Checkbox
              isSelected={v.multi === true}
              onChange={(on) => {
                onChange(withMulti(v, on));
              }}
            >
              {t('variables.editor.multi')}
            </Checkbox>
            <Checkbox
              isSelected={v.includeAll === true}
              onChange={(on) => {
                onChange(withIncludeAll(v, on));
              }}
            >
              {t('variables.editor.includeAll')}
            </Checkbox>
            {v.includeAll === true && (
              <Checkbox
                isSelected={dflt.all}
                onChange={(on) => {
                  onChange(withKey(v, 'default', encodeDefault({ all: on, values: [] })));
                }}
              >
                {t('variables.editor.defaultAll')}
              </Checkbox>
            )}
          </div>
          {(['multi', 'includeAll'] as const).map(
            (f) =>
              err(f) !== null && (
                <p key={f} className={cx(styles['error'])}>
                  {err(f)}
                </p>
              ),
          )}
          {v.includeAll === true && (
            <TextField
              label={t('variables.editor.allValue')}
              value={v.allValue ?? ''}
              mono
              autoComplete="off"
              spellCheck="false"
              placeholder={t('variables.editor.allValueHint')}
              error={err('allValue')}
              onChange={(x) => {
                onChange(withKey(v, 'allValue', x === '' ? undefined : x));
              }}
            />
          )}
          {dflt.all ? (
            err('default') !== null && <p className={cx(styles['error'])}>{err('default')}</p>
          ) : v.multi === true ? (
            <LinesField
              label={t('variables.editor.default')}
              values={dflt.values}
              error={err('default')}
              placeholder={t('variables.editor.defaultHint')}
              onChange={setDefault}
            />
          ) : (
            <TextField
              label={t('variables.editor.default')}
              value={dflt.values[0] ?? ''}
              mono
              autoComplete="off"
              placeholder={t('variables.editor.defaultHint')}
              error={err('default')}
              onChange={(x) => {
                setDefault(x === '' ? [] : [x]);
              }}
            />
          )}
          <div className={cx(styles['row'])}>
            <Select
              label={t('variables.editor.sort')}
              value={v.sort ?? 'none'}
              options={SORTS}
              error={err('sort')}
              onChange={(sort) => {
                onChange({ ...v, sort });
              }}
            />
            {v.kind === 'query' && (
              <Select
                label={t('variables.editor.refresh')}
                value={v.refresh ?? 'load'}
                options={REFRESH}
                error={err('refresh')}
                onChange={(refresh) => {
                  onChange({ ...v, refresh });
                }}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
