/**
 * The parts of the query as chips (SRF-081), read from its text as that is typed; its texts are rows (`LineTexts.tsx`). A press on a chip turns it into its
 * opposite, × takes it away; what can't be changed so says why.
 */
import { memo, type JSX, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useMemo } from 'react';
import { chipsOf, type Chip } from '../../../editor/lang/logql/chips';
import type { Edit } from '../../../editor/lang/logql/edit';
import { levelWords } from '../../../explore/logs/levelWords';
import { useDraftText, type Draft } from '../../../explore/query/draft';
import { tl } from '../../../i18n/messages.logPage';
import { cx } from '../../../kit/cx';
import { SetChip } from '../../../kit/FieldChip';
import styles from './LogBox.module.css';

export interface LogChipsProps {
  readonly draft: Draft;
  /** The field that holds the level, which a chip calls `level`. */
  readonly level: string | null;
  readonly onEdit: (e: Edit) => void;
  /** Where the focus goes when a chip that had it is gone. */
  readonly onLeave: () => void;
}

/** Its field apart from the rest; what isn't about one field stays whole and muted. */
function inTwo({ kind, field, words }: Chip) {
  const isOfField = kind === 'label' || kind === 'field';
  return isOfField && field !== null && words.startsWith(`${field} `)
    ? { name: field, value: words.slice(field.length + 1) }
    : { value: words, isMuted: !isOfField };
}

export const LogChips = memo(function LogChips(p: LogChipsProps): JSX.Element | null {
  const text = useDraftText(p.draft);
  const chips = useMemo(
    () =>
      chipsOf(text)
        .filter((c) => c.kind !== 'text')
        .map((c) => ({ ...c, words: levelWords(c, p.level) ?? c.words })),
    [text, p.level],
  );
  if (chips.length === 0) return null;
  const remove = (c: Chip, byKey: boolean) => {
    p.onEdit({ do: 'remove', at: c });
    if (byKey) p.onLeave();
  };
  const onKeyDown = (e: ReactKeyboardEvent<HTMLUListElement>) => {
    const buttons = [...e.currentTarget.querySelectorAll('button')];
    const at = buttons.indexOf(e.target as HTMLButtonElement);
    if (e.key === 'ArrowLeft') buttons[at - 1]?.focus();
    else if (e.key === 'ArrowRight') {
      if (at + 1 < buttons.length) buttons[at + 1]?.focus();
      else p.onLeave();
    } else if (e.key === 'Backspace' || e.key === 'Delete') {
      const k = Number(buttons[at]?.closest('li')?.dataset['chip']);
      const c = chips[k];
      if (c?.can.includes('remove') === true) remove(c, true);
    } else return;
    e.preventDefault();
  };
  return (
    // The keys are those of its buttons.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <ul
      className={cx(styles['chips'])}
      aria-label={tl('chips')}
      data-log-chips=""
      onKeyDown={onKeyDown}
    >
      {chips.map((c, k) => (
        <li
          key={`${String(k)} ${c.kind}`}
          data-chip={k}
          data-kind={c.kind}
          data-not={c.not ? '' : undefined}
        >
          <SetChip
            {...inTwo(c)}
            press={
              c.can.includes('negate')
                ? {
                    label: tl('chip.turn', { words: c.words }),
                    run: () => {
                      p.onEdit({ do: 'negate', at: c });
                    },
                  }
                : null
            }
            hint={tl(c.can.includes('negate') ? 'chip.turn' : 'chip.fixed', { words: c.words })}
            remove={
              c.can.includes('remove')
                ? {
                    label: tl('chip.remove', { words: c.words }),
                    run: (byKey) => {
                      remove(c, byKey);
                    },
                  }
                : null
            }
          />
        </li>
      ))}
    </ul>
  );
});
