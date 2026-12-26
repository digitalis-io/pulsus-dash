/**
 * The Style section's Axes group (plan #411 §3.3; T27 §4.4, §6, T27-006): one side at a time, Left,
 * or Right once a right axis is stored (Add right axis, Remove right axis). Scale, soft and hard
 * limits, placement, label and decimals; every choice is stored as made (Linear and Auto too), so
 * a stored Linear left axis beats VIZ-014's auto log, and only the group's Reset or emptying the
 * left axis returns to the automatic default. With nothing stored, Scale names what the preview
 * draws (`Auto (Log 10)`). The right side says so while no series is on it (`rightDrawn`), and a
 * right axis an override or a second unit already draws is offered to edit, not to add. Each edit
 * is checked by the board validator before it is applied.
 */
import { useState, type JSX } from 'react';
import type { DataPanelSpec, PanelAxis } from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import { addRightAxis, newStyleErrors, removeRightAxis, withAxis } from '../../boards/styleEditor';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { Stepper } from '../../kit/Stepper';
import {
  ControlError,
  Note,
  Segmented,
  parseNumberText,
  TextControl,
  type Parsed,
} from './StyleFields';
import type { DrawnScale } from './StyleSection';
import styles from './StyleSection.module.css';

type Vis = DataPanelSpec['vis'];
type Side = 'left' | 'right';
type Scale = NonNullable<PanelAxis['scale']>;
type Limit = 'softMin' | 'softMax' | 'min' | 'max';

const SCALES: readonly DrawnScale[] = ['linear', 'log2', 'log10', 'symlog'];
const LIMITS: readonly Limit[] = ['softMin', 'softMax', 'min', 'max'];

/** The Scale option of a stored scale; null when none is stored. */
function scaleId(s: Scale | undefined): DrawnScale | null {
  if (s === undefined) return null;
  if (s.kind === 'log') return s.base === 2 ? 'log2' : 'log10';
  return s.kind;
}

/** The stored scale of a Scale option (a symlog keeps its threshold). */
function scaleOf(id: DrawnScale, prev: Scale | undefined): Scale {
  switch (id) {
    case 'linear':
      return { kind: 'linear' };
    case 'log2':
      return { kind: 'log', base: 2 };
    case 'log10':
      return { kind: 'log', base: 10 };
    case 'symlog':
      return prev?.kind === 'symlog' ? prev : { kind: 'symlog' };
  }
}

export interface AxesGroupProps {
  readonly vis: Vis;
  readonly readOnly: boolean;
  /** The left axis's scale as the preview draws it: the Scale placeholder with nothing stored. */
  readonly drawnLeftScale: DrawnScale;
  /** Whether the preview draws a series on the right axis; null before a result. */
  readonly rightDrawn: boolean | null;
  /** Save errors under the panel's `/vis` (`/axes/<side>/<member>`). */
  readonly errorAt: (suffix: string) => string | null;
  /** A valid edit, from `control`; `typing` when it came from a keystroke. */
  readonly onEdit: (next: Vis, control: string, o?: { typing: true }) => void;
}

