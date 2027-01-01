/** The one line over the query that says which saved query is open, and whether the page has changed since. */
import { useRef, type JSX } from 'react';
import type { SavedQueryArea } from '../../../api/savedQueries';
import { tsq } from '../../../i18n/messages.savedQueries';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { IconButton } from '../../../kit/IconButton';
import styles from './saved.module.css';

export interface SavedLineProps {
  readonly title: string;
  readonly area: SavedQueryArea;
  readonly isChanged: boolean;
  /** Why it couldn't be saved. */
  readonly told: string | null;
  readonly busy: boolean;
  /** Writes over it; null: this person may not, or not any more. `from`: the button. */
  readonly onChange: ((from: HTMLElement | null) => void) | null;
  /** Null: this person may save nothing. */
  readonly onNew: ((from: HTMLElement | null) => void) | null;
  readonly onOff: () => void;
}

export function SavedLine(p: SavedLineProps): JSX.Element {
  const { title, onChange } = p;
  const button = useRef<HTMLButtonElement>(null);
  const onPress = onChange ?? p.onNew;
  return (
    <div className={cx(styles['room'])}>
      <div
        className={cx(styles['line'])}
        role="group"
        aria-label={tsq('line')}
        data-saved-line=""
        data-told={p.told === null ? undefined : ''}
      >
        <p className={cx(styles['open'])} data-saved-name="">
          <b title={title}>{title}</b>
          <span>
            {` · ${tsq(p.area)}`}
            {p.isChanged && ` · ${tsq('changed')}`}
          </span>
        </p>
        {p.told !== null && (
          <p className={cx(styles['told'])} role="alert">
            {p.told}
          </p>
        )}
        {(p.isChanged || p.told !== null) && onPress !== null && (
          <Button
            ref={button}
            className={cx(styles['small'])}
            isDisabled={p.busy}
            onPress={() => {
              onPress(button.current);
            }}
          >
            {tsq(onChange === null ? 'asNew' : 'change')}
          </Button>
        )}
        <IconButton
          icon="x"
          className={cx(styles['off'])}
          aria-label={tsq('off', { title })}
          onPress={p.onOff}
        />
      </div>
    </div>
  );
}

/** In its place when the saved query couldn't be read. */
export function UnreadLine(p: {
  readonly busy: boolean;
  readonly onAgain: () => void;
  readonly onOff: () => void;
}): JSX.Element {
  return (
    <div className={cx(styles['line'])} role="group" aria-label={tsq('line')} data-saved-line="">
      <p className={cx(styles['unread'])} role="alert">
        {tsq('line.unread')}
      </p>
      <Button className={cx(styles['small'])} isDisabled={p.busy} onPress={p.onAgain}>
        {tsq('again')}
      </Button>
      <IconButton
        icon="x"
        className={cx(styles['off'])}
        aria-label={tsq('off.unread')}
        onPress={p.onOff}
      />
    </div>
  );
}
