/** Labels to fill in (#764): a route's matchers, and an alert's labels in Try it. */
import type { JSX } from 'react';
import type { RoutingDestinations } from '../../../api/types';
import { OPS, type Matcher } from '../../../alerts/routing/form';
import { tr } from '../../../alerts/routing/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { IconButton } from '../../../kit/IconButton';
import { Select } from '../../../kit/Select';
import { SuggestField } from '../../../kit/SuggestField';
import base from '../contacts/Contacts.module.css';
import styles from './Routing.module.css';

/** A label, with a key of its own where rows come and go around the one being typed in. */
export type Row = Matcher & { readonly key?: string };

export const EMPTY: Matcher = { name: '', op: '=', value: '' };

const suggest = (values: readonly string[] = []) => values.map((v) => ({ id: v, text: v }));

export function LabelRows(p: {
  readonly rows: readonly Row[];
  /** With an operator: a matcher. */
  readonly ops?: boolean;
  /** Names with their values, as suggestions. */
  readonly labels: RoutingDestinations['labels'];
  readonly errorAt?: (field: string) => string | null;
  readonly hint?: (name: string) => string;
  /** The field changed: `matchers/<i>/<member>`, or `matchers`. */
  readonly onChange: (rows: readonly Row[], field: string) => void;
}): JSX.Element {
  const { rows, labels } = p;
  const field = (i: number, k: 'name' | 'value'): JSX.Element => {
    const at = `matchers/${String(i)}/${k}`;
    const row = rows[i] ?? EMPTY;
    return (
      <div data-field={`|${at}`}>
        <SuggestField
          label={tr(k === 'name' ? 'label' : 'value', { n: i + 1 })}
          mono
          value={row[k]}
          placeholder={k === 'value' ? (p.hint?.(row.name) ?? '') : ''}
          items={suggest(
            k === 'name'
              ? labels.map((l) => l.name)
              : labels.find((l) => l.name === row.name)?.values,
          )}
          onChange={(v) => {
            p.onChange(rows.with(i, { ...row, [k]: v }), at);
          }}
          error={p.errorAt?.(at) ?? null}
        />
      </div>
    );
  };
  return (
    <div className={cx(base['field'])} data-field="|matchers">
      {rows.map((m, i) => (
        <div key={m.key ?? i} className={cx(styles['label'])}>
          {field(i, 'name')}
          {p.ops === true && (
            <Select
              label={tr('op', { n: i + 1 })}
              value={m.op}
              options={OPS.map((o) => ({ id: o, label: tr(`op.${o}`) }))}
              onChange={(op) => {
                p.onChange(rows.with(i, { ...m, op }), `matchers/${String(i)}/value`);
              }}
            />
          )}
          {field(i, 'value')}
          <IconButton
            icon="x"
            aria-label={tr('removeLabel', { n: i + 1 })}
            onPress={() => {
              p.onChange(
                rows.filter((_, j) => j !== i),
                'matchers',
              );
            }}
          />
        </div>
      ))}
      <div className={cx(base['line'])}>
        <Button
          variant="ghost"
          className={cx(base['quiet'])}
          onPress={() => {
            p.onChange([...rows, EMPTY], '-');
          }}
        >
          <Icon name="plus" />
          {tr('addLabel')}
        </Button>
        {p.ops === true && rows.length === 0 && (
          <span className={cx(base['hint'])}>{tr('form.every')}</span>
        )}
      </div>
    </div>
  );
}
