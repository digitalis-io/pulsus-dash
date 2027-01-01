/**
 * The box that makes a condition or changes one (SRF-084): the attributes at the left, at the right how to compare the chosen
 * one and its values with how many steps have each. What is pressed holds at once, and the chip outside says the same.
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, type JSX } from 'react';
import type { Groups, TraceAttribute, TraceTags } from '../../../api/traces';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Section } from '../../../kit/Section';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import { fieldWords } from '../../../traces/query/chips';
import { apply, onlyAs, whyNot, type Edit, type Place } from '../../../traces/query/edit';
import { isAttribute, takesSize, type Field } from '../../../traces/query/field';
import { readQuery, type Condition, type Reading } from '../../../traces/query/read';
import { areAlike, sameValue, type Value } from '../../../traces/query/value';
import browse from '../../explore/browse/browse.module.css';
import { HUES } from '../../explore/browse/hues';
import { Trays } from '../../explore/browse/Trays';
import { FieldTray, fieldGroups, type FieldGroup } from './FieldTray';
import { besides, hasFirst, listText, type Press } from './asks';
import { SizeForm, TextForm } from './ConditionForms';
import {
  chosen,
  conditionAt,
  held,
  placed,
  slotOf,
  ticked,
  type Make,
  type Op,
  type Slot,
} from './slot';
import { useCounts, valuesQuery, type FindScope } from './useFind';
import { ValueTray } from './ValueTray';
import styles from './FindPage.module.css';

const OPS: readonly Op[] = ['is', 'isNot', 'contains', 'size', 'has', 'hasNot'];

/** Makes all of these edits, or none: false, and why is said. */
export type OnEdit = (...edits: readonly Press[]) => boolean;

export interface ConditionBoxProps {
  readonly scope: FindScope;
  readonly reading: Reading;
  readonly tags: TraceTags | null;
  readonly tagsFailed: boolean;
  /** The condition that is changed; null: another one is made. */
  readonly at: Place | null;
  /** Of which `{ … }`. */
  readonly step: number;
  readonly onEdit: OnEdit;
  readonly onDone: () => void;
}

const fieldOf = (c: Condition | null): Field | null =>
  c === null || c.kind === 'first' ? null : c.field;

/** What every step has. */
const OWN: readonly Field[] = [
  { intrinsic: 'name' },
  { intrinsic: 'duration' },
  { intrinsic: 'trace:duration' },
  { intrinsic: 'status' },
  { intrinsic: 'kind' },
];
const isDuration = (f: Field): boolean =>
  'intrinsic' in f && (f.intrinsic === 'duration' || f.intrinsic === 'trace:duration');

export function ConditionBox(p: ConditionBoxProps): JSX.Element {
  const { reading, scope, tags } = p;
  const [field, setField] = useState<Field | null>(() => fieldOf(conditionAt(reading, p.at)));
  const [slot, setSlot] = useState<Slot>(() => slotOf(p.at, p.step));
  const [tab, setTab] = useState(field === null ? 'label' : 'value');
  const groups = useMemo<readonly FieldGroup[]>(
    () => [
      { title: tf('group.own'), fields: OWN.map((f) => ({ field: f })) },
      ...fieldGroups(tags?.tags ?? []),
    ],
    [tags],
  );
  // One more `{ … }` stands behind the others, once it has a condition.
  const [steps] = useState(reading.steps.length);
  const canOther = p.at === null && p.step === 0 && steps === 1;
  const isOther = canOther && slot.step === 1;
  const { step } = slot;
  const first: Edit = { do: 'add', condition: { kind: 'first' }, step };
  const canFirst = !hasFirst(reading, step) && !isOther && whyNot(reading, first) === null;

  return (
    <div className={cx(styles['conditionBox'])} data-condition-box="">
      {canOther && (
        <div className={cx(styles['whichStep'])}>
          <SegmentedControl
            label={tf('cond.where')}
            options={[
              { id: 'same', label: tf(hasFirst(reading, 0) ? 'cond.first' : 'cond.same') },
              { id: 'other', label: tf('cond.new') },
            ]}
            value={isOther ? 'other' : 'same'}
            onChange={(v) => {
              setSlot(slotOf(null, v === 'other' ? 1 : 0));
            }}
          />
          {isOther && <span>{tf('cond.new.note', { n: count(1000) })}</span>}
        </div>
      )}
      <Trays
        trays={[
          {
            id: 'label',
            title: tf('fields.title'),
            card: (
              <FieldTray
                groups={groups}
                isReading={tags === null && !p.tagsFailed}
                chosen={field}
                onChoose={(f) => {
                  setField(f);
                  setTab('value');
                }}
                onFirst={
                  canFirst
                    ? () => {
                        p.onEdit(first);
                        p.onDone();
                      }
                    : null
                }
              />
            ),
          },
          {
            id: 'value',
            title: tf('values.title'),
            card:
              field === null ? (
                <Section
                  hue={HUES.value}
                  heading="h3"
                  isFilled
                  title={<span>{tf('values.title')}</span>}
                  data-tray="value"
                >
                  <p className={cx(browse['state'])}>{tf('values.choose')}</p>
                </Section>
              ) : (
                <Values
                  key={`${JSON.stringify(field)} ${String(held(slot, field, reading).step)}`}
                  scope={scope}
                  reading={reading}
                  slot={slot}
                  field={field}
                  onEdit={p.onEdit}
                  onSlot={setSlot}
                />
              ),
          },
        ]}
        tabsLabel={tf('cond.title')}
        tab={tab}
        onTab={setTab}
        storageKey="pulsus-dash.traceBox"
        widthLabel={(a, b) => `${a}, ${b}`}
        heightLabel={tf('cond.title')}
        control={() => undefined}
      />
      <div className={cx(styles['boxFoot'])}>
        {p.tagsFailed && <span role="alert">{tf('fields.failed')}</span>}
        <Button variant="primary" onPress={p.onDone}>
          {tf('cond.done')}
        </Button>
      </div>
    </div>
  );
}

