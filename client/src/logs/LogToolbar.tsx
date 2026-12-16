/**
 * The log list's toolbar (plan #66 Part B §3.7; #288, T26-010, T26-025): Filter lines with its
 * count, the order, Wrap lines and the Display menu (with Context lines, #373), in that order.
 */
import type { JSX } from 'react';
import { t } from '../i18n/t';
import { Checkbox } from '../kit/Checkbox';
import { cx } from '../kit/cx';
import { SegmentedControl } from '../kit/SegmentedControl';
import { LogDisplayMenu, type LogDisplayMenuProps } from './LogDisplayMenu';
import { LogFilterField } from './LogFilterField';
import styles from './LogStream.module.css';

export interface LogToolbarProps {
  readonly filterText: string;
  readonly onFilterText: (text: string) => void;
  /** "12 of 3,400", or null without a filter. */
  readonly count: string | null;
  readonly scanning: boolean;
  readonly direction: 'backward' | 'forward';
  readonly onDirectionChange: (d: 'backward' | 'forward') => void;
  readonly wrap: boolean;
  readonly onWrapChange: (wrap: boolean) => void;
  readonly display: LogDisplayMenuProps;
}

export function LogToolbar(p: LogToolbarProps): JSX.Element {
  return (
    <div className={cx(styles['toolbar'])}>
      <LogFilterField
        value={p.filterText}
        onChange={p.onFilterText}
        count={p.count}
        scanning={p.scanning}
      />
      <SegmentedControl
        label={t('logs.order')}
        options={[
          { id: 'backward', label: t('logs.order.backward') },
          { id: 'forward', label: t('logs.order.forward') },
        ]}
        value={p.direction}
        onChange={p.onDirectionChange}
      />
      <Checkbox isSelected={p.wrap} onChange={p.onWrapChange}>
        {t('logs.wrap')}
      </Checkbox>
      <LogDisplayMenu {...p.display} />
    </div>
  );
}
