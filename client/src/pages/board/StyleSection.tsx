/**
 * The panel editor's Style section for line panels (plan #411; T27 §4.4, VIZ-149): a collapsible
 * card after Unit with the Shape presets and the Graph, Line, Fill, Stack, Points, Missing data and
 * Axes groups and the Tooltip group's Mode and Sort (`STYLE_GROUPS`, #583, T27-016; #486 adds Colour
 * first, #409 Thresholds and Regions).
 * Each control writes only its keys through `boards/styleEditor.ts`, which stores non-defaults only.
 * Every edit is checked by the board validator (`newStyleErrors`) before it is applied: an edit that
 * adds an error is not applied and its field message shows under the control. A valid edit goes to
 * the draft at once, on every keystroke (`onVis`; `typing` marks a keystroke, so only the preview
 * waits). Missing data shows the query's own default (`implicitNulls`) while nothing is stored, and
 * stores every choice. An older server's refusal of the keys shows once under the header.
 */
import { Fragment, memo, useId, useState, type JSX, type ReactNode } from 'react';
import { ToggleButton, ToggleButtonGroup, type Key } from 'react-aria-components';
import type { DataPanelSpec, VisOptions } from '../../api/types';
import type { TooltipMode, TooltipSort } from '../../engine/api';
import { fieldMessage } from '../../boards/fieldMessages';
import {
  applyPreset,
  formatSpan,
  GROUP_KEYS,
  LINE_DEFAULTS,
  newStyleErrors,
  nullsChoice,
  parseSpan,
  presetOf,
  PRESET_IDS,
  STYLE_GROUPS,
  withNulls,
  withOptions,
  withTooltip,
  withVisOptions,
  type GroupId,
  type NullsChoice,
  type PresetId,
} from '../../boards/styleEditor';
import { t, type MessageId } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { Slider } from '../../kit/Slider';
import { Stepper } from '../../kit/Stepper';
import { AxesGroup } from './AxesGroup';
import { ControlError, Note, Segmented, StyleGroup, TextControl, type Parsed } from './StyleFields';
import { InterpolationGlyph } from './StyleGlyphs';
import styles from './StyleSection.module.css';

type Vis = DataPanelSpec['vis'];
type OptionKey = keyof VisOptions;

/** The scale the preview draws on an axis with nothing stored (the Scale placeholder). */
export type DrawnScale = 'linear' | 'log2' | 'log10' | 'symlog';

export interface StyleSectionProps {
  /** A `line` panel's vis. */
  readonly vis: Vis;
  /** The query's missing-data default from the preview's answer (§4.2); null before one. */
  readonly implicitNulls: 'gap' | 'zero' | null;
  /** The left axis's scale as the preview draws it (VIZ-014's auto log, or linear). */
  readonly drawnLeftScale: DrawnScale;
  /** Whether the preview draws a series on the right axis; null before a result. */
  readonly rightDrawn: boolean | null;
  /** Save errors under the panel's `/vis` (`/options/<key>`, `/axes/<side>/<member>`), mapped. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  /** A valid edit; `typing` when it came from a keystroke in a text field. */
  readonly onVis: (next: Vis, o?: { typing: true }) => void;
}

const STYLE_KEYS: readonly OptionKey[] = Object.values(GROUP_KEYS).flat();
const INTERPOLATIONS = ['linear', 'smooth', 'stepBefore', 'stepAfter'] as const;
const DASH = [8, 4] as const;

/** The group of each control that keeps an error (`shape` and `reset` belong to none). */
const CONTROL_GROUP: Readonly<Record<string, GroupId>> = {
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
  tooltipMode: 'tooltip',
  tooltipSort: 'tooltip',
};

const TOOLTIP_MODES: readonly TooltipMode[] = ['single', 'all', 'hidden'];
const TOOLTIP_SORTS: readonly TooltipSort[] = ['none', 'asc', 'desc'];

/** What the Dash and Gap fields read: a number, or null for a blank field. */
export type DashFields = readonly [number | null, number | null];

