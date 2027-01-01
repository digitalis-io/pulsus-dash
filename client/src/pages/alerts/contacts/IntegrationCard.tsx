/**
 * One integration of a contact point (#763 §4.2, §4.6): the kind's tile, one line about it, Send
 * test with its answer, and the form. A kind without a form is shown by its raw name and kept as it
 * is; one the server cannot show can only be removed.
 */
import { useId, type JSX } from 'react';
import { HUES } from '../../../alerts/hues';
import type { IntegrationDraft } from '../../../alerts/contacts/draft';
import { isUnsupported, settingsOf } from '../../../alerts/contacts/draft';
import type { ContactError } from '../../../alerts/contacts/errors';
import { isActive, type Form, type FormValue } from '../../../alerts/contacts/form';
import { kindLabel, kindOf } from '../../../alerts/contacts/kinds';
import type { TestText } from '../../../alerts/contacts/testResult';
import { tc } from '../../../alerts/contacts/t';
import { Button } from '../../../kit/Button';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { IconButton } from '../../../kit/IconButton';
import { StateEncoding } from '../../../theme/stateEncoding';
import { FormSection } from '../shared/FormSection';
import { KindIcon } from '../shared/KindIcon';
import styles from './Contacts.module.css';
import { FieldControl } from './FieldControl';

/** A test of one integration: `text` null while it runs. */
export interface TestRun {
  readonly text: TestText | null;
  /** The version it tested. */
  readonly version: number;
  /** The integration as it was then: a later edit was not tested. */
  readonly tested: IntegrationDraft;
  /** A version someone else saved meanwhile. */
  readonly newer: number | null;
}

const TONE = { ok: 'ok', failed: 'failing', unknown: 'watch' } as const;

