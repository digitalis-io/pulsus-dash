/**
 * A table column's name, unit, decimals and no-value text, set where the column is (#888 A3b; T22-026, T28
 * §4.2, VIZ-140): opened from its header's menu (Rename…, Unit…, Decimals…) on the control that was asked
 * for. Every valid edit shows in the table at once and is stored as an override of this column
 * (`boards/columnFormat.ts`), so nothing here needs a word about overrides. A text column has a name and a
 * no-value text only.
 */
import { useEffect, useId, useRef, useState, type JSX, type RefObject } from 'react';
import type { DataPanelSpec, FieldProps } from '../../api/types';
import { ownFormat, type ColumnPatch } from '../../boards/columnFormat';
import { propError } from '../../boards/fieldsEditor';
import { tp } from '../../boards/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { StateEncoding } from '../../theme/stateEncoding';
import type { FieldInfo } from '../../vis/fields';
import { PropControl, usePropEdits } from './FieldControls';
import styles from './ColumnFormatPopover.module.css';
import { noRoom } from './useColumnFormat';

/** What of a column can be asked for. */
export type ColumnPart = 'displayName' | 'unit' | 'decimals';

type Prop = ColumnPart | 'noValue';
const NUMBER: readonly Prop[] = ['displayName', 'unit', 'decimals', 'noValue'];
const TEXT: readonly Prop[] = ['displayName', 'noValue'];

export function ColumnFormatPopover(p: {
  readonly vis: DataPanelSpec['vis'];
  readonly column: FieldInfo;
  readonly part: ColumnPart;
  readonly triggerRef: RefObject<HTMLElement | null>;
  /** False when there is no room for it; `check` only asks, `typing` is a keystroke in a text field. */
  readonly onPatch: (patch: ColumnPatch, how: 'set' | 'typing' | 'check') => boolean;
  readonly onClose: () => void;
}): JSX.Element {
  const { vis, column, onPatch } = p;
  const titleId = useId();
  const form = useRef<HTMLFormElement>(null);
  // The form's own state: the preview's `vis` is behind while a text is typed.
  const [own, setOwn] = useState(() => ownFormat(vis.fields, column));
  // Nothing of its own yet, and no room for an override: said at once, not at the first edit.
  const [room] = useState(
    () => Object.keys(own).length > 0 || onPatch({ displayName: 'x' }, 'check'),
  );
  const patchOf = (next: FieldProps): ColumnPatch =>
    Object.fromEntries(
      NUMBER.filter((id) => next[id] !== own[id]).map((id) => [id, next[id] ?? null]),
    );
  const edits = usePropEdits({
    set: own,
    check: (next) =>
      propError(vis, 'override', next) ?? (onPatch(patchOf(next), 'check') ? null : noRoom(column)),
    onSet: (next, typing) => {
      const patch = patchOf(next);
      if (Object.keys(patch).length === 0) return;
      setOwn(next);
      onPatch(patch, typing ? 'typing' : 'set');
    },
  });
  const part = p.part;
  useEffect(() => {
    // Once the popover has its place: the control asked for, its text chosen to be typed over.
    const id = requestAnimationFrame(() => {
      const el = form.current?.querySelector<HTMLElement>(
        `[data-part="${part}"] :is(input, button)`,
      );
      el?.focus();
      if (el instanceof HTMLInputElement) el.select();
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, [part]);
  const props = column.type === 'number' ? NUMBER : TEXT;
  const set = Object.keys(own).length > 0;
  return (
    <Popover
      triggerRef={p.triggerRef}
      isOpen
      placement="bottom start"
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <Dialog
        aria-labelledby={titleId}
        // The failing colours of a refused field's edge and message.
        className={cx(styles['root'], StateEncoding.failing.className)}
      >
        <form
          ref={form}
          className={cx(styles['form'])}
          onSubmit={(e) => {
            e.preventDefault();
            p.onClose();
          }}
          data-column-format={column.key}
        >
          <p id={titleId} className={cx(styles['title'])}>
            <span className={cx(styles['name'])}>{column.shownName}</span>
            {column.source.ref !== null && column.shownName !== `Value #${column.source.ref}` && (
              <span className={cx(styles['ref'])}>
                {tp('column.query', { ref: column.source.ref })}
              </span>
            )}
          </p>
          {!room && (
            <p role="alert" className={cx(styles['note'])}>
              {noRoom(column)}
            </p>
          )}
          <div className={cx(styles['props'])}>
            {props.map((id) => (
              <div
                key={id}
                className={cx(
                  styles['prop'],
                  id === 'displayName' || id === 'unit' || props === TEXT
                    ? styles['wide']
                    : undefined,
                )}
                data-part={id}
              >
                <PropControl
                  id={id}
                  set={own}
                  error={edits.errorOf(id)}
                  readOnly={!room}
                  column
                  {...(id === 'displayName'
                    ? { label: tp('column.name'), placeholder: column.shownName }
                    : id === 'noValue'
                      ? { label: tp('column.whenEmpty') }
                      : id === 'unit'
                        ? { none: tp('column.asTable') }
                        : {})}
                  onCommit={edits.commit}
                />
              </div>
            ))}
          </div>
          <div className={cx(styles['actions'])}>
            <Button
              variant="ghost"
              isDisabled={!set || !room}
              onPress={() => {
                setOwn({});
                onPatch({ displayName: null, unit: null, decimals: null, noValue: null }, 'set');
              }}
            >
              {tp('column.reset')}
            </Button>
            <Button variant="primary" type="submit">
              {tp('column.done')}
            </Button>
          </div>
        </form>
      </Dialog>
    </Popover>
  );
}
