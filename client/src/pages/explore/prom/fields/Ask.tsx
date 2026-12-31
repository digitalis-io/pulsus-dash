/** What a function must be told before it is put on (T09 §4.9): another metric, a label, a limit. It opens at its row. */
import type { JSX } from 'react';
import type { FnArg, PromEdit } from '../../../../editor/lang/promql/edit';
import { functionOf, type FnId } from '../../../../editor/lang/promql/functions';
import { tf } from '../../../../i18n/messages.promFunctions';
import { cx } from '../../../../kit/cx';
import { Dialog } from '../../../../kit/Dialog';
import { Popover } from '../../../../kit/Popover';
import type { Browsing } from '../browsing';
import styles from './fields.module.css';
import { LentLabels } from './LentLabels';
import { LimitList } from './LimitList';
import { JoinForm, RelabelForm } from './RelabelForms';
import { SecondMetric } from './SecondMetric';

/** Functions that nobody can begin a value for. */
export const asksFirst = (id: FnId): boolean => {
  const { group, fields } = functionOf(id);
  return (
    group === 'twoMetrics' ||
    fields.includes('limit') ||
    fields.includes('replace') ||
    fields.includes('join')
  );
};

export interface AskProps {
  readonly b: Browsing;
  readonly fn: FnId;
  /** The row that it stands at. */
  readonly at: Element;
  readonly onAdd: (...edits: readonly PromEdit[]) => void;
  readonly onClose: () => void;
}

export function Ask({ b, fn, at, onAdd, onClose }: AskProps): JSX.Element {
  const add = (arg: FnArg) => {
    onAdd({ do: 'add', fn, arg });
  };
  const { name } = functionOf(fn);
  return (
    <Popover
      triggerRef={{ current: at }}
      isOpen
      placement="bottom start"
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog aria-label={`${name}, ${tf(fn).words}`} className={cx(styles['pop'])}>
        {fn === 'label_from' ? (
          <LentLabels b={b} onAdd={onAdd} />
        ) : fn === 'histogram_share' ? (
          <LimitList
            b={b}
            value={null}
            onDone={(text) => {
              add({ text });
            }}
          />
        ) : fn === 'label_replace' ? (
          <RelabelForm b={b} onDone={add} />
        ) : fn === 'label_join' ? (
          <JoinForm b={b} onDone={add} />
        ) : (
          <SecondMetric b={b} fn={fn} onAdd={onAdd} />
        )}
      </Dialog>
    </Popover>
  );
}
