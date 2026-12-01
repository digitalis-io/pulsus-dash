/**
 * The panel's stable top-k note (#543; SRF-079, T27-015): one span per ref with a rank entry, in
 * ref order, joined by ` · ` (`rankNotes`: the set kept, or why the ref ran per step). It has the
 * header badge's look; a note too long for the header ends in an ellipsis, its full text in its
 * title and accessible name. Nothing without an entry.
 */
import type { JSX } from 'react';
import { rankNotes, type RankEntry } from '../../boards/rank';
import { cx } from '../../kit/cx';
import styles from './Board.module.css';

export function PanelRankNote({
  entries,
}: {
  readonly entries: readonly RankEntry[];
}): JSX.Element | null {
  if (entries.length === 0) return null;
  const notes = rankNotes(entries);
  const text = notes.join(' · ');
  return (
    <span
      role="note"
      aria-label={text}
      title={text}
      className={cx(styles['panelBadge'], styles['rankNote'])}
      data-rank-note=""
    >
      {notes.map((n, i) => (
        <span key={entries[i]?.ref ?? i}>
          {i > 0 ? ' · ' : ''}
          {n}
        </span>
      ))}
    </span>
  );
}
