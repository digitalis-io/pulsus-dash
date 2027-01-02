/** The mark of a personal board in a list that holds both areas' (#879, IA-029), read as "Personal". */
import { t } from '../i18n/start';
import { cx } from '../kit/cx';
import styles from './PersonalMark.module.css';

export function PersonalMark() {
  return <span role="img" aria-label={t('boards.personal')} className={cx(styles['mark'])} />;
}
