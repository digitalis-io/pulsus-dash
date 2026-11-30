/**
 * The Clock widget's editor body (T24 §5.1, §5.2a; #199), inside `WidgetEditor`: the live preview
 * (`ClockBody` with the draft), then Zones (up to 12 rows of a time zone and a label, each removable,
 * and Add zone), Hour cycle, Seconds, Date and the countdown (To, an RFC 3339 time with its offset;
 * Label; After: Count up or Hide). Each change writes the vis, keeping only non-default keys. A
 * field shows the draft's live error first (`widgetVisErrors`, the save's own rules), else the last
 * save's. An empty zone is the Context zone.
 */
import { useMemo, type ReactElement } from 'react';
import type { ClockCountdown, ClockZone, VisOptions } from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import { widgetVisErrors } from '../../boards/spec';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { TextField } from '../../kit/TextField';
import type { WidgetEditorBodyProps } from '../registry';
import { clockOptions, type ClockOptions } from '../spec';
import textStyles from '../text/Text.module.css';
import styles from './ClockEditor.module.css';
import { ClockBody } from './ClockBody';

/** The most zones a clock shows (T24 §5.1). */
export const MAX_ZONES = 12;

/** A new countdown: an hour from now, on the minute, in UTC. */
function newCountdown(): ClockCountdown {
  const at = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3_600_000);
  return {
    to: at.toISOString().replace(/\.\d{3}Z$/u, 'Z'),
    label: t('clock.editor.countdownLabel'),
    after: 'countUp',
  };
}

/** The options of `o` with its defaults left out (T24 §5.1). */
export function clockVis(o: ClockOptions): VisOptions {
  const out: VisOptions = {};
  const plain = o.zones.length === 1 && o.zones[0]?.tz === '' && o.zones[0].label === '';
  if (!plain) out.zones = [...o.zones];
  if (o.hourCycle !== 'auto') out.hourCycle = o.hourCycle;
  if (o.seconds) out.seconds = true;
  if (!o.date) out.date = false;
  if (o.countdown !== null) out.countdown = o.countdown;
  return out;
}

