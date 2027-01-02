/**
 * The panel editor's choice of how many series a panel shows at first (board spec v47, VIZ-153). Who looks at the board
 * chooses otherwise in the panel's head, for themselves. All, the usual, writes no key.
 */
import type { JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import { choicesOf, type Shown } from '../../boards/shown';
import { tp } from '../../boards/t';
import { cx } from '../../kit/cx';
import { Select } from '../../kit/Select';
import styles from './Board.module.css';

type Vis = DataPanelSpec['vis'];

/** `vis` with `shown`; without the member for all. */
function withShown(vis: Vis, shown: Shown): Vis {
  if (shown !== 'all') return { ...vis, shown };
  return Object.fromEntries(Object.entries(vis).filter(([k]) => k !== 'shown')) as Vis;
}

export function ShownField(p: {
  readonly vis: Vis;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onVis: (vis: Vis) => void;
}): JSX.Element | null {
  const { vis } = p;
  // Auto draws lines of whatever has several series.
  const stacked = (vis.options?.stack ?? 'none') !== 'none';
  const choices = choicesOf(vis.kind === 'auto' ? 'line' : vis.kind).filter(
    (x) => x !== 'range' || !stacked,
  );
  if (choices.length === 0) return null;
  const saved = vis.shown ?? 'all';
  return (
    <div className={cx(styles['editorWide'])}>
      <Select
        label={tp('shown.field')}
        // One that this kind hasn't shows all.
        value={choices.includes(saved) ? saved : 'all'}
        options={choices.map((id) => ({ id, label: tp(`shown.item.${id}`) }))}
        onChange={(shown) => {
          p.onVis(withShown(vis, shown));
        }}
        isDisabled={p.readOnly}
        {...(p.error === null ? {} : { error: p.error })}
      />
      <p className={cx(styles['optionsHint'])}>{tp('shown.field.about')}</p>
    </div>
  );
}
