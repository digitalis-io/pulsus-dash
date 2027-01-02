/** The chip of a board's filter row: an outlined field with a muted name and its value. With `onRemove` it has an × of its own. */
import type { JSX, ReactNode } from 'react';
import { Button, type ButtonProps } from './Button';
import { cx } from './cx';
import { Icon } from './Icon';
import styles from './FieldChip.module.css';

/** The chip's edge and ground, around fields of its own. */
export const chip = cx(styles['chip']);
/** The muted name in it. */
export const chipLabel = cx(styles['chipLabel']);
/** … with room for presses of their own. */
export const chipOf = cx(styles['chip'], styles['set']);

interface Words {
  readonly name?: ReactNode;
  readonly value: ReactNode;
  /** Of the value. */
  readonly isMuted?: boolean;
  /** Before the value. */
  readonly sign?: ReactNode;
  /** A muted word after the value. */
  readonly note?: ReactNode;
}

export interface FieldChipProps
  extends Omit<ButtonProps, 'children' | 'className' | 'variant' | 'name' | 'value'>, Words {
  readonly isLoading?: boolean;
  /** A press opens something. */
  readonly opens?: boolean;
}

function ChipWords(p: Words): JSX.Element {
  return (
    <>
      {p.name != null && (
        // The space is for who hears or copies it: between the two stands the chip's gap.
        <>
          <span className={cx(styles['chipLabel'])}>{p.name}</span>{' '}
        </>
      )}
      {p.sign}
      <span className={cx(styles['chipValue'], p.isMuted === true && styles['chipMuted'])}>
        {p.value}
      </span>
      {p.note != null && (
        <>
          {' '}
          <span className={cx(styles['chipLabel'])}>{p.note}</span>
        </>
      )}
    </>
  );
}

export function FieldChip({
  name,
  value,
  isMuted = false,
  isLoading = false,
  sign,
  opens = false,
  ...button
}: FieldChipProps): JSX.Element {
  return (
    <Button {...button} className={cx(styles['chip'], isLoading ? styles['loading'] : undefined)}>
      <ChipWords name={name} sign={sign} value={value} isMuted={isMuted} />
      {opens && <Icon name="chevron-down" />}
    </Button>
  );
}

/** The same with two presses: on its words, where that does something, and on its ×. */
export function SetChip(p: {
  readonly name?: ReactNode;
  readonly value: ReactNode;
  readonly isMuted?: boolean;
  /** Its words wrap where they have no room, and none is cut. */
  readonly isWhole?: boolean;
  /** A muted word after the value. */
  readonly note?: ReactNode;
  /** What a press on the words does, as a name for it; null: nothing. */
  readonly press: {
    readonly label: string;
    readonly run: () => void;
    /** It opens a dialog, which is open or not. */
    readonly isOpen?: boolean;
    /** What it opens is a part of the page, no dialog. */
    readonly inPlace?: boolean;
  } | null;
  /** Said on pointing at the words. */
  readonly hint?: string;
  /** `byKey`: the focus has to go somewhere. */
  readonly remove: { readonly label: string; readonly run: (byKey: boolean) => void } | null;
}): JSX.Element {
  const words = (
    <ChipWords name={p.name} value={p.value} isMuted={p.isMuted === true} note={p.note} />
  );
  const { press, remove } = p;
  return (
    <span
      className={cx(styles['chip'], styles['set'], p.isWhole === true && styles['whole'])}
      title={p.hint}
    >
      {press === null ? (
        <span className={cx(styles['part'])}>{words}</span>
      ) : (
        <Button
          variant="ghost"
          className={cx(styles['part'])}
          aria-label={press.label}
          {...(press.isOpen === undefined
            ? {}
            : {
                ...(press.inPlace === true ? {} : { 'aria-haspopup': 'dialog' as const }),
                'aria-expanded': press.isOpen,
              })}
          onPress={press.run}
        >
          {words}
        </Button>
      )}
      {remove !== null && (
        <Button
          variant="ghost"
          className={cx(styles['out'])}
          aria-label={remove.label}
          onPress={(e) => {
            remove.run(e.pointerType === 'keyboard' || e.pointerType === 'virtual');
          }}
        >
          <Icon name="x" />
        </Button>
      )}
    </span>
  );
}
