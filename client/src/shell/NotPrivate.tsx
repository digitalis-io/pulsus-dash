/**
 * What to know about Personal before trusting it (#879, IA-029): the server says whether it is private,
 * and until it is, wherever a board goes into Personal this line shows.
 */
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import styles from './PersonalMark.module.css';

export function NotPrivate() {
  return (
    <p className={cx(styles['notice'])} data-not-private="">
      <Icon name="info" />
      <span>{t('boards.notPrivate')}</span>
    </p>
  );
}
