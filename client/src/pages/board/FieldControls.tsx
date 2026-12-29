/**
 * The controls of a field's properties (#565 part A, #888; T28 §4.2, VIZ-140): one for each, checked by the
 * board validator before anything is stored. The Overrides section's cards and a table column's own
 * popover (`ColumnFormatPopover`) share them.
 */
import { useMemo, useState, type JSX } from 'react';
import type { FieldProps } from '../../api/types';
import { COLOUR_TOKENS, type ColourToken } from '../../boards/fields';
import { withoutProp, type FieldPropId } from '../../boards/fieldsEditor';
import { tp } from '../../boards/t';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select, type SelectOption } from '../../kit/Select';
import { Stepper } from '../../kit/Stepper';
import { ColourField } from './ColourField';
import styles from './FieldsSection.module.css';
import { ControlError, parseNumberText, Segmented, TextControl, type Parsed } from './StyleFields';
import { columnUnitChoices, unitChoices, unitName } from './UnitField';

const SIDES = ['left', 'right', 'hidden'] as const;

export const propName = (id: FieldPropId): string =>
  id === 'colour' || id === 'mappings' ? tp(`editor.fields.${id}`) : t(`editor.fields.${id}`);

/** The choice of no unit of its own. */
const NONE = 'none-of-its-own';

/** An override's unit: one of the catalogue, or a custom one, which waits for its suffix. */
function UnitControl(p: {
  readonly value: FieldProps['unit'];
  readonly error: string | null;
  readonly readOnly: boolean;
  /** A table column's, which can be a date. */
  readonly column: boolean;
  /** The name of having no unit of its own, as a choice; absent: the unit is removed elsewhere. */
  readonly none: string | null;
  readonly onCommit: (v: FieldProps['unit'] | null | 'invalid', typing: boolean) => void;
}): JSX.Element {
  const { column, none } = p;
  const choices = useMemo(
    (): SelectOption<string>[] => [
      ...(none === null ? [] : [{ id: NONE, label: none }]),
      ...(column ? columnUnitChoices() : unitChoices()),
    ],
    [column, none],
  );
  const [custom, setCustom] = useState(p.value?.id === 'custom');
  const [seen, setSeen] = useState(p.value);
  if (seen !== p.value) {
    setSeen(p.value);
    setCustom(p.value?.id === 'custom');
  }
  // What the chart shows while the suffix is missing.
  const kept =
    !custom || p.value === undefined
      ? null
      : p.value.id !== 'custom'
        ? unitName(p.value)
        : p.error === null
          ? null
          : (p.value.suffix ?? null);
  return (
    <>
      <Select<string>
        label={propName('unit')}
        value={custom ? 'custom' : (p.value?.id ?? (none === null ? null : NONE))}
        placeholder={t('editor.fields.choose')}
        options={choices}
        isDisabled={p.readOnly}
        error={custom ? null : p.error}
        onChange={(id) => {
          setCustom(id === 'custom');
          if (id === NONE) p.onCommit(null, false);
          else if (id !== 'custom') p.onCommit({ id }, false);
        }}
      />
      {custom && (
        <TextControl<string>
          label={t('editor.unit.suffix')}
          value={p.value?.suffix ?? null}
          format={(v) => v}
          parse={(s) => (s === '' ? null : s)}
          error={p.error}
          readOnly={p.readOnly}
          onCommit={(v) => {
            p.onCommit(v === null ? 'invalid' : { id: 'custom', suffix: v }, true);
          }}
        />
      )}
      {kept !== null && (
        <p className={cx(styles['note'])}>{t('editor.fields.unitKept', { unit: kept })}</p>
      )}
    </>
  );
}

/** A value that was not applied: its message, the value when it can be one, and what it replaces. */
interface Refused {
  readonly message: string;
  readonly value?: unknown;
  readonly at: unknown;
}

/**
 * The edits of one list of properties: a valid value goes to `onSet`; a refused one keeps its
 * message and waits, and is applied with the next edit that makes it valid (Min 20 over Max 10,
 * once Max is raised or removed).
 */
