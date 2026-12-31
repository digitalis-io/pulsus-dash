/** The reason, which every silence has, and Save: once more asked when it mutes a lot, with the number that was seen. */
import { useEffect, useRef, type JSX } from 'react';
import { ToggleButton } from 'react-aria-components';
import type { Saving, Sure } from '../../../alerts/silences/saving';
import { tn, ts } from '../../../alerts/silences/t';
import { partOf, wrongText } from '../../../alerts/silences/wrong';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Pic, type Glyph } from './parts';
import styles from './Form.module.css';

const REASONS = ['why.1', 'why.2', 'why.3', 'why.4'] as const;
const MAX = 500;

export function WhyFields(p: {
  readonly value: string;
  readonly saving: Saving;
  readonly onChange: (reason: string) => void;
}): JSX.Element {
  const { saving, onChange } = p;
  const input = useRef<HTMLInputElement>(null);
  const need = saving.need === 'why';
  const refused = partOf(saving.error) === 'why';
  useEffect(() => {
    if (need) input.current?.focus();
  }, [need]);
  return (
    <div className={cx(styles['why'])}>
      <input
        ref={input}
        className={cx(styles['reason'])}
        aria-label={ts('why.label')}
        aria-required="true"
        aria-invalid={need || refused}
        data-need={need || refused ? '' : undefined}
        placeholder={ts('why.placeholder')}
        maxLength={MAX}
        autoComplete="off"
        value={p.value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          e.preventDefault();
          // While "Sure?" stands there only its button agrees.
          if (saving.sure === null) saving.save();
        }}
      />
      <div className={cx(styles['reasons'])}>
        {REASONS.map((id) => (
          <ToggleButton
            key={id}
            className={cx(styles['suggestion'])}
            isSelected={p.value === ts(id)}
            onChange={() => {
              onChange(ts(id));
            }}
          >
            {ts(id)}
          </ToggleButton>
        ))}
      </div>
    </div>
  );
}

/** Beside the title of the card, where it moves nothing. */
export const WhyNeeded = ({ saving }: { readonly saving: Saving }): JSX.Element => (
  <span className={cx(styles['needed'])} role="alert">
    {saving.need === 'why' && ts('why.need')}
  </span>
);

const AtOnce = ({ text }: { readonly text: string | null }): JSX.Element => (
  <p className={cx(styles['atOnce'])} role="status">
    {text}
  </p>
);

function Ask(p: {
  readonly sure: Sure;
  readonly saving: Saving;
  readonly atOnce: string | null;
}): JSX.Element {
  const { sure, saving } = p;
  const back = useRef<HTMLButtonElement>(null);
  // The way back has the focus: a second Enter must not agree to it.
  useEffect(() => {
    back.current?.focus();
  }, [sure]);
  const rules = tn('now.rules', sure.rules);
  return (
    <div className={cx(styles['ask'])} role="alertdialog" aria-label={ts('sure.name')}>
      <AtOnce text={p.atOnce} />
      <p>
        {sure.grown && <>{ts('sure.grown')} </>}
        <b>
          {sure.alerts > 0
            ? tn('sure.alerts', sure.alerts, { rules })
            : tn('sure.rules', sure.rules)}
        </b>{' '}
        {sure.unsure > 0 && <>{tn('sure.unsure', sure.unsure)} </>}
        {sure.everything && <>{ts('sure.everything')} </>}
        {ts('sure.ask')}
      </p>
      <div className={cx(styles['askActions'])}>
        <Button ref={back} isDisabled={saving.busy} onPress={saving.back}>
          {ts('sure.back')}
        </Button>
        <Button variant="primary" isDisabled={saving.busy} onPress={saving.save}>
          {sure.alerts > 0 ? tn('sure.yes', sure.alerts) : ts('sure.yes.none')}
        </Button>
      </div>
    </div>
  );
}

export function SaveButton(p: {
  readonly saving: Saving;
  readonly label: string;
  readonly icon: Glyph;
  /** That it would hold at once. */
  readonly atOnce: string | null;
  /** Somebody else changed it, or it is over: the way on. */
  readonly onStale?: () => void;
  readonly onOver?: () => void;
}): JSX.Element {
  const { saving } = p;
  const { error, sure, counted } = saving;
  const part = partOf(error);
  const text = error === null || error === undefined ? null : wrongText(error);
  const isOver = text === ts('wrong.over');
  const button = useRef<HTMLButtonElement>(null);
  const wasAsked = useRef(false);
  useEffect(() => {
    if (sure !== null) wasAsked.current = true;
    else if (wasAsked.current) {
      wasAsked.current = false;
      button.current?.focus();
    }
  }, [sure]);
  if (sure !== null) return <Ask sure={sure} saving={saving} atOnce={p.atOnce} />;
  // Nothing chosen, or no reason: a press says so. While it is counted there is nothing to agree to yet.
  const isWaiting = counted.shown !== null && !counted.fresh;
  return (
    <div className={cx(styles['save'])}>
      <AtOnce text={p.atOnce} />
      {text !== null && part !== 'what' && part !== 'when' && (
        <div className={cx(styles['wrong'])} role="alert">
          <p>{text}</p>
          {saving.stale !== null && p.onStale !== undefined && (
            <Button onPress={p.onStale}>{ts('wrong.stale.show')}</Button>
          )}
          {isOver && p.onOver !== undefined && (
            <Button onPress={p.onOver}>{ts('wrong.over.again')}</Button>
          )}
        </div>
      )}
      <Button
        ref={button}
        variant="primary"
        className={cx(styles['saveButton'])}
        isPending={saving.busy}
        {...(isWaiting ? { 'aria-disabled': true, 'data-waiting': '' } : {})}
        onPress={saving.save}
      >
        <Pic name={p.icon} />
        <span>{p.label}</span>
      </Button>
    </div>
  );
}
