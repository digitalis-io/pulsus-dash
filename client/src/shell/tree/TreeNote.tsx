/**
 * What a change of the board tree did (#877): a line over the list, announced, with Undo after
 * a move (#879). It goes by itself, but not while it is pointed at or has the focus.
 */
import { useEffect, useState } from 'react';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import type { Moved } from './moves';
import { tt } from './text';
import styles from './BoardTree.module.css';

/** `U`: what Undo takes back. */
export interface Note<U = Moved> {
  readonly text: string;
  readonly undo?: U;
}

export const NO_NOTE: Note<never> = { text: '' };

/** An Undo that waits for an answer nobody was asked for: it is offered again. */
export const unfinished = (undo: Moved): Note => ({
  text: tt('did.undoLater', { title: undo.node.title }),
  undo,
});

/** The line stays this long, and this long with Undo. */
export const NOTE_MS = 6_000;
export const UNDO_MS = 8_000;

export function TreeNote<U = Moved>({
  note,
  shown,
  over,
  onUndo,
  onEnd,
}: {
  note: Note<U>;
  /** Boards is open. The line is always in the page, so that a screen reader hears its first text too. */
  shown: boolean;
  /** On a page, not in the menu: how the line lies over it. */
  over?: string;
  onUndo: (moved: U) => void;
  onEnd: () => void;
}) {
  const [held, setHeld] = useState({ pointer: false, focus: false });
  const stays = note.text === '' || held.pointer || held.focus;
  const { undo } = note;
  useEffect(() => {
    if (stays) return undefined;
    const id = window.setTimeout(onEnd, undo === undefined ? NOTE_MS : UNDO_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [note, undo, stays, onEnd]);
  const hold = (what: 'pointer' | 'focus', on: boolean) => (): void => {
    setHeld((h) => ({ ...h, [what]: on }));
  };
  return (
    <div
      role="presentation"
      className={shown && note.text !== '' ? cx(styles['note'], over) : cx(styles['unseen'])}
      onPointerEnter={hold('pointer', true)}
      onPointerLeave={hold('pointer', false)}
      onFocus={hold('focus', true)}
      onBlur={hold('focus', false)}
      data-tree-note={over === undefined ? '' : undefined}
    >
      <p role="status">{note.text}</p>
      {shown && undo !== undefined && (
        <Button
          variant="ghost"
          className={cx(styles['undo'])}
          onPress={() => {
            // The button goes with its line, and sends no blur.
            setHeld({ pointer: false, focus: false });
            onUndo(undo);
          }}
        >
          {tt('undo')}
        </Button>
      )}
    </div>
  );
}
