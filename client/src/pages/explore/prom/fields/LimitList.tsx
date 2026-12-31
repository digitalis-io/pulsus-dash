/** The limits that a histogram has, as it writes them, for the share of what was at most that (T09 §4.9). */
import type { JSX } from 'react';
import type { Selection } from 'react-aria-components';
import { baseOf } from '../../../../editor/lang/promql/facts';
import { matchersOf } from '../../../../explore/prom/asked';
import { useFacets } from '../../../../explore/prom/reads';
import { tq } from '../../../../i18n/messages.promPage';
import { ts } from '../../../../i18n/messages.promSteps';
import { cx } from '../../../../kit/cx';
import { ListBox, ListBoxItem } from '../../../../kit/ListBox';
import { Waiting } from '../../browse/TrayRow';
import type { Browsing } from '../browsing';
import styles from './fields.module.css';

const MOST = 500;

export function LimitList(p: {
  readonly b: Browsing;
  /** The one there is. */
  readonly value: string | null;
  readonly onDone: (limit: string) => void;
}): JSX.Element {
  const [first] = p.b.reading.selectors;
  const metric = `${baseOf(first?.metric ?? '')}_bucket`;
  const matchers = matchersOf(first).filter((m) => m.label !== 'le');
  const [read] = useFacets(p.b.scope, [{ metric, matchers, label: 'le', limit: MOST }]);
  const limits = (read?.data?.values?.items ?? [])
    .map((i) => i.value)
    // Everything is under the last one.
    .filter((v) => Number.isFinite(Number(v)))
    .sort((a, b) => Number(a) - Number(b));
  const title = ts('limit.title');
  if (read?.isError === true)
    return (
      <p className={cx(styles['note'])} role="status">
        {ts('limit.failed')}
      </p>
    );
  if (read?.data === undefined) return <Waiting rows={4} />;
  return (
    <>
      <h4 className={cx(styles['title'])}>{title}</h4>
      <ListBox
        aria-label={title}

        autoFocus
        selectionMode="single"
        escapeKeyBehavior="none"
        selectedKeys={p.value === null ? [] : [p.value]}
        className={cx(styles['list'])}
        renderEmptyState={() => <p className={cx(styles['note'])}>{tq('values.nothing')}</p>}
        onSelectionChange={(s: Selection) => {
          const [id] = s === 'all' ? [] : s;
          p.onDone(String(id ?? p.value));
        }}
      >
        {limits.map((v) => (
          <ListBoxItem key={v} id={v} label={v} check />
        ))}
      </ListBox>
    </>
  );
}
