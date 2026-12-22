/** The fields of a route, or of the alerts that match none (#764 §4.1). */
import type { JSX } from 'react';
import type { RoutingDestinations } from '../../../api/types';
import type { ContactError } from '../../../alerts/contacts/errors';
import {
  GROUPS,
  TIMINGS,
  type Effective,
  type RouteForm as Form,
} from '../../../alerts/routing/form';
import { perText, pointOf, type Known } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import { Checkbox } from '../../../kit/Checkbox';
import { cx } from '../../../kit/cx';
import { Select } from '../../../kit/Select';
import { TextField } from '../../../kit/TextField';
import base from '../contacts/Contacts.module.css';
import { LabelRows } from './LabelRows';

/** Send to's first choice: no contact point is stored. */
const SAME = '@';

export function RouteForm(p: {
  readonly form: Form;
  readonly root: boolean;
  readonly above: Effective;
  readonly known: Known;
  readonly labels: RoutingDestinations['labels'];
  readonly errors: readonly ContactError[];
  readonly onChange: (f: Partial<Form>, field: string) => void;
}): JSX.Element {
  const { form: f, root, above, known } = p;
  const errorAt = (field: string): string | null =>
    p.errors.find((e) => e.field === field)?.text ?? null;
  const text = (
    k: 'name' | 'labels' | (typeof TIMINGS)[number],
    at: string = k,
    placeholder = '',
  ): JSX.Element => (
    <div key={k} data-field={`|${at}`}>
      <TextField
        label={tr(`form.${k}`)}
        value={f[k]}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(v) => {
          p.onChange({ [k]: v }, at);
        }}
        error={errorAt(at)}
      />
    </div>
  );
  const now = pointOf(known, root ? null : above.receiver);
  const same = !root
    ? 'same'
    : now.why === 'no_default'
      ? 'noDefault'
      : now.uid === null
        ? 'unknownDefault'
        : 'default';
  const uids = known.items.map((x) => x.uid);
  if (f.receiver !== null && !uids.includes(f.receiver)) uids.push(f.receiver);
  return (
    <>
      {!root && (
        <LabelRows
          rows={f.matchers}
          ops
          labels={p.labels}
          errorAt={errorAt}
          onChange={(matchers, at) => {
            p.onChange({ matchers }, at);
          }}
        />
      )}
      <div className={cx(base['fields'])}>
        <div data-field="|receiver">
          <Select
            label={tr('form.sendTo')}
            value={f.receiver ?? SAME}
            options={[
              { id: SAME, label: tr(`form.${same}`, { name: now.name }) },
              ...uids.map((id) => {
                const { name, why } = pointOf(known, id);
                const label = why === undefined ? name : tr('form.cannotSend', { name });
                return { id, label };
              }),
            ]}
            onChange={(uid) => {
              p.onChange({ receiver: uid === SAME ? null : uid }, 'receiver');
            }}
            error={errorAt('receiver')}
          />
        </div>
        <div {...(f.group === 'labels' ? {} : { 'data-field': '|groupBy' })}>
          <Select
            label={tr('per')}
            value={f.group}
            options={GROUPS.map((g) => ({
              id: g,
              label: tr(root && g === 'same' ? 'per.unset' : `per.${g}`, {
                name: perText(above.groupBy),
              }),
            }))}
            onChange={(group) => {
              p.onChange({ group }, 'groupBy');
            }}
            error={f.group === 'labels' ? null : errorAt('groupBy')}
          />
        </div>
        {f.group === 'labels' && text('labels', 'groupBy', 'service, cluster')}
        {TIMINGS.map((k) =>
          text(k, k, tr(root ? 'form.unset' : 'form.above', { value: above[k] })),
        )}
        {!root && text('name')}
      </div>
      {!root && (
        <Checkbox
          isSelected={f.continue}
          onChange={(on) => {
            p.onChange({ continue: on }, 'continue');
          }}
        >
          {tr('form.continue')}
        </Checkbox>
      )}
    </>
  );
}
