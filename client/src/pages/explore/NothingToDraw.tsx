/**
 * The place of a chart whose answer has nothing to draw (#888, VIZ-151), as high as the chart, so the
 * page doesn't jump: "No data" for a whole answer to what is asked now, "Loading" while that is still
 * out, and nothing on an error, which the status line has.
 */
import type { JSX } from 'react';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { NoData } from '../../kit/NoData';
import { noDataDetail, type NoDataReason } from '../../vis/noData';
import pageStyles from '../pages.module.css';
import styles from './Explore.module.css';

export function NothingToDraw(p: {
  readonly why: NoDataReason;
  readonly settled: boolean;
  readonly fetching: boolean;
}): JSX.Element {
  return (
    <div className={cx(styles['nothing'])}>
      {p.settled ? (
        <NoData detail={noDataDetail(p.why)} />
      ) : (
        p.fetching && <p className={cx(pageStyles['muted'])}>{t('panel.loading')}</p>
      )}
    </div>
  );
}
