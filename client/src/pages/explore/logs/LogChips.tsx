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
import { Icon } from '../../../kit/Icon';
import styles from './LogBox.module.css';

export interface LogChipsProps {
  readonly draft: Draft;
  /** The field that holds the level, which a chip calls `level`. */
  readonly level: string | null;
  readonly onEdit: (e: Edit) => void;
  /** Where the focus goes when a chip that had it is gone. */
  readonly onLeave: () => void;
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
          className={cx(styles['chip'])}
          data-chip={k}
          data-kind={c.kind}
          data-not={c.not ? '' : undefined}
        >
          {c.can.includes('negate') ? (
            <button
              type="button"
              className={cx(styles['chipWords'])}
              title={tl('chip.turn', { words: c.words })}
              aria-label={tl('chip.turn', { words: c.words })}
              onClick={() => {
                p.onEdit({ do: 'negate', at: c });
              }}
            >
              {c.words}
            </button>
          ) : (
            <span className={cx(styles['chipWords'])} title={tl('chip.fixed', { words: c.words })}>
              {c.words}
            </span>
          )}
          {c.can.includes('remove') && (
            <button
              type="button"
              className={cx(styles['chipRemove'])}
              aria-label={tl('chip.remove', { words: c.words })}
              onClick={(e) => {
                remove(c, e.detail === 0);
              }}
            >
              <Icon name="x" />
            </button>
          )}
        </li>
      ))}
    </ul>
  );
});
