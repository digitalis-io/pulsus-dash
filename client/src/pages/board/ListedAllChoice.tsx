/**
 * What a new rule watches for each variable whose All is its listed values (#888 A3f; ALR-098): every value of
 * the label, with "Only today's values" as the other choice, or, where the panel's queries don't allow that, the
 * values of now. Shared by the panel's alert window and the promote dialog.
 */
import type { JSX } from 'react';
import type { ListedAll } from '../../alerts/fromPanel';
import { ta } from '../../alerts/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import styles from './AlertAuthoring.module.css';

export function ListedAllChoice({
  listed,
  isEvery,
  onEvery,
}: {
  readonly listed: readonly ListedAll[];
  /** Whether the rule watches every value of `l` now. */
  readonly isEvery: (l: ListedAll) => boolean;
  readonly onEvery: (l: ListedAll, every: boolean) => void;
}): JSX.Element {
  return (
    <>
      {listed.map((l) => {
        const every = isEvery(l);
        const n = l.values?.length ?? 0;
        return (
          <div key={l.name} data-listed-all={l.name}>
            <p className={cx(styles['message'])}>
              {every
                ? ta('alerts.listed.every', { label: l.label })
                : n === 1
                  ? ta('alerts.listed.nowOne', { label: l.label })
                  : ta('alerts.listed.now', { label: l.label, n })}
            </p>
            {l.every && l.values !== null && (
              <Checkbox
                isSelected={!every}
                onChange={(only) => {
                  onEvery(l, !only);
                }}
              >
                {n === 1 ? ta('alerts.listed.onlyOne') : ta('alerts.listed.only', { n })}
              </Checkbox>
            )}
          </div>
        );
      })}
    </>
  );
}
