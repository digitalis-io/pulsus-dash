/**
 * One variable's form in the Variables dialog (#300; SRF-017, T08-007, T08-008): a field per key
 * of board spec v9's variables. The fields a kind does not take are not rendered: a query
 * variable has a language and a values query, a custom one its values (one per line), a constant
 * its one value and none of the choice keys, a text its default and whether it is a regular
 * expression; Refresh is a query variable's only. Every change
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
  withAllListed,
  withIncludeAll,
  withKey,
  withKind,
  withMulti,
  type VariableField,
} from '../../boards/variableEditor';
import { tp } from '../../boards/t';
import { cleanText, patternProblem } from '../../boards/textValue';
import { t } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { Select, type SelectOption } from '../../kit/Select';
import { TextArea } from '../../kit/TextArea';
import { TextField } from '../../kit/TextField';
import styles from './BoardVariables.module.css';

const KINDS: readonly SelectOption<VariableKind>[] = [
  { id: 'query', label: t('editor.query') },
  { id: 'custom', label: t('varEditor.kind.custom') },
  { id: 'constant', label: t('varEditor.kind.constant') },
  { id: 'text', label: tp('varEditor.kind.text') },
];
const LANGS: readonly SelectOption<QueryLang>[] = [
  { id: 'promql', label: t('editor.lang.promql') },
  { id: 'logql', label: t('editor.lang.logql') },
];
const SORTS: readonly SelectOption<VariableSort>[] = [
  { id: 'none', label: t('varEditor.sort.none') },
  { id: 'alphaAsc', label: t('varEditor.sort.alphaAsc') },
  { id: 'alphaDesc', label: t('varEditor.sort.alphaDesc') },
  { id: 'numAsc', label: t('varEditor.sort.numAsc') },
  { id: 'numDesc', label: t('varEditor.sort.numDesc') },
];
/** What All means (board spec v38): its pattern, or the values in the list. */
const ALL_MODES: readonly SelectOption<'pattern' | 'listed'>[] = [
  { id: 'pattern', label: tp('varEditor.allMode.pattern') },
  { id: 'listed', label: tp('varEditor.allMode.listed') },
];
type Refresh = NonNullable<BoardVariable['refresh']>;
const REFRESH: readonly SelectOption<Refresh>[] = [
  { id: 'load', label: t('varEditor.refresh.load') },
  { id: 'timeChange', label: t('varEditor.refresh.timeChange') },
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

/** A text variable's own fields (board spec v46). */
function TextFields({
  variable: v,
  text,
  error,
  onChange,
  onDefault,
}: {
  variable: BoardVariable;
  text: string;
  error: string | null;
  onChange: (next: BoardVariable) => void;
  onDefault: (text: string) => void;
}): ReactElement {
  const pattern = v.pattern === true;
  // The board can be saved with it: the field above the board says the same.
  const problem = pattern ? patternProblem(text) : null;
  return (
    <>
      <TextField
        label={t('varEditor.default')}
        value={text}
        mono={pattern}
        autoComplete="off"
        spellCheck="false"
        error={error ?? (problem === null ? null : tp(`variables.pattern.${problem}`))}
        onChange={(s) => {
          onDefault(cleanText(s));
        }}
      />
      <Checkbox
        isSelected={pattern}
        onChange={(on) => {
          onChange(withKey(v, 'pattern', on ? true : undefined));
        }}
      >
        {tp('varEditor.pattern')}
      </Checkbox>
      <p className={cx(styles['hint'])}>
        {tp(pattern ? 'varEditor.text.pattern' : 'varEditor.text.plain')}
      </p>
    </>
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
  const typed = v.kind === 'text';
  const dflt = decodeDefault(v);
  const setDefault = (values: readonly string[]): void => {
    onChange(withKey(v, 'default', encodeDefault({ all: false, values })));
  };
  const query = v.kind === 'query' ? (v.query ?? { lang: 'promql', text: '' }) : null;

  return (
    <div className={cx(styles['form'])}>
      <div className={cx(styles['row'])}>
        <TextField
          label={t('boards.name')}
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
          label={t('filters.label')}
          value={v.label}
          autoComplete="off"
          error={err('label')}
          onChange={(label) => {
            onChange({ ...v, label });
          }}
        />
        <Select
          label={t('varEditor.kind')}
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
            label={t('editor.lang')}
            value={query.lang}
            options={LANGS}
            onChange={(lang) => {
              onChange({ ...v, query: { ...query, lang } });
            }}
          />
          <TextField
            label={t('varEditor.query')}
            value={query.text}
            mono
            autoComplete="off"
            spellCheck="false"
            placeholder={t('varEditor.queryHint')}
            error={err('query')}
            onChange={(text) => {
              onChange({ ...v, query: { ...query, text } });
            }}
          />
        </div>
      )}
      {v.kind === 'custom' && (
        <LinesField
          label={t('varEditor.values')}
          values={v.values ?? []}
          error={err('values')}
          onChange={(values) => {
            onChange({ ...v, values });
          }}
        />
      )}
      {constant && (
        <TextField
          label={t('filters.value')}
          value={v.values?.[0] ?? ''}
          mono
          autoComplete="off"
          error={err('values')}
          onChange={(value) => {
            onChange({ ...v, values: [value] });
          }}
        />
      )}
      {typed && (
        <TextFields
          variable={v}
          text={dflt.values[0] ?? ''}
          error={err('default')}
          onChange={onChange}
          onDefault={(x) => {
            setDefault(x === '' ? [] : [x]);
          }}
        />
      )}
      {!constant && !typed && (
        <>
          <div className={cx(styles['checks'])}>
            <Checkbox
              isSelected={v.multi === true}
              onChange={(on) => {
                onChange(withMulti(v, on));
              }}
            >
              {t('varEditor.multi')}
            </Checkbox>
            <Checkbox
              isSelected={v.includeAll === true}
              onChange={(on) => {
                onChange(withIncludeAll(v, on));
              }}
            >
              {t('varEditor.includeAll')}
            </Checkbox>
            {v.includeAll === true && (
              <Checkbox
                isSelected={dflt.all}
                onChange={(on) => {
                  onChange(withKey(v, 'default', encodeDefault({ all: on, values: [] })));
                }}
              >
                {t('varEditor.defaultAll')}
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
            <Select
              label={tp('varEditor.allMode')}
              value={v.allMode ?? 'pattern'}
              options={ALL_MODES}
              error={err('allMode')}
              onChange={(mode) => {
                onChange(withAllListed(v, mode === 'listed'));
              }}
            />
          )}
          {v.includeAll === true && (v.allMode === undefined || v.allValue !== undefined) && (
            <TextField
              label={t('varEditor.allValue')}
              value={v.allValue ?? ''}
              mono
              autoComplete="off"
              spellCheck="false"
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
              label={t('varEditor.default')}
              values={dflt.values}
              error={err('default')}
              onChange={setDefault}
            />
          ) : (
            <TextField
              label={t('varEditor.default')}
              value={dflt.values[0] ?? ''}
              mono
              autoComplete="off"
              error={err('default')}
              onChange={(x) => {
                setDefault(x === '' ? [] : [x]);
              }}
            />
          )}
          <div className={cx(styles['row'])}>
            <Select
              label={t('editor.options.sort')}
              value={v.sort ?? 'none'}
              options={SORTS}
              error={err('sort')}
              onChange={(sort) => {
                onChange({ ...v, sort });
              }}
            />
            {v.kind === 'query' && (
              <Select
                label={t('varEditor.refresh')}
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
