/**
 * The groups of a line's style that both the panel and one override set (T27 §4.4, T28 §4.2, VIZ-149,
 * #411, #565): Graph, Line, Fill, Stack, Points and Missing data, over the option keys `options`.
 *
 * - **The panel** (`inherited` null) shows the default of what is not stored, and stores non-defaults
 *   only (`withOptions`).
 * - **An override's card** (`inherited`: what each series it matches is drawn with otherwise) stores
 *   every choice as made, a default too (`withOwn`). What it does not store it shows as it is now: a
 *   segment outlined, a select's "Now: …", a field's placeholder; "Mixed" where its series differ.
 *   Choosing the value shown stores it. A control that needs another stores that one with itself: a
 *   gradient the opacity shown, a dash its line style.
 *
 * `write` checks an edit and says why it is refused; the message shows under the control and the
 * value stays as it was.
 */
import { Fragment, useId, useState, type JSX, type ReactNode } from 'react';
import type { VisOptions } from '../../api/types';
import {
  DEFAULT_CONNECT_BELOW_MS,
  formatSpan,
  GROUP_KEYS,
  groupStored,
  LINE_DEFAULTS,
  nullsChoice,
  ownModified,
  parseSpan,
  sharedValue,
  withNulls,
  withOptions,
  withoutKeys,
  withOwn,
  type NullsChoice,
  type OwnGroupId,
} from '../../boards/styleEditor';
import { t, type MessageId } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl, type SegmentedOption } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { Slider } from '../../kit/Slider';
import { Stepper } from '../../kit/Stepper';
import { ControlError, Note, Segmented, StyleGroup, TextControl, type Parsed } from './StyleFields';
import { InterpolationGlyph } from './StyleGlyphs';
import styles from './StyleSection.module.css';

type OptionKey = keyof VisOptions;
type Patch = Partial<Record<OptionKey, unknown>>;

export interface StyleGroupsProps {
  /** The stored keys: the panel's options, or the override's style. */
  readonly options: VisOptions | undefined;
  /** What each matched series is drawn with without this override; null on the panel. */
  readonly inherited: readonly VisOptions[] | null;
  /** The query's missing-data default from the preview's answer; null before one. */
  readonly implicitNulls: 'gap' | 'zero' | null;
  readonly groups: readonly OwnGroupId[];
  readonly readOnly: boolean;
  /** The save error of a key, mapped. */
  readonly errorAt: (key: OptionKey) => string | null;
  /** Stores `next`, or says why it is refused. */
  readonly write: (next: VisOptions | undefined, typing: boolean) => string | null;
}

const INTERPOLATIONS = ['linear', 'smooth', 'stepBefore', 'stepAfter'] as const;
const DASH = [8, 4] as const;

/** The group of each control that keeps an error (`reset` belongs to none). */
const CONTROL_GROUP: Readonly<Record<string, OwnGroupId>> = {
  drawStyle: 'graph',
  barWidth: 'graph',
  barAlignment: 'graph',
  transform: 'graph',
  lineInterpolation: 'line',
  lineWidth: 'line',
  lineStyle: 'line',
  dashOn: 'line',
  dashOff: 'line',
  fillOpacity: 'fill',
  gradientMode: 'fill',
  stack: 'stack',
  stackGroup: 'stack',
  showPoints: 'points',
  pointSize: 'points',
  nulls: 'missing',
  connectBelow: 'missing',
  gapAbove: 'missing',
};

/** What the Dash and Gap fields read: a number, or null for a blank field. */
export type DashFields = readonly [number | null, number | null];

/**
 * The stored `dash` for the two fields: removed when both are blank, else each blank field takes
 * its placeholder (#411 review r1).
 */
export function dashOf(
  f: DashFields,
  blank: readonly [number, number] = DASH,
): [number, number] | undefined {
  return f[0] === null && f[1] === null ? undefined : [f[0] ?? blank[0], f[1] ?? blank[1]];
}

const sameDash = (a: readonly number[] | undefined, b: readonly number[] | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1]);

/** The label of choice `id` of a group of choices, `editor.style.<group>.<id>`. */
const labelOf = (group: string, id: string): string =>
  t(`editor.style.${group}.${id}` as MessageId);