function TestAnswer(p: {
  readonly run: TestRun | undefined;
  readonly edited: boolean;
  readonly onReload: () => void;
}): JSX.Element {
  const text = p.run?.text ?? null;
  const e = StateEncoding[TONE[text?.tone ?? 'unknown']];
  return (
    // Always there, so its words are announced when they come.
    <div role="status" className={cx(styles['answer'])} data-test-result={text?.tone}>
      {p.run !== undefined && text === null && <p>{tc('contacts.card.testing')}</p>}
      {text !== null && (
        <div className={cx(styles['answerBox'], e.className)}>
          <p className={cx(styles['answerText'])}>
            <span className={cx(styles['answerGlyph'])} aria-hidden="true">
              {e.glyph}
            </span>
            <span>{text.text}</span>
          </p>
          {text.details !== null && (
            <p className={cx(styles['hint'])}>
              {`${tc('contacts.test.details')}: ${text.details}`}
            </p>
          )}
          {p.edited && <p>{tc('contacts.test.notYours', { n: p.run?.version ?? 0 })}</p>}
          {p.run?.newer != null && (
            <p className={cx(styles['newer'])}>
              {tc('contacts.test.someoneSaved', { n: p.run.newer })}
              <Button variant="ghost" className={cx(styles['quiet'])} onPress={p.onReload}>
                {tc('contacts.test.reload')}
              </Button>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export interface IntegrationCardProps {
  readonly integration: IntegrationDraft;
  /** The form before this page's last save. */
  readonly before: Form | null;
  readonly open: boolean;
  readonly advanced: boolean;
  readonly errors: readonly ContactError[];
  readonly readOnly: boolean;
  /** The contact point has unsaved changes: a test saves first. */
  readonly dirty: boolean;
  readonly run: TestRun | undefined;
  readonly edited: boolean;
  readonly busy: boolean;
  readonly onToggle: () => void;
  readonly onAdvanced: () => void;
  readonly onChange: (values: Readonly<Record<string, FormValue>>, field: string) => void;
  readonly onDisable: (disabled: boolean) => void;
  readonly onRemove: () => void;
  readonly onTest: () => void;
  readonly onReload: () => void;
}

export function IntegrationCard(p: IntegrationCardProps): JSX.Element {
  const { integration: i } = p;
  const id = useId();
  const k = kindOf(i.kind);
  const label = kindLabel(i.kind);
  const unsupported = isUnsupported(i);
  const summary = i.form === null || k === undefined ? '' : k.summary(i.form);
  const cardErrors = p.errors.filter((e) => e.field === null);
  const settings = i.base === null ? null : settingsOf(i);
  const savedForm = k?.read(settings ?? {}) ?? {};
  const field = (advanced: boolean): JSX.Element[] =>
    (i.form === null || k === undefined ? [] : k.fields)
      .filter((f) => (f.advanced === true) === advanced && isActive(f, i.form ?? {}))
      .map((f) => (
        <FieldControl
          key={f.pointer}
          uid={i.uid}
          def={f}
          form={i.form ?? {}}
          savedForm={savedForm}
          settings={settings}
          beforeForm={p.before}
          errors={p.errors}
          readOnly={p.readOnly}
          name={label}
          labelOf={(pointer) => {
            const def = k?.fields.find((x) => x.pointer === pointer);
            return def === undefined ? '' : tc(def.label);
          }}
          onChange={p.onChange}
        />
      ));
  const more = field(true);
  // Where the values come from: while there is something to fill in.
  const filling =
    i.base === null ||
    Object.values(i.form ?? {}).some((v) => typeof v === 'object' && 'op' in v && v.op === 'set');
  // A test is real: said before it is sent, and by the answer after.
  const warns = k?.incidents === true && !i.disabled && p.run === undefined;
  const isSaying =
    i.disabled || warns || p.run !== undefined || cardErrors.length > 0 || k === undefined;
  const running = p.run !== undefined && p.run.text === null;
  return (
    <FormSection
      role="group"
      hue={HUES.points}
      heading="h3"
      title={
        <>
          <KindIcon kind={i.kind} small off={i.disabled} />
          <span id={id}>{label}</span>
        </>
      }
      count={
        summary !== '' && (
          <span className={cx(styles['cardSummary'])} title={summary}>
            {summary}
          </span>
        )
      }
      isFolded={!p.open}
      onToggle={p.onToggle}
      isToggleDisabled={p.busy}
      actions={
        <>
          {i.disabled && <span className={cx(styles['chip'])}>{tc('contacts.card.disabled')}</span>}
          {!unsupported && (
            <Button
              isDisabled={i.disabled || p.busy}
              isPending={running}
              data-field={`${i.uid}|test`}
              aria-describedby={i.disabled ? `${id}-off` : warns ? `${id} ${id}-test` : id}
              onPress={p.onTest}
            >
              {tc(p.dirty ? 'contacts.card.saveAndTest' : 'contacts.card.test')}
            </Button>
          )}
          {!p.readOnly && (
            <IconButton
              icon="trash-2"
              aria-label={`${tc('contacts.card.remove')} ${label}`}
              isDisabled={p.busy}
              onPress={p.onRemove}
            />
          )}
        </>
      }
      isQuiet={!isSaying}
      always={
        <div className={cx(styles['cardSays'])} data-quiet={isSaying ? undefined : ''}>
          {i.disabled && !unsupported && (
            <p id={`${id}-off`} className={cx(styles['hint'])}>
              {tc('contacts.card.testDisabled')}
            </p>
          )}
          {warns && (
            <p id={`${id}-test`} className={cx(styles['hint'])}>
              {k.tickets === true
                ? tc('contacts.tickets.test')
                : tc('contacts.incidents.test', { name: label })}
            </p>
          )}
          <TestAnswer run={p.run} edited={p.edited} onReload={p.onReload} />
          {cardErrors.map((e) => (
            <p
              key={e.key}
              className={cx(styles['fieldError'])}
              data-field={`${i.uid}|`}
              tabIndex={-1}
            >
              {e.text}
            </p>
          ))}
          {k === undefined && (
            <p className={cx(styles['hint'])}>
              {tc(unsupported ? 'contacts.card.unsupported' : 'contacts.card.unknown')}
            </p>
          )}
        </div>
      }
      data-integration={i.uid}
    >
      <div className={cx(styles['cardBody'])} inert={p.busy}>
        {k !== undefined && filling && (
          <p className={cx(styles['help'])}>
            <Icon name="info" />
            <span>{tc(k.help)}</span>
          </p>
        )}
        <div className={cx(styles['fields'])}>{field(false)}</div>
        {k?.incidents === true && (
          <p className={cx(styles['hint'])}>
            {tc(k.tickets === true ? 'contacts.tickets.grouped' : 'contacts.incidents.grouped')}
          </p>
        )}
        {more.length > 0 && (
          <>
            <Button
              variant="ghost"
              className={cx(styles['advanced'])}
              aria-expanded={p.advanced}
              onPress={p.onAdvanced}
            >
              <Icon name={p.advanced ? 'chevron-down' : 'chevron-right'} />
              {tc('contacts.card.advanced')}
            </Button>
            {p.advanced && <div className={cx(styles['fields'])}>{more}</div>}
          </>
        )}
        {!unsupported && (
          <Checkbox
            isSelected={!i.disabled}
            isDisabled={p.readOnly}
            onChange={(on) => {
              p.onDisable(!on);
            }}
          >
            {tc('contacts.card.enabled')}
          </Checkbox>
        )}
        {k?.incidents === true && i.disabled && i.base !== null && !i.base.disabled && (
          <p className={cx(styles['hint'])} role="status">
            {tc('contacts.incidents.left', { name: label })}
          </p>
        )}
      </div>
    </FormSection>
  );
}