/**
 * The stored `dash` for the two fields: removed when both are blank, else each blank field takes
 * its placeholder (#411 review r1).
 */
export function dashOf(f: DashFields): [number, number] | undefined {
  return f[0] === null && f[1] === null ? undefined : [f[0] ?? DASH[0], f[1] ?? DASH[1]];
}

const sameDash = (a: readonly number[] | undefined, b: readonly number[] | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1]);

/** The options of a segmented or select control, labelled from `editor.style.<group>.<id>`. */
function choices<K extends string>(group: string, ids: readonly K[]) {
  return ids.map((id) => ({ id, label: t(`editor.style.${group}.${id}` as MessageId) }));
}

/** A duration field's text: blank → null, `parseSpan`, else invalid. */
const parseSpanText = (s: string): Parsed<number> =>
  s.trim() === '' ? null : (parseSpan(s.trim()) ?? 'invalid');

export const StyleSection = memo(function StyleSection(p: StyleSectionProps): JSX.Element {
  const { vis, readOnly } = p;
  const o = vis.options;
  const headerId = useId();
  const [open, setOpen] = useState(true);
  const [chip, setChip] = useState<PresetId | null>(() => presetOf(o));
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  // Each group's resets: its controls remount, so their text shows the reset draft (#411 r1).
  const [resets, setResets] = useState<Readonly<Partial<Record<GroupId, number>>>>({});
  // The Dash and Gap fields as typed; a stored `dash` they do not make (Reset, a style change)
  // replaces them.
  const storedDash = o?.dash;
  const [dashFields, setDashFields] = useState<DashFields>(() => [
    storedDash?.[0] ?? null,
    storedDash?.[1] ?? null,
  ]);
  if (!sameDash(dashOf(dashFields), storedDash)) {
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
  // An older server's refusal of the style keys: once, under the header.
  const refusal = t('board.save.styleUnsupported');
  const refused =
    p.errorAt('/axes') === refusal ||
    STYLE_KEYS.some((k) => p.errorAt(`/options/${k}`) === refusal);
  const saveError = (suffix: string): string | null => {
    const e = p.errorAt(suffix);
    return e === refusal ? null : e;
  };
  const errorOf = (control: string, key: OptionKey): string | null =>
    errors[control] ?? saveError(`/options/${key}`);

  /** Applies `next` when it adds no validator error; else shows the first under `control`. */
  const apply = (next: Vis, control: string, typing = false): boolean => {
    const first = newStyleErrors(vis, next)[0];
    if (first !== undefined) {
      setError(control, fieldMessage(first.messageKey));
      return false;
    }
    setError(control, null);
    p.onVis(next, typing ? { typing: true } : undefined);
    return true;
  };
  const edit = (
    control: string,
    patch: Partial<Record<OptionKey, unknown>>,
    typing = false,
  ): void => {
    if (apply(withVisOptions(vis, withOptions(o, patch)), control, typing)) setChip(null);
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
      edit(control, { [key]: v ?? undefined }, true);
    }
  };
  /** Group `g`'s Reset: only its controls lose their errors and show the reset draft. */
  const reset = (g: GroupId, next: Vis): void => {
    if (apply(next, 'reset')) {
      setChip(null);
      setErrors((e) =>
        Object.fromEntries(Object.entries(e).filter(([c]) => CONTROL_GROUP[c] !== g)),
      );
      setResets((x) => ({ ...x, [g]: (x[g] ?? 0) + 1 }));
    }
  };
  const chooseNulls = (c: NullsChoice): void => {
    if (apply(withVisOptions(vis, withNulls(o, c)), 'nulls')) setChip(null);
  };
  /** A Tooltip choice (T27-016): its member, non-defaults only (`withTooltip`). */
  const chooseTooltip = (
    control: 'tooltipMode' | 'tooltipSort',
    patch: { mode?: TooltipMode; sort?: TooltipSort },
  ): void => {
    if (apply(withVisOptions(vis, withTooltip(o, patch)), control)) setChip(null);
  };
  const tooltipError = (control: string, member: 'mode' | 'sort'): string | null =>
    errors[control] ?? saveError(`/options/tooltip/${member}`) ?? saveError('/options/tooltip');

  const draw = o?.drawStyle ?? LINE_DEFAULTS.drawStyle;
  const lineStyle = o?.lineStyle ?? LINE_DEFAULTS.lineStyle;
  const stack = o?.stack ?? LINE_DEFAULTS.stack;

  const body: Readonly<Record<GroupId, () => ReactNode>> = {
    graph: () => (
      <>
        <Segmented label={t('editor.style.drawStyle')}>
          <SegmentedControl
            label={t('editor.style.drawStyle')}
            options={choices('drawStyle', ['line', 'bars', 'points'] as const)}
            value={draw}
            isDisabled={readOnly}
            onChange={(v) => {
              edit('drawStyle', { drawStyle: v });
            }}
          />
        </Segmented>
        <ControlError error={errorOf('drawStyle', 'drawStyle')} />
        {draw === 'bars' && (
          <>
            <Stepper
              label={t('editor.style.barWidth')}
              value={o?.barWidth ?? null}
              placeholder={LINE_DEFAULTS.barWidth}
              step={0.05}
              min={0.1}
              max={1}
              error={errorOf('barWidth', 'barWidth')}
              isDisabled={readOnly}
              onCommit={(v, x) => {
                number('barWidth', 'barWidth', v, x.typing);
              }}
            />
            <Segmented label={t('editor.style.barAlignment')}>
              <SegmentedControl
                label={t('editor.style.barAlignment')}
                options={choices('barAlignment', ['before', 'centre', 'after'] as const)}
                value={o?.barAlignment ?? LINE_DEFAULTS.barAlignment}
                isDisabled={readOnly}
                onChange={(v) => {
                  edit('barAlignment', { barAlignment: v });
                }}
              />
            </Segmented>
          </>
        )}
        <Checkbox
          isSelected={o?.transform === 'negativeY'}
          isDisabled={readOnly}
          onChange={(on) => {
            edit('transform', { transform: on ? 'negativeY' : undefined });
          }}
        >
          {t('editor.style.negativeY')}
        </Checkbox>
      </>
    ),
    line: () =>
      draw === 'points' ? null : (
        <>
          <Segmented label={t('editor.style.interpolation')}>
            <SegmentedControl
              label={t('editor.style.interpolation')}
              options={INTERPOLATIONS.map((id) => ({
                id,
                label: t(`editor.style.interpolation.${id}`),
                glyph: <InterpolationGlyph kind={id} />,
              }))}
              value={o?.lineInterpolation ?? LINE_DEFAULTS.lineInterpolation}
              isDisabled={readOnly}
              onChange={(v) => {
                edit('lineInterpolation', { lineInterpolation: v });
              }}
            />
          </Segmented>
          <Stepper
            label={t('editor.style.lineWidth')}
            value={o?.lineWidth ?? null}
            placeholder={LINE_DEFAULTS.lineWidth}
            step={0.5}
            min={0}
            max={10}
            error={errorOf('lineWidth', 'lineWidth')}
            isDisabled={readOnly}
            onCommit={(v, x) => {
              number('lineWidth', 'lineWidth', v, x.typing);
            }}
          />
          {draw === 'line' && (
            <Select
              label={t('editor.style.lineStyle')}
              options={choices('lineStyle', ['solid', 'dash', 'dot'] as const)}
              value={lineStyle}
              isDisabled={readOnly}
              error={errorOf('lineStyle', 'lineStyle')}
              onChange={(v) => {
                edit('lineStyle', { lineStyle: v });
              }}
            />
          )}
          {draw === 'line' && lineStyle === 'dash' && (
            <div className={cx(styles['pair'])}>
              {([0, 1] as const).map((i) => {
                const control = i === 0 ? 'dashOn' : 'dashOff';
                return (
                  <Stepper
                    key={control}
                    label={t(`editor.style.${control}`)}
                    value={dashFields[i]}
                    placeholder={DASH[i]}
                    step={1}
                    min={1}
                    max={64}
                    error={errors[control] ?? (i === 0 ? saveError('/options/dash') : null)}
                    isDisabled={readOnly}
                    onCommit={(v, x) => {
                      if (v === 'invalid') {
                        setError(control, t('editor.options.number'));
                        return;
                      }
                      // From what both fields read, not the stored pair: a blank side takes its
                      // placeholder, both blank remove `dash` (`dashOf`).
                      const fields: DashFields = i === 0 ? [v, dashFields[1]] : [dashFields[0], v];
                      const next = withOptions(o, { dash: dashOf(fields) });
                      if (apply(withVisOptions(vis, next), control, x.typing)) {
                        setChip(null);
                        setDashFields(fields);
                      }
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
            placeholder={0}
            placeholderText={t('editor.style.auto')}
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
              value={o?.fillOpacity ?? null}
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
          value={o?.gradientMode ?? LINE_DEFAULTS.gradientMode}
          isDisabled={readOnly || o?.fillOpacity === undefined}
          error={errorOf('gradientMode', 'gradientMode')}
          onChange={(v) => {
            edit('gradientMode', { gradientMode: v });
          }}
        />
        {o?.fillOpacity === undefined && <Note>{t('editor.style.gradientNeedsOpacity')}</Note>}
      </>
    ),
    stack: () => (
      <>
        <Segmented label={t('editor.style.stack')}>
          <SegmentedControl
            label={t('editor.style.stack')}
            options={choices('stack', ['none', 'normal', 'percent'] as const)}
            value={stack}
            isDisabled={readOnly}
            onChange={(v) => {
              edit('stack', { stack: v });
            }}
          />
        </Segmented>
        {stack !== 'none' && (
          <TextControl<string>
            label={t('editor.style.stackGroup')}
            value={o?.stackGroup ?? null}
            format={(v) => v}
            parse={(s) => (s === '' ? null : s)}
            placeholder={LINE_DEFAULTS.stackGroup}
            error={errorOf('stackGroup', 'stackGroup')}
            readOnly={readOnly}
            onCommit={(v) => {
              if (v !== 'invalid') edit('stackGroup', { stackGroup: v ?? undefined }, true);
            }}
          />
        )}
      </>
    ),
    points: () =>
      draw === 'bars' ? null : (
        <>
          <Segmented label={t('editor.style.showPoints')}>
            <SegmentedControl
              label={t('editor.style.showPoints')}
              options={choices('showPoints', ['auto', 'always', 'never'] as const)}
              value={o?.showPoints ?? LINE_DEFAULTS.showPoints}
              isDisabled={readOnly}
              onChange={(v) => {
                edit('showPoints', { showPoints: v });
              }}
            />
          </Segmented>
          <Stepper
            label={t('editor.style.pointSize')}
            value={o?.pointSize ?? null}
            placeholder={LINE_DEFAULTS.pointSize}
            step={1}
            min={1}
            max={40}
            error={errorOf('pointSize', 'pointSize')}
            isDisabled={readOnly}
            onCommit={(v, x) => {
              number('pointSize', 'pointSize', v, x.typing);
            }}
          />
        </>
      ),
    missing: () => {
      const choice = nullsChoice(o, p.implicitNulls);
      return (
        <>
          <Segmented label={t('editor.style.nulls')}>
            <SegmentedControl
              label={t('editor.style.nulls')}
              options={choices('nulls', ['gap', 'connect', 'connectBelow', 'zero'] as const)}
              value={choice}
              isDisabled={readOnly}
              onChange={chooseNulls}
              onReselect={chooseNulls}
            />
          </Segmented>
          <ControlError error={errorOf('nulls', 'nulls')} />
          {p.implicitNulls === 'zero' && o?.nulls === undefined && (
            <Note data="count-zero">{t('editor.style.countZero')}</Note>
          )}
          {choice === 'connectBelow' && (
            <TextControl<number>
              label={t('editor.style.connectBelow')}
              value={o?.connectBelowMs ?? null}
              format={formatSpan}
              parse={parseSpanText}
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
            placeholder={t('editor.style.gapAbove.never')}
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
    tooltip: () => (
      <>
        <Segmented label={t('editor.style.tooltipMode')}>
          <SegmentedControl
            label={t('editor.style.tooltipMode')}
            options={choices('tooltipMode', TOOLTIP_MODES)}
            value={o?.tooltip?.mode ?? 'all'}
            isDisabled={readOnly}
            onChange={(v) => {
              chooseTooltip('tooltipMode', { mode: v });
            }}
          />
        </Segmented>
        <ControlError error={tooltipError('tooltipMode', 'mode')} />
        <Segmented label={t('editor.style.tooltipSort')}>
          <SegmentedControl
            label={t('editor.style.tooltipSort')}
            options={choices('tooltipSort', TOOLTIP_SORTS)}
            value={o?.tooltip?.sort ?? 'desc'}
            isDisabled={readOnly}
            onChange={(v) => {
              chooseTooltip('tooltipSort', { sort: v });
            }}
          />
        </Segmented>
        <ControlError error={tooltipError('tooltipSort', 'sort')} />
      </>
    ),
    axes: () => (
      <AxesGroup
        vis={vis}
        readOnly={readOnly}
        drawnLeftScale={p.drawnLeftScale}
        rightDrawn={p.rightDrawn}
        errorAt={saveError}
        onEdit={(next, _control, x) => {
          setChip(null);
          p.onVis(next, x);
        }}
      />
    ),
  };

  return (
    <section
      className={cx(styles['section'])}
      aria-labelledby={headerId}
      data-style-section=""
      data-open={open ? '' : undefined}
    >
      <h3 className={cx(styles['header'])}>
        <button
          type="button"
          id={headerId}
          className={cx(styles['toggle'])}
          aria-expanded={open}
          onClick={() => {
            setOpen((x) => !x);
          }}
        >
          <span className={cx(styles['chevron'])} aria-hidden="true" />
          {t('editor.style.section')}
        </button>
      </h3>
      {refused && (
        <p className={cx(styles['refusal'])} role="status">
          {refusal}
        </p>
      )}
      {open && (
        <div className={cx(styles['body'])}>
          <div className={cx(styles['shape'])}>
            <span className={cx(styles['shapeLabel'])} aria-hidden="true">
              {t('editor.style.shape')}
            </span>
            <ToggleButtonGroup
              aria-label={t('editor.style.shape')}
              selectionMode="single"
              isDisabled={readOnly}
              selectedKeys={chip === null ? [] : [chip]}
              onSelectionChange={(s: Set<Key>) => {
                // A press on the selected chip applies its preset again.
                const id = PRESET_IDS.find((x) => s.has(x)) ?? chip;
                if (id !== null && apply(withVisOptions(vis, applyPreset(o, id)), 'shape')) {
                  setChip(id);
                }
              }}
              className={cx(styles['chips'])}
            >
              {PRESET_IDS.map((id) => (
                <ToggleButton key={id} id={id} className={cx(styles['chip'])}>
                  {t(`editor.style.preset.${id}`)}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
          </div>
          <ControlError error={errors['shape'] ?? null} />
          <div className={cx(styles['groups'])}>
            {STYLE_GROUPS.map((g) => (
              <StyleGroup
                key={g}
                id={g}
                vis={vis}
                readOnly={readOnly}
                onReset={(next) => {
                  reset(g, next);
                }}
              >
                <Fragment key={resets[g] ?? 0}>{body[g]()}</Fragment>
              </StyleGroup>
            ))}
          </div>
        </div>
      )}
    </section>
  );
});
