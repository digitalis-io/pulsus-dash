/** One chosen thing on top of its column: its label, *is / is not* as two pressed buttons, its values, and × (T09-026). */
import { useState, type JSX } from 'react';
import { tw } from '../../../i18n/messages.queryFrame';
import { cx } from '../../../kit/cx';
import styles from './browse.module.css';
import { chosenSays, isTurned, switchOf, valueWords, type Chosen } from './chosen';
import type { Tab } from './TrayList';
import { SmallButton } from './TrayRow';

/** Values that are drawn before somebody asks for all: a hand-written pattern may list thousands. */
const FIRST = 6;

export function ChosenRow({ c, tab }: { readonly c: Chosen; readonly tab: Tab }): JSX.Element {
  const [isOpen, setOpen] = useState(false);
  const { values, onValueOut, onOut, onEdit, canTurn } = c;
  const words = chosenSays(c);
  const sides = switchOf(c.how);
  const turned = isTurned(c);
  const shown = isOpen || values.length <= FIRST + 1 ? values : values.slice(0, FIRST);
  const isSplit = values.length > 1 && onValueOut !== undefined;
  const isNamed = c.label !== null;
  return (
    <div className={cx(styles['chosen'])} role="presentation" data-chosen={c.how}>
      <div role="gridcell" className={cx(styles['says'])} aria-selected>
        <button
          type="button"
          data-main=""
          tabIndex={tab}
          className={cx(styles['about'])}
          onClick={c.onOpen}
        >
          <span className={cx(styles['srOnly'])} data-label="">
            {words}
          </span>
          {c.how === 'group' && <small aria-hidden="true">{tw('chosen.group')}</small>}
          {isNamed && (
            <span
              className={cx(styles['cut'])}
              aria-hidden="true"
              data-tip={c.label}
              data-tip-cut=""
            >
              {c.label}
            </span>
          )}
        </button>
        {sides !== null && (
          <span className={cx(styles['switch'])} role="group" aria-label={words}>
            {sides.map((side, i) => {
              const isOn = turned === (i === 1);
              return (
                <SmallButton
                  key={side}
                  tab={tab}
                  on={isOn}
                  aria-pressed={isOn}
                  aria-disabled={!isOn && canTurn !== true ? true : undefined}
                  data-tip={isOn || canTurn === true ? undefined : canTurn}
                  onClick={() => {
                    if (!isOn && canTurn === true) c.onTurn();
                  }}
                >
                  {side}
                </SmallButton>
              );
            })}
          </span>
        )}
        {c.how === 'hand' && <small>{tw('chosen.hand')}</small>}
        {shown.map((v) => (
          <span key={v} className={cx(styles['chosenValue'])}>
            <span className={cx(styles['cut'])} data-tip={valueWords(v)} data-tip-cut="">
              {valueWords(v)}
            </span>
            {isSplit && (
              <SmallButton
                icon="x"
                tab={tab}
                aria-label={tw('chosen.value.out', { value: valueWords(v) })}
                onClick={() => {
                  onValueOut(v);
                }}
              />
            )}
          </span>
        ))}
        {shown.length < values.length && (
          <SmallButton
            tab={tab}
            onClick={() => {
              setOpen(true);
            }}
          >
            {tw('chosen.more', { n: values.length - shown.length })}
          </SmallButton>
        )}
        {c.forYou === true && <small>{tw('chosen.forYou')}</small>}
      </div>
      {onEdit !== undefined && (
        <SmallButton
          icon="pencil"
          tab={tab}
          aria-label={tw('chosen.edit', { words })}
          onClick={onEdit}
        />
      )}
      {onOut !== null && (
        <SmallButton
          icon="x"
          tab={tab}
          aria-label={tw('chosen.out', { words })}
          onClick={onOut}
        />
      )}
    </div>
  );
}