export function usePropEdits(p: {
  readonly set: FieldProps;
  readonly check: (next: FieldProps) => string | null;
  /** `removed`: the property whose control goes with this edit. */
  readonly onSet: (next: FieldProps, typing: boolean, removed?: FieldPropId) => void;
}) {
  const { set } = p;
  const [refused, setRefused] = useState<Partial<Record<FieldPropId, Refused>>>({});
  /** The refusals but `id`'s, without those whose stored value has changed since. */
  const others = (id: FieldPropId): [FieldPropId, Refused][] =>
    (Object.entries(refused) as [FieldPropId, Refused][]).filter(
      ([k, r]) => k !== id && r.at === set[k],
    );
  const settle = (
    start: FieldProps,
    left: [FieldPropId, Refused][],
    typing: boolean,
    removed?: FieldPropId,
  ): void => {
    let next = start;
    const still = left.filter(([k, r]) => {
      if (r.value === undefined) return true;
      const tried: FieldProps = { ...next, [k]: r.value };
      if (p.check(tried) !== null) return true;
      next = tried;
      return false;
    });
    setRefused(Object.fromEntries(still));
    p.onSet(next, typing, removed);
  };
  return {
    errorOf: (id: FieldPropId): string | null => {
      const r = refused[id];
      return r !== undefined && r.at === set[id] ? r.message : null;
    },
    commit: (id: FieldPropId, v: unknown, typing: boolean): void => {
      const left = others(id);
      const refuse = (r: Omit<Refused, 'at'>): void => {
        setRefused(Object.fromEntries([...left, [id, { ...r, at: set[id] }]]));
      };
      if (v === 'invalid') {
        refuse({
          message: t(id === 'unit' ? 'field.board.unit.suffix.invalid' : 'editor.options.number'),
        });
        return;
      }
      const next: FieldProps = v === null ? withoutProp(set, id) : { ...set, [id]: v };
      const message = v === null ? null : p.check(next);
      if (message === null) settle(next, left, typing);
      else refuse({ message, value: v });
    },
    remove: (id: FieldPropId): void => {
      settle(withoutProp(set, id), others(id), false, id);
    },
  };
}

/** One property's control; the style has its own (`OwnStyle`). */
export function PropControl(p: {
  readonly id: Exclude<FieldPropId, 'style'>;
  readonly set: FieldProps;
  readonly error: string | null;
  readonly readOnly: boolean;
  /** Of a table's column: its unit can be a date. */
  readonly column?: boolean;
  /** Instead of the property's own label. */
  readonly label?: string;
  /** Of a text or a number that isn't set. */
  readonly placeholder?: string;
  /** `UnitControl`'s `none`. */
  readonly none?: string;
  /** The colours to choose from, and where the chosen one doesn't show. */
  readonly tokens?: readonly ColourToken[];
  readonly note?: string | null;
  readonly onCommit: (id: FieldPropId, v: unknown, typing: boolean) => void;
}): JSX.Element {
  const { id, set, readOnly, error: shown } = p;
  const commit = (v: unknown, typing: boolean): void => {
    p.onCommit(id, v, typing);
  };
  const label = p.label ?? propName(id);
  const text = { label, error: shown, readOnly } as const;
  switch (id) {
    case 'colour':
      return (
        <>
          <ColourField
            label={label}
            tokens={p.tokens ?? COLOUR_TOKENS}
            value={set.colour?.token ?? null}
            readOnly={readOnly}
            note={p.note ?? null}
            onChange={(c) => {
              commit(c, false);
            }}
          />
          <ControlError error={shown} />
        </>
      );
    case 'mappings': {
      const n = set.mappings?.length ?? 0;
      return (
        <>
          <span className={cx(styles['mapped'])}>
            <span>{label}</span>
            <span className={cx(styles['note'])}>
              {n === 0
                ? tp('editor.fields.mappings.none')
                : tp(n === 1 ? 'editor.fields.mappings.one' : 'editor.fields.mappings.n', { n })}
            </span>
          </span>
          <ControlError error={shown} />
        </>
      );
    }
    case 'unit':
      return (
        <UnitControl
          value={set.unit}
          error={shown}
          readOnly={readOnly}
          column={p.column === true}
          none={p.none ?? null}
          onCommit={commit}
        />
      );
    case 'decimals':
      return (
        <Stepper
          label={label}
          value={set.decimals ?? null}
          placeholder={0}
          placeholderText={p.placeholder ?? t('editor.style.auto')}
          step={1}
          min={0}
          max={10}
          error={shown}
          isDisabled={readOnly}
          onCommit={(v, x) => {
            commit(v, x.typing);
          }}
        />
      );
    case 'min':
    case 'max':
      return (
        <TextControl<number>
          {...text}
          value={set[id] ?? null}
          format={String}
          parse={parseNumberText}
          placeholder={p.placeholder ?? t('editor.style.auto')}
          onCommit={(v: Parsed<number>) => {
            commit(v, true);
          }}
        />
      );
    case 'noValue':
    case 'displayName':
      return (
        <TextControl<string>
          {...text}
          value={set[id] ?? null}
          format={(v) => v}
          parse={(s) => (s === '' ? null : s)}
          placeholder={p.placeholder ?? (id === 'noValue' ? '—' : t('editor.fields.namePattern'))}
          onCommit={(v) => {
            commit(v, true);
          }}
        />
      );
    case 'axisPlacement':
      return (
        <>
          <Segmented label={label}>
            <SegmentedControl
              label={label}
              options={SIDES.map((side) => ({
                id: side,
                label: t(
                  side === 'hidden' ? 'editor.fields.axis.hidden' : `editor.style.axis.${side}`,
                ),
              }))}
              value={set.axisPlacement ?? null}
              isDisabled={readOnly}
              onChange={(v) => {
                commit(v, false);
              }}
            />
          </Segmented>
          <ControlError error={shown} />
        </>
      );
  }
}