/** The options of a segmented or select control, labelled from `editor.style.<group>.<id>`. */
export function choices<K extends string>(group: string, ids: readonly K[]) {
  return ids.map((id) => ({ id, label: labelOf(group, id) }));
}

/** A duration field's text: blank → null, `parseSpan`, else invalid. */
const parseSpanText = (s: string): Parsed<number> =>
  s.trim() === '' ? null : (parseSpan(s.trim()) ?? 'invalid');

/** A segmented choice: the stored value filled; in a card, the value in use outlined. */
function Choice<K extends string>(p: {
  readonly label: string;
  readonly options: readonly SegmentedOption<K>[];
  readonly stored: K | null;
  /** In use without the card's own value; `mixed` where its series differ; absent on the panel. */
  readonly now?: K | 'mixed' | null;
  readonly readOnly: boolean;
  readonly onChange: (v: K) => void;
  readonly onReselect?: (v: K) => void;
}): JSX.Element {
  const nowId = useId();
  const now = p.stored === null ? p.now : undefined;
  return (
    <Segmented
      label={p.label}
      {...(now === 'mixed' ? { aside: t('editor.style.mixed'), asideId: nowId } : {})}
    >
      <SegmentedControl
        label={p.label}
        options={
          now === undefined || now === null
            ? p.options
            : p.options.map((o) =>
                now === 'mixed'
                  ? { ...o, describedBy: nowId }
                  : o.id === now
                    ? { ...o, isCurrent: true, describedBy: nowId }
                    : o,
              )
        }
        value={p.stored}
        isDisabled={p.readOnly}
        onChange={p.onChange}
        {...(p.onReselect === undefined ? {} : { onReselect: p.onReselect })}
      />
      {now !== undefined && now !== 'mixed' && (
        <span id={nowId} hidden>
          {t('editor.style.inUse')}
        </span>
      )}
    </Segmented>
  );
}

