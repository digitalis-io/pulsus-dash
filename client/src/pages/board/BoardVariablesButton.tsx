/**
 * The Edit toolbar's Variables button and dialog (#300; SRF-017, T08-007), after Tags. The
 * trigger reads "Variables", or "Variables (2)" with two, and is disabled while a save or Discard
 * is in flight. It opens "Board variables" (the kit `ModalDialog`, size `editor`, zooming open
 * from the trigger): the board's variables in spec order on the left, with Add variable,
 * Duplicate, Delete, Move up and Move down (Alt+↑ / Alt+↓ on a row); the selected variable's form
 * and value preview on the right. A move that would make a query use a later variable is refused
 * with the order-rule message. The dialog edits its own copy; Done, Escape or a click outside hands
 * the list to the draft (Save stores it with the board's version history, Discard reverts it), and
 * focus returns to the trigger.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import type { BoardVariable } from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import {
  duplicateVariable,
  moveVariable,
  newVariable,
  variableProblems,
} from '../../boards/variableEditor';
import { MAX_VARIABLES } from '../../boards/variablesSpec';
import { t } from '../../i18n/t';
import { usePoliteAnnouncer } from '../../kit/announce';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Icon } from '../../kit/Icon';
import styles from './BoardVariables.module.css';
import { VariableForm } from './VariableForm';
import { VariablePreview } from './VariablePreview';

export interface BoardVariablesButtonProps {
  readonly variables: readonly BoardVariable[];
  readonly busy: boolean;
  readonly tenant: string;
  readonly uid: string;
  /** The board's address values (`var-<name>`), for the preview's earlier variables. */
  readonly address: ReadonlyMap<string, readonly string[]>;
  readonly timeReady: boolean;
  readonly onChange: (variables: readonly BoardVariable[]) => void;
}

export function BoardVariablesButton(p: BoardVariablesButtonProps): ReactElement {
  const [open, setOpen] = useState(false);
  const n = p.variables.length;
  return (
    <>
      <Button
        isDisabled={p.busy}
        data-board-variables=""
        onPress={() => {
          setOpen(true);
        }}
      >
        {n > 0 ? t('variables.editor.triggerCount', { n }) : t('variables.editor.trigger')}
      </Button>
      {open && (
        <BoardVariablesDialog
          {...p}
          onClose={(vs) => {
            setOpen(false);
            p.onChange(vs);
          }}
        />
      )}
    </>
  );
}

interface Item {
  readonly id: number;
  readonly v: BoardVariable;
}

type DialogProps = Omit<BoardVariablesButtonProps, 'busy' | 'onChange'> & {
  readonly onClose: (variables: readonly BoardVariable[]) => void;
};

const displayName = (v: BoardVariable): string => (v.label === '' ? v.name : v.label);

