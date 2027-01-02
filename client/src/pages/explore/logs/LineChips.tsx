/** The texts of the query as chips (T09-029), in its order. A press opens one as the row it is changed in, × takes it away. */
import { useRef, type JSX } from 'react';
import { meaningWords } from '../../../explore/logs/lineWords';
import type { LineItem } from '../../../explore/logs/lineItems';
import { tl } from '../../../i18n/messages.logPage';
import { cx } from '../../../kit/cx';
import { SetChip } from '../../../kit/FieldChip';
import { chipKeys } from './chipKeys';
import styles from './LogBox.module.css';

export interface LineChipsProps {
  /** Those of the query. */
  readonly items: readonly LineItem[];
  /** Its row is there. */
  readonly isOpen: (i: LineItem) => boolean;
  /** What else is to be known of the whole query. */
  readonly hint: string | null;
  readonly onOpen: (i: LineItem) => void;
  /** `byKey`: the focus has to go somewhere. */
  readonly onRemove: (i: LineItem, byKey: boolean) => void;
  /** Beyond the last chip. */
  readonly onLeave: () => void;
}

export function LineChips(p: LineChipsProps): JSX.Element | null {
  /** The one whose row had the focus as the pointer went down. That press leaves the row, and doesn't open it again. */
  const left = useRef<string | null>(null);
  if (p.items.length === 0) return null;
  return (
    // The keys are those of its buttons.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <ul
      className={cx(styles['chips'])}
      aria-label={tl('line.chips')}
      data-text-chips=""
      // By the keys nothing is left by a pointer.
      onKeyDownCapture={() => {
        left.current = null;
      }}
      onKeyDown={(e) => {
        chipKeys(
          e,
          (li) => {
            const i = p.items.find((x) => String(x.id) === li.dataset['textChip']);
            if (i !== undefined) p.onRemove(i, true);
          },
          p.onLeave,
        );
      }}
    >
      {p.items.map((i) => {
        const { row } = i;
        if (row === null) return null;
        const said = meaningWords(row);
        const why = [
          tl('line.change', { words: said.all }),
          row.changed ? tl('line.changed.tip') : null,
          said.why,
          p.hint,
        ];
        return (
          <li
            key={i.id}
            data-text-chip={i.id}
            data-not={row.not ? '' : undefined}
            onPointerDownCapture={() => {
              const one = document.activeElement?.closest<HTMLElement>('[data-line]');
              left.current = one?.dataset['line'] ?? null;
            }}
          >
            <SetChip
              name={said.name}
              value={said.value}
              isMuted={row.ask === null}
              note={said.note}
              press={{
                label: tl('line.change', { words: said.all }),
                isOpen: p.isOpen(i),
                inPlace: true,
                run: () => {
                  const isLeaving = left.current === String(i.id);
                  left.current = null;
                  if (!isLeaving) p.onOpen(i);
                },
              }}
              hint={why.filter((w) => w !== null).join('\n')}
              remove={{
                label: tl('line.remove', { words: said.all }),
                run: (byKey) => {
                  left.current = null;
                  p.onRemove(i, byKey);
                },
              }}
            />
          </li>
        );
      })}
    </ul>
  );
}
