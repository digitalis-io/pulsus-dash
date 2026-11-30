/**
 * Explore's label filters (#193, T25-010): one chip per `f=<key>=<value>` the page applies, each
 * with a remove button. Nothing renders without a filter; Explore adds none itself (they arrive
 * from a board pivot or a link).
 */
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import type { ExploreFilters as Filters } from '../../state/useExploreFilters';
import styles from './Explore.module.css';

export function ExploreFilters({ state }: { state: Filters }) {
  if (state.filters.length === 0) return null;
  return (
    <div className={cx(styles['filters'])}>
      <span className={cx(styles['filtersTitle'])} aria-hidden="true">
        {t('explore.filters.title')}
      </span>
      <ul className={cx(styles['filterList'])} aria-label={t('explore.filters.label')}>
        {state.filters.map((f) => {
          const pair = `${f.key}=${f.value}`;
          return (
            <li key={f.key} className={cx(styles['filterChip'])}>
              <span className={cx(styles['filterPair'])} title={pair}>
                <span className={cx(styles['filterKey'])}>{f.key}=</span>
                {f.value}
              </span>
              <Button
                variant="ghost"
                className={cx(styles['filterRemove'])}
                aria-label={t('explore.filters.remove', { pair })}
                onPress={() => {
                  state.remove(f.key);
                }}
              >
                <Icon name="x" />
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
