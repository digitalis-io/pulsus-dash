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
import { SegmentedControl } from '../../../kit/SegmentedControl';
import { fieldWords } from '../../../traces/query/chips';
import { onlyAs, whyNot, type Edit, type Place } from '../../../traces/query/edit';
import { isAttribute, sameField, takesSize, type Field } from '../../../traces/query/field';
import type { Condition, Reading } from '../../../traces/query/read';
import { areAlike, sameValue, type Value } from '../../../traces/query/value';
import browse from '../../explore/browse/browse.module.css';
import { Trays } from '../../explore/browse/Trays';
import { FieldTray, fieldGroups, type FieldGroup } from './FieldTray';
import { besides, hasFirst, listText } from './asks';
import { SizeForm, TextForm } from './ConditionForms';
import { useCounts, valuesQuery, type FindScope } from './useFind';
import { ValueTray } from './ValueTray';
import styles from './FindPage.module.css';

type Op = 'is' | 'isNot' | 'contains' | 'size' | 'has' | 'hasNot';
const OPS: readonly Op[] = ['is', 'isNot', 'contains', 'size', 'has', 'hasNot'];

/**
 * An edit of the query, or what makes one of the query as it is by then: two quick presses may come before the page has drawn
 * the first.
 */
export type OnEdit = (e: Edit | ((r: Reading) => Edit | null)) => void;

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

const conditionAt = (r: Reading, at: Place | null): Condition | null => {
  const i = at === null ? undefined : r.steps[at.step]?.items[at.item];
  return i?.kind === 'condition' ? i.condition : null;
};
const fieldOf = (c: Condition | null): Field | null =>
  c === null || c.kind === 'first' ? null : c.field;

function opOf(c: Condition | null): Op | null {
  if (c === null || c.kind === 'first' || c.kind === 'matches') return null;
  if (c.kind === 'range') return 'size';
  if (c.kind === 'contains') return c.not ? null : 'contains';
  if (c.values.length === 1 && c.values[0] === null) return c.not ? 'has' : 'hasNot';
  return c.not ? 'isNot' : 'is';
}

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
  const [isOther, setOther] = useState(false);
  const [field, setField] = useState<Field | null>(() => fieldOf(conditionAt(reading, p.at)));
  // The one it was opened for; once that is taken out, whatever stands in its place is another one.
  const [at, setAt] = useState(p.at);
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
  const step = isOther ? steps : p.step;
  const first: Edit = { do: 'add', condition: { kind: 'first' }, step };
  const canFirst = !hasFirst(reading, step) && !isOther && whyNot(reading, first) === null;

  return (
    <div className={cx(styles['conditionBox'])} data-condition-box="">
      {p.at === null && p.step === 0 && steps === 1 && (
        <div className={cx(styles['whichStep'])}>
          <SegmentedControl
            label={tf('cond.where')}
            options={[
              { id: 'same', label: tf(hasFirst(reading, 0) ? 'cond.first' : 'cond.same') },
              { id: 'other', label: tf('cond.new') },
            ]}
            value={isOther ? 'other' : 'same'}
            onChange={(v) => {
              setOther(v === 'other');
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
                <section className={cx(browse['tray'])} data-kind="value" data-tray="value">
                  <p className={cx(browse['state'])}>{tf('values.choose')}</p>
                </section>
              ) : (
                <Values
                  key={`${JSON.stringify(field)} ${String(step)}`}
                  scope={scope}
                  reading={reading}
                  field={field}
                  at={
                    at !== null &&
                    sameField(fieldOf(conditionAt(reading, at)) ?? { intrinsic: 'span:id' }, field)
                      ? at
                      : null
                  }
                  step={step}
                  onEdit={p.onEdit}
                  onGone={() => {
                    setAt(null);
                  }}
                  onBeside={() => {
                    setOther(true);
                  }}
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

/** Where the condition on a field is that can be changed here: the one the box was opened for, else the first of its step. */
function placeOf(r: Reading, step: number, field: Field, at: Place | null): Place | null {
  if (at !== null) return at;
  const item = (r.steps[step]?.items ?? []).findIndex(
    (i) =>
      i.kind === 'condition' &&
      !i.variable &&
      i.condition.kind !== 'first' &&
      sameField(i.condition.field, field) &&
      opOf(i.condition) !== null,
  );
  return item < 0 ? null : { step, item };
}
const ownOf = (c: Condition | null): readonly Value[] =>
  c?.kind === 'is' ? c.values.filter((v): v is Value => v !== null) : [];

/** How a field is compared, and with what. */
function Values(p: {
  readonly scope: FindScope;
  readonly reading: Reading;
  readonly field: Field;
  readonly at: Place | null;
  readonly step: number;
  readonly onEdit: OnEdit;
  /** The condition was taken out. */
  readonly onGone: () => void;
  /** The condition went into a step of its own. */
  readonly onBeside: () => void;
}): JSX.Element {
  const { reading, field, step } = p;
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

  const at = placeOf(reading, step, field, p.at);
  const now = conditionAt(reading, at);
  const [chosen, setOp] = useState<Op | null>(null);
  const op = chosen ?? opOf(now) ?? (isDuration(field) ? 'size' : 'is');

  /** Puts a condition, made of the one there is, in its place; null takes it out. */
  const put = (make: (now: Condition | null) => Condition | null): void => {
    p.onEdit((r) => {
      const place = placeOf(r, step, field, p.at);
      const condition = make(conditionAt(r, place));
      if (condition === null) {
        if (place === null) return null;
        p.onGone();
        return { do: 'remove', at: place };
      }
      if (place !== null) return { do: 'replace', at: place, condition };
      if (r.steps[step] === undefined && r.kind !== 'empty')
        return { do: 'addStep', conditions: [condition] };
      return { do: 'add', condition, step };
    });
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
    const is = (not: boolean, all: readonly (Value | null)[]): Condition => ({
      kind: 'is',
      field,
      not,
      values: all,
    });
    // What there is stays until a value is chosen, a text or a size: nothing else could take its place yet.
    put((was) => {
      if (next === 'has' || next === 'hasNot') return is(next === 'has', [null]);
      const values = ownOf(was);
      return values.length > 0 && (next === 'is' || next === 'isNot')
        ? is(next === 'isNot', values)
        : was;
    });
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
    if (own.length === 0 && isInside(v)) {
      // Of the first step it would find nothing: it is asked of any step of the request.
      if (onlyAs(reading) === 'beside') p.onBeside();
      p.onEdit({ do: 'only', condition: { kind: 'is', field, not: false, values: [v] } });
      return;
    }
    put((was) => {
      const old = ownOf(was);
      const rest = old.filter((x) => !sameValue(x, v));
      const values = rest.length < old.length ? rest : [...old, v];
      return values.length === 0 ? null : { kind: 'is', field, not: op === 'isNot', values };
    });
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
    <section className={cx(browse['tray'])} data-kind="value" data-tray="value" aria-label={name}>
      <header className={cx(browse['head'])}>
        <h3 className={cx(browse['title'])}>
          <span>{name}</span>
        </h3>
      </header>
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
    </section>
  );
}
