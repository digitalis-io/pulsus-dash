/**
 * The title field of the panel and widget editors: the title as it is stored, with its variables, and under it what
 * the board shows for them now (#888 A3c, SRF-080).
 */
import { useId, type JSX } from 'react';
import { tp } from '../../boards/t';
import { useShownTitle } from '../../boards/useShownTitle';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { TextField } from '../../kit/TextField';
import styles from './Board.module.css';

export function TitleField(p: {
  readonly value: string;
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly onChange: (title: string) => void;
}): JSX.Element {
  const id = useId();
  const shown = useShownTitle(p.value);
  const differs = shown !== p.value;
  return (
    <div className={cx(styles['titleField'])}>
      <TextField
        label={t('editor.panelTitle')}
        value={p.value}
        onChange={p.onChange}
        error={p.error}
        isReadOnly={p.readOnly}
        autoComplete="off"
        {...(differs ? { 'aria-describedby': id } : {})}
      />
      {differs && (
        <p id={id} className={cx(styles['unitHint'], styles['titleShows'])}>
          {tp('editor.title.shows', { title: shown })}
        </p>
      )}
    </div>
  );
}