const ownOf = (c: Condition | null): readonly Value[] =>
  c?.kind === 'is' ? c.values.filter((v): v is Value => v !== null) : [];

/** How a field is compared, and with what. */
function Values(p: {
  readonly scope: FindScope;
  /** The query as it is. */
  readonly reading: Reading;
  readonly slot: Slot;
  readonly field: Field;
  readonly onEdit: OnEdit;
  readonly onSlot: (s: Slot) => void;
}): JSX.Element {
  const { field, slot } = p;
  // While its condition is out the box shows what it did with it, but for the ticks.
  const { reading, step, now, at, op: was } = held(slot, field, p.reading);
  const by: TraceAttribute | null = isAttribute(field) ? field : null;
  const values = useQuery(valuesQuery(p.scope, by));
  const ofFirst = hasFirst(reading, step);
  const counts = useCounts(
    p.scope,
    by,
    reading.kind === 'hand' ? null : besides(reading, step, field),
  );
  // What the first step hasn't got may still be on one inside the request.
  const inside = useCounts(
    p.scope,
    by !== null && 'key' in by ? by : null,
    ofFirst && by !== null ? listText(reading, by) : null,
  );

  const [asked, setOp] = useState<Op | null>(null);
  const op = asked ?? was ?? (isDuration(field) ? 'size' : 'is');

  /** Puts a condition, made of the one there is, in its place; null takes it out. */
  const put = (make: Make): void => {
    const to: { slot: Slot | null } = { slot: null };
    const isDone = p.onEdit((r) => {
      const own = placed(slot, field, r, make);
      to.slot = own?.slot ?? null;
      return own?.edit ?? null;
    });
    if (isDone && to.slot !== null) p.onSlot(to.slot);
  };
  const own = ownOf(now);
  const isNumber = (values.data?.values ?? []).some((v) =>
    ['int', 'float', 'duration'].includes(v.type),
  );
  const offered = OPS.filter((o) => {
    if (isDuration(field)) return o === 'size';
    const keyword = 'intrinsic' in field && field.intrinsic !== 'name';
    if (o === 'size') return takesSize(field) && (isNumber || op === 'size');
    if (o === 'contains') return !keyword;
    if (o === 'has' || o === 'hasNot') return 'key' in field;
    if (o === 'isNot') return areAlike(own);
    return true;
  });
  const choose = (next: Op): void => {
    setOp(next);
    put(chosen(field, next));
  };
  /** Whether it is known that no first step has it, and that other steps do. */
  const isInside = (v: Value): boolean => {
    if (!ofFirst || op !== 'is' || !('key' in field)) return false;
    const has = (g: Groups | undefined): boolean =>
      g?.rows.some((r) => r.count > 0 && sameValue(r.values[0] ?? null, v)) === true;
    const isWhole = counts.data?.completeness.truncated === false;
    return isWhole && !has(counts.data) && has(inside.data);
  };
  const toggle = (v: Value): void => {
    if (own.length > 0 || !isInside(v)) {
      put(ticked(field, v, op === 'isNot'));
      return;
    }
    // Of the first step it would find nothing: it is asked of any step of the request, in place of what was asked of the first.
    const out = at === null ? null : ({ do: 'remove', at } as const);
    const left = out === null ? reading : readQuery(apply(reading, out));
    const isDone = p.onEdit(out === null ? () => null : { on: reading.text, edit: out }, {
      do: 'only',
      condition: { kind: 'is', field, not: false, values: [v] },
    });
    if (isDone) p.onSlot(slotOf(null, onlyAs(left) === 'beside' ? left.steps.length : step));
  };
  const name = fieldWords(field);
  const above = offered.length > 1 && (
    <div className={cx(browse['sides'], styles['ops'])}>
      <SegmentedControl
        label={tf('op.label')}
        options={offered.map((o) => ({ id: o, label: tf(`op.${o}`) }))}
        value={op}
        onChange={choose}
      />
    </div>
  );
  if (op === 'is' || op === 'isNot')
    return (
      <ValueTray
        name={name}
        above={above}
        field={field}
        values={values}
        counts={counts.data ?? null}
        inside={ofFirst && op === 'is' ? (inside.data ?? null) : null}
        chosen={own}
        isNot={op === 'isNot'}
        onToggle={toggle}
      />
    );
  return (
    <Section
      hue={HUES.value}
      heading="h3"
      isFilled
      title={<span>{name}</span>}
      data-tray="value"
      aria-label={name}
    >
      {above}
      <div className={cx(browse['state'])}>
        {op === 'has' || op === 'hasNot' ? (
          <p>{tf(op === 'has' ? 'cond.has' : 'cond.hasNot')}</p>
        ) : op === 'contains' ? (
          <TextForm
            text={now?.kind === 'contains' ? now.text : ''}
            onText={(text) => {
              put(() => ({ kind: 'contains', field, not: false, text }));
            }}
          />
        ) : (
          <SizeForm
            isDuration={isDuration(field)}
            field={field}
            now={now?.kind === 'range' ? now : null}
            onRange={(range) => {
              put(() => range);
            }}
          />
        )}
      </div>
    </Section>
  );
}
