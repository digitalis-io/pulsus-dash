/**
 * A column's `Filter…` popover (T22-026, T22 §4.7.2; #414): the operator (contains, regex,
 * comparison, between, expression) and its operands, Apply and Clear. The view's inline error
 * for the column's filter (an invalid regex or expression) shows under the operands; the filter
 * stays applied and filters nothing until it is fixed.
 */
import { useState, type JSX, type RefObject } from 'react';
import { tp } from '../../boards/t';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import type { TableField } from '../../vis/table/model';
import type { Cmp, ColumnFilter } from '../../vis/table/view';
import styles from './TablePanel.module.css';

type Op = ColumnFilter['op'];
/** The most renamed columns the expression's hint names. */
const MAX_NAMES = 6;

const OPS: readonly { id: Op; label: string }[] = [
  { id: 'contains', label: t('table.op.contains') },
  { id: 'regex', label: t('table.op.regex') },
  { id: 'cmp', label: t('table.op.cmp') },
  { id: 'between', label: t('table.op.between') },
  { id: 'expr', label: t('table.op.expr') },
];

const CMPS: readonly { id: Cmp; label: string }[] = [
  { id: '>', label: '>' },
  { id: '>=', label: '≥' },
  { id: '<', label: '<' },
  { id: '<=', label: '≤' },
  { id: '=', label: '=' },
  { id: '!=', label: '≠' },
];

export interface FilterPopoverProps {
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly field: TableField;
  readonly current: ColumnFilter | null;
  readonly error: string | null;
  /** The renamed columns: an expression names a column by its id, not by its header. */
  readonly renamed: readonly TableField[];
  /** The new filter, or null to clear the column's. */
  readonly onApply: (f: ColumnFilter | null) => void;
  readonly onClose: () => void;
}

const num = (s: string): number | null => {
  const v = Number(s.trim());
  return s.trim() === '' || !Number.isFinite(v) ? null : v;
};

export function FilterPopover({
  triggerRef,
  field,
  current,
  error,
  renamed,
  onApply,
  onClose,
}: FilterPopoverProps): JSX.Element {
  const numeric = field.type === 'number' || field.type === 'time';
  const [op, setOp] = useState<Op>(current?.op ?? (numeric ? 'cmp' : 'contains'));
  const [text, setText] = useState(
    current?.op === 'contains' ? current.text : current?.op === 'regex' ? current.pattern : '',
  );
  const [cmp, setCmp] = useState<Cmp>(current?.op === 'cmp' ? current.cmp : '>');
  const [value, setValue] = useState(current?.op === 'cmp' ? String(current.value) : '');
  const [from, setFrom] = useState(current?.op === 'between' ? String(current.from) : '');
  const [to, setTo] = useState(current?.op === 'between' ? String(current.to) : '');
  const [expr, setExpr] = useState(current?.op === 'expr' ? current.expr : '');
  const id = field.id;

  /** The filter the fields describe; null while one is incomplete. */
  const built = ((): ColumnFilter | null => {
    switch (op) {
      case 'contains':
        return { field: id, op, text };
      case 'regex':
        return text === '' ? null : { field: id, op, pattern: text };
      case 'cmp': {
        const v = num(value);
        return v === null ? null : { field: id, op, cmp, value: v };
      }
      case 'between': {
        const a = num(from);
        const b = num(to);
        return a === null || b === null ? null : { field: id, op, from: a, to: b };
      }
      case 'expr':
        return expr.trim() === '' ? null : { field: id, op, expr };
    }
  })();

  return (
    <Popover
      triggerRef={triggerRef}
      isOpen
      placement="bottom start"
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog
        aria-label={t('table.filterOf', { header: field.header })}
        className={cx(styles['filter'])}
      >
        <form
          className={cx(styles['filterForm'])}
          onSubmit={(e) => {
            e.preventDefault();
            if (built !== null) onApply(built);
          }}
        >
          <Select
            label={t('table.op')}
            value={op}
            options={OPS}
            onChange={(o) => {
              setOp(o);
            }}
          />
          {(op === 'contains' || op === 'regex') && (
            <TextField
              label={op === 'contains' ? t('table.op.contains') : t('table.pattern')}
              value={text}
              onChange={setText}
              mono={op === 'regex'}
              autoFocus
            />
          )}
          {op === 'cmp' && (
            <div className={cx(styles['filterRow'])}>
              <Select label={t('table.op.cmp')} value={cmp} options={CMPS} onChange={setCmp} />
              <TextField
                label={t('table.value')}
                value={value}
                onChange={setValue}
                inputMode="decimal"
                autoFocus
              />
            </div>
          )}
          {op === 'between' && (
            <div className={cx(styles['filterRow'])}>
              <TextField
                label={t('table.from')}
                value={from}
                onChange={setFrom}
                inputMode="decimal"
              />
              <TextField label={t('table.to')} value={to} onChange={setTo} inputMode="decimal" />
            </div>
          )}
          {op === 'expr' && (
            <TextField
              label={t('table.op.expr')}
              value={expr}
              onChange={setExpr}
              mono
              placeholder={t('table.exprHint')}
              autoFocus
            />
          )}
          {op === 'expr' && renamed.length > 0 && (
            <p className={cx(styles['filterHint'])}>
              {tp('table.exprNames', {
                names: renamed
                  .slice(0, MAX_NAMES)
                  .map((f) => `\`${f.id}\` (${f.header})`)
                  .join(', '),
              })}
            </p>
          )}
          {error !== null && (
            <p className={cx(styles['filterError'])} role="alert">
              {error}
            </p>
          )}
          <div className={cx(styles['filterActions'])}>
            <Button
              variant="ghost"
              onPress={() => {
                onApply(null);
              }}
            >
              {t('table.clear')}
            </Button>
            <Button variant="primary" type="submit" isDisabled={built === null}>
              {t('table.apply')}
            </Button>
          </div>
        </form>
      </Dialog>
    </Popover>
  );
}