export function StyleGroups(p: StyleGroupsProps): JSX.Element {
  const { options: o, inherited, readOnly } = p;
  const card = inherited !== null;
  const bases: readonly VisOptions[] = inherited ?? [{}];
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  // Each group's resets: its controls remount, so their text shows the reset draft (#411 r1).
  const [resets, setResets] = useState<Readonly<Partial<Record<OwnGroupId, number>>>>({});
  // The Dash and Gap fields as typed; a stored `dash` they do not make (Reset, a style change)
  // replaces them.
  const baseDash = sharedValue(bases, (b) => b.dash);
  const blankDash: readonly [number, number] = [
    baseDash.value?.[0] ?? DASH[0],
    baseDash.value?.[1] ?? DASH[1],
  ];
  const storedDash = o?.dash;
  const [dashFields, setDashFields] = useState<DashFields>(() => [
    storedDash?.[0] ?? null,
    storedDash?.[1] ?? null,
  ]);
  if (!sameDash(dashOf(dashFields, blankDash), storedDash)) {
    setDashFields([storedDash?.[0] ?? null, storedDash?.[1] ?? null]);
  }

  const setError = (control: string, message: string | null): void => {
    setErrors((e) => {
      if (message === null) {
        return control in e
          ? Object.fromEntries(Object.entries(e).filter(([k]) => k !== control))
          : e;
      }
      return e[control] === message ? e : { ...e, [control]: message };
    });
  };
  const errorOf = (control: string, key: OptionKey): string | null =>
    errors[control] ?? p.errorAt(key);
  /** Stores `next` when nothing refuses it; else says why under `control`. */
  const apply = (next: VisOptions | undefined, control: string, typing = false): boolean => {
    const refused = p.write(next, typing);
    setError(control, refused);
    return refused === null;
  };
  const merged = (patch: Patch): VisOptions | undefined =>
    card ? withOwn(o, patch) : withOptions(o, patch);
  const edit = (control: string, patch: Patch, typing = false): void => {
    void apply(merged(patch), control, typing);
  };
  /** A number field's commit: invalid text says so; blank removes the key. */
  const number = (control: string, key: OptionKey, v: Parsed<number>, typing: boolean): void => {
    if (v === 'invalid') setError(control, t('editor.options.number'));
    else edit(control, { [key]: v ?? undefined }, typing);
  };
  const span = (control: string, key: 'connectBelowMs' | 'gapAboveMs', v: Parsed<number>) => {
    // Connect below needs a span; Break above blank is never.
    if (v === 'invalid' || (v === null && key === 'connectBelowMs')) {
      setError(control, t('editor.style.span.invalid'));
    } else {
      // A span needs `connect` beside it.
      const parent = key === 'connectBelowMs' ? { nulls: 'connect' } : {};
      edit(control, { ...parent, [key]: v ?? undefined }, true);
    }
  };
  /** Group `g`'s Reset: only its controls lose their errors and show the reset draft. */
  const reset = (g: OwnGroupId): void => {
    if (!apply(withoutKeys(o, GROUP_KEYS[g]), 'reset')) return;
    setErrors((e) => Object.fromEntries(Object.entries(e).filter(([c]) => CONTROL_GROUP[c] !== g)));
    setResets((x) => ({ ...x, [g]: (x[g] ?? 0) + 1 }));
  };

  /** Key `k` as stored, and as in use without it: `mixed` where the card's series differ. */
  const keyOf = <K extends keyof typeof LINE_DEFAULTS>(k: K) => {
    type V = NonNullable<VisOptions[K]>;
    const base = sharedValue(bases, (b) => (b[k] ?? LINE_DEFAULTS[k]) as V);
    const stored = o?.[k] ?? null;
    return { stored, base, shown: stored ?? base.value };
  };
  /** The props of a segmented control of key `k` (`group`: its labels). */
  const segmented = <
    K extends
      'drawStyle' | 'barAlignment' | 'lineInterpolation' | 'stack' | 'showPoints' | 'transform',
  >(
    k: K,
  ) => {
    const { stored, base, shown } = keyOf(k);
    return {
      stored: card ? stored : (shown ?? null),
      ...(card ? { now: base.mixed ? ('mixed' as const) : (base.value ?? null) } : {}),
      readOnly,
      onChange: (v: string): void => {
        edit(k, { [k]: v });
      },
    };
  };
  /** The value and placeholder of a number field of key `k`. */
  const stepper = (k: 'barWidth' | 'lineWidth' | 'pointSize') => {
    const { stored, base } = keyOf(k);
    return {
      value: stored,
      placeholder: base.value ?? LINE_DEFAULTS[k],
      keepsPlaceholder: card,
      ...(base.mixed ? { placeholderText: t('editor.style.mixed') } : {}),
      error: errorOf(k, k),
      isDisabled: readOnly,
      onCommit: (v: Parsed<number>, x: { typing: boolean }): void => {
        number(k, k, v, x.typing);
      },
    };
  };
  /** The value and placeholder of a select of key `k`. */
  const select = <K extends 'lineStyle' | 'gradientMode'>(k: K, group: string) => {
    const { stored, base, shown } = keyOf(k);
    return {
      value: card ? stored : (shown ?? null),
      ...(card
        ? {
            placeholder:
              base.value === undefined
                ? t('editor.style.mixed')
                : t('editor.style.now', { value: labelOf(group, base.value) }),
          }
        : {}),
      error: errorOf(k, k),
    };
  };

  // Undefined while the card's series differ and it says nothing itself.
  const draw = keyOf('drawStyle').shown;
  const lineStyle = keyOf('lineStyle').shown;
  const stack = keyOf('stack').shown;
  const opacityBase = sharedValue(bases, (b) => b.fillOpacity);
  const opacity = o?.fillOpacity ?? opacityBase.value;

  const body: Readonly<Record<OwnGroupId, () => ReactNode>> = {
    graph: () => (
      <>
        <Choice
          label={t('editor.style.drawStyle')}
          options={choices('drawStyle', ['line', 'bars', 'points'] as const)}
          {...segmented('drawStyle')}
        />
        <ControlError error={errorOf('drawStyle', 'drawStyle')} />
        {draw === 'bars' && (
          <>
            <Stepper
              label={t('editor.style.barWidth')}
              step={0.05}
              min={0.1}
              max={1}
              {...stepper('barWidth')}
            />
            <Choice
              label={t('editor.style.barAlignment')}
              options={choices('barAlignment', ['before', 'centre', 'after'] as const)}
              {...segmented('barAlignment')}
            />
          </>
        )}
        {card ? (
          <Choice
            label={t('editor.style.negativeY')}
            options={choices('transform', ['none', 'negativeY'] as const)}
            {...segmented('transform')}
          />
        ) : (
          <Checkbox
            isSelected={o?.transform === 'negativeY'}
            isDisabled={readOnly}
            onChange={(on) => {
              edit('transform', { transform: on ? 'negativeY' : undefined });
            }}
          >
            {t('editor.style.negativeY')}
          </Checkbox>
        )}
      </>
    ),
    line: () =>
      draw === 'points' ? null : (
        <>
          <Choice
            label={t('editor.style.interpolation')}
            options={INTERPOLATIONS.map((id) => ({
              id,
              label: t(`editor.style.interpolation.${id}`),
              glyph: <InterpolationGlyph kind={id} />,
            }))}
            {...segmented('lineInterpolation')}
          />
          <Stepper
            label={t('editor.style.lineWidth')}
            step={0.5}
            min={0}
            max={10}
            {...stepper('lineWidth')}
          />
          {draw !== 'bars' && (
            <Select
              label={t('editor.style.lineStyle')}
              options={choices('lineStyle', ['solid', 'dash', 'dot'] as const)}
              isDisabled={readOnly}
              onChange={(v) => {
                edit('lineStyle', { lineStyle: v });
              }}
              {...select('lineStyle', 'lineStyle')}
            />
          )}
          {draw !== 'bars' && lineStyle === 'dash' && (
            <div className={cx(styles['pair'])}>
              {([0, 1] as const).map((i) => {
                const control = i === 0 ? 'dashOn' : 'dashOff';
                return (
                  <Stepper
                    key={control}
                    label={t(`editor.style.${control}`)}
                    value={dashFields[i]}
                    placeholder={blankDash[i]}
                    keepsPlaceholder={card}
                    {...(baseDash.mixed ? { placeholderText: t('editor.style.mixed') } : {})}
                    step={1}
                    min={1}
                    max={64}
                    error={errors[control] ?? (i === 0 ? p.errorAt('dash') : null)}
                    isDisabled={readOnly}
                    onCommit={(v, x) => {
                      if (v === 'invalid') {
                        setError(control, t('editor.options.number'));
                        return;
                      }
                      // From what both fields read, not the stored pair: a blank side takes its
                      // placeholder, both blank remove `dash` (`dashOf`).
                      const fields: DashFields = i === 0 ? [v, dashFields[1]] : [dashFields[0], v];
                      const dash = dashOf(fields, blankDash);
                      const next = merged(dash === undefined ? { dash } : { lineStyle, dash });
                      if (apply(next, control, x.typing)) setDashFields(fields);
                    }}
                  />
                );
              })}
            </div>
          )}
        </>
      ),
    fill: () => (
      <>
        <div className={cx(styles['pair'])}>
          <Stepper
            label={t('editor.style.fillOpacity')}
            value={o?.fillOpacity ?? null}
            placeholder={opacityBase.value ?? 0}
            keepsPlaceholder={card}
            {...(opacityBase.value !== undefined
              ? {}
              : { placeholderText: t(`editor.style.${opacityBase.mixed ? 'mixed' : 'auto'}`) })}
            step={1}
            min={0}
            max={100}
            error={errorOf('fillOpacity', 'fillOpacity')}
            isDisabled={readOnly}
            onCommit={(v, x) => {
              number('fillOpacity', 'fillOpacity', v, x.typing);
            }}
          />
          <div className={cx(styles['sliderCell'])}>
            <Slider
              label={t('editor.style.fillOpacity')}
              value={opacity ?? null}
              {...(opacity === undefined && opacityBase.mixed
                ? { blankText: t('editor.style.mixed') }
                : {})}
              min={0}
              max={100}
              step={1}
              isDisabled={readOnly}
              onChange={(v) => {
                edit('fillOpacity', { fillOpacity: v });
              }}
            />
          </div>
        </div>
        <Select
          label={t('editor.style.gradient')}
          options={choices('gradient', ['none', 'opacity', 'hue', 'scheme'] as const)}
          isDisabled={readOnly || opacity === undefined}
          onChange={(v) => {
            edit('gradientMode', { fillOpacity: opacity, gradientMode: v });
          }}
          {...select('gradientMode', 'gradient')}
        />
        {opacity === undefined && <Note>{t('editor.style.gradientNeedsOpacity')}</Note>}
      </>
    ),
    stack: () => {
      const group = keyOf('stackGroup');
      return (
        <>
          <Choice
            label={t('editor.style.stack')}
            options={choices('stack', ['none', 'normal', 'percent'] as const)}
            {...segmented('stack')}
          />
          {stack !== undefined && stack !== 'none' && (
            <TextControl<string>
              label={t('editor.style.stackGroup')}
              value={group.stored}
              format={(v) => v}
              parse={(s) => (s === '' ? null : s)}
              placeholder={group.base.value ?? t('editor.style.mixed')}
              error={errorOf('stackGroup', 'stackGroup')}
              readOnly={readOnly}
              onCommit={(v) => {
                if (v !== 'invalid') edit('stackGroup', { stackGroup: v ?? undefined }, true);
              }}
            />
          )}
        </>
      );
    },
    points: () =>
      draw === 'bars' ? null : (
        <>
          <Choice
            label={t('editor.style.showPoints')}
            options={choices('showPoints', ['auto', 'always', 'never'] as const)}
            {...segmented('showPoints')}
          />
          <Stepper
            label={t('editor.style.pointSize')}
            step={1}
            min={1}
            max={40}
            {...stepper('pointSize')}
          />
        </>
      ),
    missing: () => {
      const stored = nullsChoice(o, null);
      const base = sharedValue(bases, (b) => nullsChoice(b, p.implicitNulls));
      const shown = stored ?? base.value ?? null;
      const spanBase = sharedValue(bases, (b) => b.connectBelowMs);
      const gapBase = sharedValue(bases, (b) => b.gapAboveMs);
      const chooseNulls = (c: NullsChoice): void => {
        void apply(withNulls(o, c, spanBase.value ?? DEFAULT_CONNECT_BELOW_MS), 'nulls');
      };
      return (
        <>
          <Choice
            label={t('editor.style.nulls')}
            options={choices('nulls', ['gap', 'connect', 'connectBelow', 'zero'] as const)}
            stored={card ? stored : shown}
            {...(card ? { now: base.mixed ? ('mixed' as const) : (base.value ?? null) } : {})}
            readOnly={readOnly}
            onChange={chooseNulls}
            onReselect={chooseNulls}
          />
          <ControlError error={errorOf('nulls', 'nulls')} />
          {p.implicitNulls === 'zero' && stored === null && base.value === 'zero' && (
            <Note data="count-zero">{t('editor.style.countZero')}</Note>
          )}
          {shown === 'connectBelow' && (
            <TextControl<number>
              label={t('editor.style.connectBelow')}
              value={o?.connectBelowMs ?? null}
              format={formatSpan}
              parse={parseSpanText}
              {...(spanBase.value === undefined ? {} : { placeholder: formatSpan(spanBase.value) })}
              mono
              error={errorOf('connectBelow', 'connectBelowMs')}
              readOnly={readOnly}
              onCommit={(v) => {
                span('connectBelow', 'connectBelowMs', v);
              }}
            />
          )}
          <TextControl<number>
            label={t('editor.style.gapAbove')}
            value={o?.gapAboveMs ?? null}
            format={formatSpan}
            parse={parseSpanText}
            placeholder={
              gapBase.mixed
                ? t('editor.style.mixed')
                : gapBase.value === undefined
                  ? t('editor.style.gapAbove.never')
                  : formatSpan(gapBase.value)
            }
            mono
            error={errorOf('gapAbove', 'gapAboveMs')}
            readOnly={readOnly}
            onCommit={(v) => {
              span('gapAbove', 'gapAboveMs', v);
            }}
          />
        </>
      );
    },
  };

  return (
    <>
      {p.groups.map((g) => (
        <StyleGroup
          key={g}
          id={g}
          modified={card ? groupStored(g, o) : ownModified(g, o)}
          readOnly={readOnly}
          onReset={() => {
            reset(g);
          }}
        >
          <Fragment key={resets[g] ?? 0}>{body[g]()}</Fragment>
        </StyleGroup>
      ))}
    </>
  );
}
