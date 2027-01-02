/** The parts of the Boards page's list, which the deleted boards have too: the table with its heads, and what its cells show. */
import type { ReactNode } from 'react';
import { formatDate, formatTime } from '../../i18n/format';
import { t } from '../../i18n/start';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { AreaGlyph } from '../../shell/tree/FolderGlyph';
import { matchIn } from '../../shell/tree/filter';
import styles from './BoardsBrowser.module.css';

/** A name with the part that was searched for. */
export function Name({ title, query }: { title: string; query: string }) {
  const at = matchIn(title, query);
  if (at === null) return title;
  return (
    <>
      {title.slice(0, at[0])}
      <mark className={cx(styles['hit'])}>{title.slice(...at)}</mark>
      {title.slice(at[1])}
    </>
  );
}

/** The way to a folder, its area first. */
export function PlaceWords({ personal, way }: { personal: boolean; way: readonly string[] }) {
  return (
    <>
      <AreaGlyph personal={personal} />
      {/* A long one is cut in the middle: the area and the folder itself say most. */}
      {way.length > 1 && (
        <span
          className={cx(styles['lead'], way.length === 2 && styles['area'])}
        >{`${way.slice(0, -1).join(' / ')} / `}</span>
      )}
      <span className={cx(styles['last'])}>{way.at(-1)}</span>
    </>
  );
}

export function When({ ms, timeZone }: { ms: number; timeZone: string }) {
  return (
    <>
      {formatDate(ms, timeZone)}
      <span className={cx(styles['time'])}>, {formatTime(ms, timeZone)}</span>
    </>
  );
}

/** What isn't as it should be, and perhaps a way to try again. */
export function Line({
  text,
  retry,
  label = t('lazy.retry'),
}: {
  text: string;
  retry?: () => void;
  label?: string;
}) {
  return (
    <p className={cx(styles['line'])} role={retry === undefined ? undefined : 'alert'}>
      {text}
      {retry !== undefined && (
        <Button variant="ghost" className={cx(styles['retry'])} onPress={retry}>
          {label}
        </Button>
      )}
    </p>
  );
}

/** `place`: null, it has no such column, and keeps the others in less room. */
export function BoardTable({
  label,
  kind,
  heads,
  children,
}: {
  label: string;
  /** `found`: of a search, whose first row Enter opens. `deleted`: each row has a button with words. */
  kind?: 'found' | 'deleted' | undefined;
  heads: { readonly place: string | null; readonly date: string; readonly by: string };
  children: ReactNode;
}) {
  return (
    <div className={cx(styles['room'])}>
      <div className={cx(styles['rows'])} data-wide={heads.place === null ? undefined : ''}>
        <table
          className={cx(styles['table'])}
          aria-label={label}
          {...(kind === undefined ? {} : { [`data-${kind}`]: '' })}
        >
          <thead>
            <tr>
              <th scope="col" className={cx(styles['name'])}>
                {t('boards.col.name')}
              </th>
              {heads.place !== null && (
                <th scope="col" className={cx(styles['place'])}>
                  {heads.place}
                </th>
              )}
              <th scope="col" className={cx(styles['date'])}>
                {heads.date}
              </th>
              <th scope="col" className={cx(styles['by'])}>
                {heads.by}
              </th>
              <th scope="col" className={cx(styles['actions'])}>
                <span className={cx(styles['hidden'])}>{t('boards.col.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </div>
    </div>
  );
}