function BoardVariablesDialog(p: DialogProps): ReactElement {
  const nextId = useRef(p.variables.length);
  const [items, setItems] = useState<readonly Item[]>(() =>
    p.variables.map((v, id) => ({ id, v })),
  );
  const [selected, setSelected] = useState<number | null>(items[0]?.id ?? null);
  const [refusal, setRefusal] = useState('');
  const announcer = usePoliteAnnouncer();
  // After a move, add or delete: the element to focus once the list has rendered.
  const focusNext = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const vs = useMemo(() => items.map((i) => i.v), [items]);
  const problems = useMemo(() => variableProblems(vs), [vs]);
  const index = items.findIndex((i) => i.id === selected);
  const current = items[index];
  const upTo = useMemo(() => vs.slice(0, index + 1), [vs, index]);

  useEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    if (target === 'name') nameRef.current?.focus();
    else rootRef.current?.querySelector<HTMLElement>(target)?.focus();
  }, [items]);

  const say = (text: string): void => {
    announcer.announce(text);
  };
  const move = (from: number, to: number): void => {
    const item = items[from];
    if (item === undefined || to < 0 || to >= items.length) return;
    const r = moveVariable(vs, from, to);
    if ('refused' in r) {
      const user = vs.find((v) => v.name === r.refused);
      const text = t('variables.editor.moveRefused', {
        name: user === undefined ? r.refused : displayName(user),
      });
      // Read out by the refusal's own live region.
      setRefusal(text);
      return;
    }
    const rest = items.filter((_, i) => i !== from);
    setItems([...rest.slice(0, to), item, ...rest.slice(to)]);
    setRefusal('');
    focusNext.current = `[data-variable-row="${String(item.id)}"]`;
    say(
      t('variables.editor.moved', {
        name: displayName(item.v),
        n: to + 1,
        total: items.length,
      }),
    );
  };
  const add = (): void => {
    const id = nextId.current++;
    setItems([...items, { id, v: newVariable(vs) }]);
    setSelected(id);
    setRefusal('');
    focusNext.current = 'name';
  };
  const duplicate = (): void => {
    if (current === undefined) return;
    const copy = duplicateVariable(vs, index)[index + 1];
    if (copy === undefined) return;
    const id = nextId.current++;
    setItems([...items.slice(0, index + 1), { id, v: copy }, ...items.slice(index + 1)]);
    setSelected(id);
    setRefusal('');
    focusNext.current = 'name';
  };
  const remove = (): void => {
    if (current === undefined) return;
    const rest = items.filter((i) => i.id !== current.id);
    const next = rest[Math.min(index, rest.length - 1)];
    setItems(rest);
    setSelected(next?.id ?? null);
    setRefusal('');
    focusNext.current =
      next === undefined ? '[data-variable-add]' : `[data-variable-row="${String(next.id)}"]`;
    say(t('variables.editor.deleted', { name: displayName(current.v) }));
  };
  const full = items.length >= MAX_VARIABLES;
  const here = problems.fields[index];
  const badId = useId();

  return (
    <ModalDialog
      title={t('variables.editor.title')}
      isOpen
      size="editor"
      onOpenChange={(open) => {
        if (!open) p.onClose(vs);
      }}
    >
      <div ref={rootRef} className={cx(styles['body'])}>
        <div className={cx(styles['side'])}>
          {items.length === 0 ? (
            <p className={cx(styles['none'])}>{t('variables.editor.none')}</p>
          ) : (
            <ul aria-label={t('variables.editor.list')} className={cx(styles['list'])}>
              {items.map((item, i) => (
                <li key={item.id}>
                  <Button
                    variant="ghost"
                    className={cx(styles['item'])}
                    aria-current={item.id === selected}
                    data-variable-row={String(item.id)}
                    // The name stays the variable's; a problem is its description (T08-008).
                    {...((problems.fields[i]?.size ?? 0) > 0 ? { 'aria-describedby': badId } : {})}
                    onPress={() => {
                      setSelected(item.id);
                      setRefusal('');
                    }}
                    onKeyDown={(e) => {
                      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                        setSelected(item.id);
                        move(i, e.key === 'ArrowUp' ? i - 1 : i + 1);
                        return;
                      }
                      e.continuePropagation();
                    }}
                  >
                    <span className={cx(styles['itemLabel'])}>{displayName(item.v)}</span>
                    <span className={cx(styles['itemName'])}>${item.v.name}</span>
                    {(problems.fields[i]?.size ?? 0) > 0 && (
                      <span className={cx(styles['itemBad'])} aria-hidden="true">
                        !
                      </span>
                    )}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className={cx(styles['actions'])}>
            <Button onPress={add} isDisabled={full} data-variable-add="">
              <Icon name="plus" />
              {t('variables.editor.add')}
            </Button>
            <Button onPress={duplicate} isDisabled={current === undefined || full}>
              <Icon name="copy" />
              {t('variables.editor.duplicate')}
            </Button>
            <Button onPress={remove} isDisabled={current === undefined}>
              <Icon name="x" />
              {t('variables.editor.delete')}
            </Button>
            <Button
              onPress={() => {
                move(index, index - 1);
              }}
              isDisabled={current === undefined || index === 0}
            >
              {t('variables.editor.moveUp')}
            </Button>
            <Button
              onPress={() => {
                move(index, index + 1);
              }}
              isDisabled={current === undefined || index === items.length - 1}
            >
              {t('variables.editor.moveDown')}
            </Button>
          </div>
          <p aria-live="polite" className={cx(styles['error'])}>
            {refusal}
          </p>
          {problems.list !== null && (
            <p className={cx(styles['error'])}>{fieldMessage(problems.list)}</p>
          )}
        </div>
        <div className={cx(styles['main'])}>
          {current !== undefined && (
            <>
              <VariableForm
                key={current.id}
                variable={current.v}
                problems={here ?? new Map()}
                nameRef={nameRef}
                onChange={(v) => {
                  setItems(items.map((x) => (x.id === current.id ? { id: x.id, v } : x)));
                }}
              />
              <VariablePreview
                tenant={p.tenant}
                uid={p.uid}
                defs={upTo}
                address={p.address}
                timeReady={p.timeReady}
              />
            </>
          )}
        </div>
      </div>
      <p aria-live="polite" className={cx(styles['hidden'])}>
        {announcer.text}
      </p>
      <p id={badId} hidden>
        {t('variables.editor.problems')}
      </p>
      <div className={cx(styles['footer'])}>
        <Button variant="primary" slot="close">
          {t('variables.editor.done')}
        </Button>
      </div>
    </ModalDialog>
  );
}