export function ClockEditorBody({
  panel,
  title,
  pointer,
  fields,
  readOnly,
  onVis,
}: WidgetEditorBodyProps): ReactElement {
  const o = useMemo(() => clockOptions(panel.vis.options), [panel.vis.options]);
  const live = useMemo(() => widgetVisErrors(panel), [panel]);
  const errorAt = (suffix: string): string | null => {
    const f =
      live.find((x) => x.pointer.startsWith(suffix)) ??
      fields.find((x) => x.pointer.startsWith(`${pointer}${suffix}`));
    return f === undefined ? null : fieldMessage(f.messageKey);
  };
  const set = (next: ClockOptions): void => {
    const options = clockVis(next);
    onVis(Object.keys(options).length === 0 ? { kind: 'clock' } : { kind: 'clock', options });
  };
  const setZone = (i: number, z: ClockZone): void => {
    set({ ...o, zones: o.zones.map((x, k) => (k === i ? z : x)) });
  };
  const name = t('widget.clock.previewLabel', {
    title: title === '' ? t('widget.kind.clock') : title,
  });
  const cd = o.countdown;
  return (
    <>
      <div className={cx(textStyles['preview'])}>
        <ClockBody panel={panel} name={{ label: name }} />
      </div>
      <div className={cx(textStyles['fields'])}>
        <fieldset className={cx(styles['zones'], textStyles['wide'])} data-clock-zones="">
          <legend className={cx(styles['legend'])}>{t('clock.editor.zones')}</legend>
          {o.zones.map((z, i) => (
            // The zones have no id; an edit keeps the row in place.
            <div key={i} className={cx(styles['zone'])} data-clock-zone="">
              <TextField
                label={t('clock.editor.tz', { n: i + 1 })}
                placeholder={t('clock.editor.tzPlaceholder')}
                value={z.tz}
                mono
                isReadOnly={readOnly}
                onChange={(tz) => {
                  setZone(i, { ...z, tz: tz.trim() });
                }}
              />
              <TextField
                label={t('clock.editor.label', { n: i + 1 })}
                placeholder={t('clock.editor.labelPlaceholder')}
                value={z.label}
                isReadOnly={readOnly}
                onChange={(label) => {
                  setZone(i, { ...z, label });
                }}
              />
              <IconButton
                icon="x"
                aria-label={t('clock.editor.remove', { n: i + 1 })}
                isDisabled={readOnly || o.zones.length <= 1}
                onPress={() => {
                  set({ ...o, zones: o.zones.filter((_, k) => k !== i) });
                }}
              />
            </div>
          ))}
          {errorAt('/vis/options/zones') !== null && (
            <p className={cx(styles['error'])} role="alert">
              {errorAt('/vis/options/zones')}
            </p>
          )}
          <div>
            <Button
              variant="secondary"
              isDisabled={readOnly || o.zones.length >= MAX_ZONES}
              onPress={() => {
                set({ ...o, zones: [...o.zones, { tz: 'UTC', label: '' }] });
              }}
            >
              {t('clock.editor.addZone')}
            </Button>
          </div>
        </fieldset>
        <SegmentedControl
          label={t('clock.editor.hourCycle')}
          options={[
            { id: 'auto', label: t('clock.editor.hourCycle.auto') },
            { id: 'h23', label: t('clock.editor.hourCycle.h23') },
            { id: 'h12', label: t('clock.editor.hourCycle.h12') },
          ]}
          value={o.hourCycle}
          onChange={(hourCycle) => {
            set({ ...o, hourCycle });
          }}
          isDisabled={readOnly}
        />
        <div className={cx(styles['checks'])}>
          <Checkbox
            isSelected={o.seconds}
            isDisabled={readOnly}
            onChange={(seconds) => {
              set({ ...o, seconds });
            }}
          >
            {t('clock.editor.seconds')}
          </Checkbox>
          <Checkbox
            isSelected={o.date}
            isDisabled={readOnly}
            onChange={(date) => {
              set({ ...o, date });
            }}
          >
            {t('clock.editor.date')}
          </Checkbox>
        </div>
        <fieldset
          className={cx(styles['zones'], textStyles['wide'])}
          data-clock-countdown-fields=""
        >
          <legend className={cx(styles['legend'])}>{t('clock.editor.countdown')}</legend>
          <Checkbox
            isSelected={cd !== null}
            isDisabled={readOnly}
            onChange={(on) => {
              set({ ...o, countdown: on ? newCountdown() : null });
            }}
          >
            {t('clock.editor.countdownOn')}
          </Checkbox>
          {cd !== null && (
            <div className={cx(styles['countdown'])}>
              <TextField
                label={t('clock.editor.to')}
                placeholder={t('clock.editor.toHint')}
                value={cd.to}
                mono
                isReadOnly={readOnly}
                error={errorAt('/vis/options/countdown')}
                onChange={(to) => {
                  set({ ...o, countdown: { ...cd, to: to.trim() } });
                }}
              />
              <TextField
                label={t('clock.editor.countdownLabelField')}
                value={cd.label}
                isReadOnly={readOnly}
                onChange={(label) => {
                  set({ ...o, countdown: { ...cd, label } });
                }}
              />
              <SegmentedControl
                label={t('clock.editor.after')}
                options={[
                  { id: 'countUp', label: t('clock.editor.after.countUp') },
                  { id: 'hide', label: t('clock.editor.after.hide') },
                ]}
                value={cd.after}
                onChange={(after) => {
                  set({ ...o, countdown: { ...cd, after } });
                }}
                isDisabled={readOnly}
              />
            </div>
          )}
        </fieldset>
      </div>
    </>
  );
}