export function AxesGroup(p: AxesGroupProps): JSX.Element {
  const { vis, readOnly } = p;
  const [chosen, setChosen] = useState<Side>('left');
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const hasRight = vis.axes?.right !== undefined;
  const side: Side = hasRight ? chosen : 'left';
  const axis = vis.axes?.[side];
  const key = (control: string): string => `${side}/${control}`;
  const setError = (control: string, message: string | null): void => {
    setErrors((e) => {
      const k = key(control);
      if (message === null) {
        return k in e ? Object.fromEntries(Object.entries(e).filter(([x]) => x !== k)) : e;
      }
      return { ...e, [k]: message };
    });
  };
  const errorOf = (control: string, member: keyof PanelAxis): string | null =>
    errors[key(control)] ?? p.errorAt(`/axes/${side}/${member}`);

  /** Applies `next` when it adds no validator error; else shows the first under `control`. */
  const apply = (next: Vis, control: string, typing = false): boolean => {
    const first = newStyleErrors(vis, next)[0];
    if (first !== undefined) {
      setError(control, fieldMessage(first.messageKey));
      return false;
    }
    setError(control, null);
    p.onEdit(next, control, typing ? { typing: true } : undefined);
    return true;
  };
  const set = (
    control: string,
    patch: Partial<Record<keyof PanelAxis, unknown>>,
    typing = false,
  ): void => {
    apply(withAxis(vis, side, patch), control, typing);
  };
  const number = (control: Limit | 'decimals', v: Parsed<number>, typing: boolean): void => {
    if (v === 'invalid') setError(control, t('editor.options.number'));
    else set(control, { [control]: v ?? undefined }, typing);
  };

  const scale = axis?.scale;
  const drawn = side === 'left' ? p.drawnLeftScale : 'linear';
  const placement = (v: 'auto' | 'hidden'): void => {
    set('placement', { placement: v });
  };
  return (
    <div className={cx(styles['axes'])} data-style-axes="">
      {hasRight ? (
        <div className={cx(styles['axisRow'])}>
          <Segmented label={t('editor.style.axis')}>
            <SegmentedControl
              label={t('editor.style.axis')}
              options={[
                { id: 'left', label: t('editor.style.axis.left') },
                { id: 'right', label: t('editor.style.axis.right') },
              ]}
              value={side}
              onChange={setChosen}
            />
          </Segmented>
          {side === 'right' && (
            <Button
              variant="ghost"
              isDisabled={readOnly}
              onPress={() => {
                if (apply(removeRightAxis(vis), 'right')) setChosen('left');
              }}
            >
              {t('editor.style.removeRightAxis')}
            </Button>
          )}
        </div>
      ) : (
        <Button
          variant="ghost"
          className={cx(styles['addAxis'])}
          isDisabled={readOnly}
          onPress={() => {
            if (apply(addRightAxis(vis), 'right')) setChosen('right');
          }}
        >
          {t(p.rightDrawn === true ? 'editor.style.editRightAxis' : 'editor.style.addRightAxis')}
        </Button>
      )}
      {side === 'right' && p.rightDrawn === false && (
        <Note data="right-empty">{t('editor.style.rightEmpty')}</Note>
      )}
      <div className={cx(styles['axisFields'])} key={side}>
        <Select
          label={t('editor.style.scale')}
          value={scaleId(scale)}
          placeholder={t('editor.style.scale.auto', {
            scale: t(`editor.style.scale.${drawn}`),
          })}
          options={SCALES.map((id) => ({ id, label: t(`editor.style.scale.${id}`) }))}
          isDisabled={readOnly}
          error={errorOf('scale', 'scale')}
          onChange={(id) => {
            set('scale', { scale: scaleOf(id, scale) });
          }}
        />
        {scale?.kind === 'symlog' && (
          <Stepper
            label={t('editor.style.linearThreshold')}
            value={scale.linearThreshold ?? null}
            placeholder={1}
            step={1}
            min={0.001}
            max={1e15}
            error={errors[key('linearThreshold')] ?? null}
            isDisabled={readOnly}
            onCommit={(v, x) => {
              if (v === 'invalid') {
                setError('linearThreshold', t('editor.options.number'));
                return;
              }
              const next: Scale =
                v === null ? { kind: 'symlog' } : { kind: 'symlog', linearThreshold: v };
              set('linearThreshold', { scale: next }, x.typing);
            }}
          />
        )}
        {LIMITS.map((k) => (
          <TextControl<number>
            key={k}
            label={t(`editor.style.${k}`)}
            value={axis?.[k] ?? null}
            format={String}
            parse={parseNumberText}
            placeholder={t('editor.style.auto')}
            error={errorOf(k, k)}
            readOnly={readOnly}
            onCommit={(v) => {
              number(k, v, true);
            }}
          />
        ))}
        <div>
          <Segmented label={t('editor.style.placement')}>
            <SegmentedControl
              label={t('editor.style.placement')}
              options={[
                { id: 'auto', label: t('editor.style.placement.auto') },
                { id: 'hidden', label: t('editor.style.placement.hidden') },
              ]}
              value={axis?.placement ?? 'auto'}
              isDisabled={readOnly}
              onChange={placement}
              onReselect={placement}
            />
          </Segmented>
          <ControlError error={errorOf('placement', 'placement')} />
        </div>
        <TextControl<string>
          label={t('editor.style.axisLabel')}
          value={axis?.label ?? null}
          format={(v) => v}
          parse={(s) => (s === '' ? null : s)}
          error={errorOf('label', 'label')}
          readOnly={readOnly}
          onCommit={(v) => {
            if (v !== 'invalid') set('label', { label: v ?? undefined }, true);
          }}
        />
        <Stepper
          label={t('editor.style.decimals')}
          value={axis?.decimals ?? null}
          placeholder={0}
          placeholderText={t('editor.style.auto')}
          step={1}
          min={0}
          max={10}
          error={errorOf('decimals', 'decimals')}
          isDisabled={readOnly}
          onCommit={(v, x) => {
            number('decimals', v, x.typing);
          }}
        />
      </div>
    </div>
  );
}
