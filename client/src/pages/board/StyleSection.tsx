/**
 * The panel editor's Style section for line panels (plan #411; T27 §4.4, VIZ-149): a collapsible
 * card after Unit with the Shape presets and the Graph, Line, Fill, Stack, Points, Missing data and
 * Axes groups and the Tooltip group's Mode and Sort (#583, T27-016; #486 adds Colour
 * first, #409 Thresholds and Regions).
 * The groups an override has too are `StyleGroups` (#565).
 * Each control writes only its keys through `boards/styleEditor.ts`, which stores non-defaults only.
 * Every edit is checked by the board validator (`newStyleErrors`) before it is applied: an edit that
 * adds an error is not applied and its field message shows under the control. A valid edit goes to
 * the draft at once, on every keystroke (`onVis`; `typing` marks a keystroke, so only the preview
 * waits). Missing data shows the query's own default (`implicitNulls`) while nothing is stored, and
 * stores every choice. An older server's refusal of the keys shows once under the header.
 */
import { memo, useId, useState, type JSX } from 'react';
import { ToggleButton, ToggleButtonGroup, type Key } from 'react-aria-components';
import type { DataPanelSpec, VisOptions } from '../../api/types';
import type { TooltipMode, TooltipSort } from '../../engine/api';
import { fieldMessage } from '../../boards/fieldMessages';
import {
  applyPreset,
  GROUP_KEYS,
  groupModified,
  newStyleErrors,
  OWN_GROUPS,
  presetOf,
  PRESET_IDS,
  resetGroup,
  withTooltip,
  withVisOptions,
  type PresetId,
} from '../../boards/styleEditor';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { AxesGroup } from './AxesGroup';
import { ControlError, Segmented, StyleGroup } from './StyleFields';
import { choices, StyleGroups } from './StyleGroups';
import { useAfterFirstFrame } from './afterFirstFrame';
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
const TOOLTIP_MODES: readonly TooltipMode[] = ['single', 'all', 'hidden'];
const TOOLTIP_SORTS: readonly TooltipSort[] = ['none', 'asc', 'desc'];

export const StyleSection = memo(function StyleSection(p: StyleSectionProps): JSX.Element {
  const { vis, readOnly } = p;
  const o = vis.options;
  const headerId = useId();
  const [open, setOpen] = useState(true);
  // The Axes and Tooltip groups mount in a frame of their own, after the Overrides, so opening the
  // editor is not one long task.
  const rest = useAfterFirstFrame(3);
  const [chip, setChip] = useState<PresetId | null>(() => presetOf(o));
  // The Axes' resets: its controls remount, so their text shows the reset draft (#411 r1).
  const [axesResets, setAxesResets] = useState(0);
  // Shape's and Tooltip's refused choices; every other group keeps its own (`StyleGroups`).
  const [errors, setErrors] = useState<Readonly<Record<string, string | null>>>({});
  // An older server's refusal of the style keys: once, under the header.
  const refusal = t('board.save.styleUnsupported');
  const refused =
    p.errorAt('/axes') === refusal ||
    STYLE_KEYS.some((k) => p.errorAt(`/options/${k}`) === refusal);
  const saveError = (suffix: string): string | null => {
    const e = p.errorAt(suffix);
    return e === refusal ? null : e;
  };
  /** Applies `next` when it adds no validator error; else returns the message of the first. */
  const write = (next: Vis, typing: boolean): string | null => {
    const first = newStyleErrors(vis, next)[0];
    if (first !== undefined) return fieldMessage(first.messageKey);
    p.onVis(next, typing ? { typing: true } : undefined);
    return null;
  };
  const apply = (next: Vis, control: string): boolean => {
    const message = write(next, false);
    setErrors((e) => ({ ...e, [control]: message }));
    return message === null;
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

  const tooltip = (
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
  );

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
            <StyleGroups
              options={o}
              inherited={null}
              implicitNulls={p.implicitNulls}
              groups={OWN_GROUPS}
              readOnly={readOnly}
              errorAt={(key) => saveError(`/options/${key}`)}
              write={(options, typing) => {
                const refused = write(withVisOptions(vis, options), typing);
                if (refused === null) setChip(null);
                return refused;
              }}
            />
            {rest && (
              <>
                <StyleGroup
                  id="axes"
                  modified={groupModified('axes', vis)}
                  readOnly={readOnly}
                  onReset={() => {
                    if (!apply(resetGroup('axes', vis), 'reset')) return;
                    setChip(null);
                    setAxesResets((n) => n + 1);
                  }}
                >
                  <AxesGroup
                    key={axesResets}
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
                </StyleGroup>
                <StyleGroup
                  id="tooltip"
                  modified={groupModified('tooltip', vis)}
                  readOnly={readOnly}
                  onReset={() => {
                    if (!apply(resetGroup('tooltip', vis), 'reset')) return;
                    setChip(null);
                    setErrors({});
                  }}
                >
                  {tooltip}
                </StyleGroup>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
});
