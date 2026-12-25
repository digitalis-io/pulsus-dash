/**
 * The time range control in the header (IA-020 as amended, #282 Part 2a): a group of the inline
 * quick ranges (15m, 1h, 6h, 24h and 7d, from 1280 px wide) and the trigger. The trigger shows the
 * range description and, for relative ranges on wide viewports (≥ 1520 px), the absolute window,
 * a range that isn't a quick range also shows its length, "1h 17m 35s",
 * and opens `TimeRangeDialog`, loaded on demand and prefetched on hover and focus. If it fails to
 * load, its popover says so, with Retry (#769).
 */
import { useState } from 'react';
import { Button, DialogTrigger } from 'react-aria-components';
import { chunkLoader } from '../app/chunkLoader';
import { useChunk } from '../app/useChunk';
import {
  describeRange,
  formatMoment,
  formatRangeShort,
  quickRangeLabel,
  quickRangeOf,
  type QuickRange,
} from '../i18n/format';
import { formatSpan } from '../i18n/span';
import { t, type MessageId } from '../i18n/t';
import { Dialog } from '../kit/Dialog';
import { Icon } from '../kit/Icon';
import { LoadFailed } from '../kit/LoadFailed';
import { Popover } from '../kit/Popover';
import { SegmentedControl, type SegmentedOption } from '../kit/SegmentedControl';
import { isAbsolute } from '../state/timeExpr';
import { useTimeContext } from '../state/useTimeContext';
import type { TimeRangeDialogProps } from './TimeRangeDialog';
import styles from './TimeRangePicker.module.css';
import { cx } from '../kit/cx';

export const timeRangeLoader = chunkLoader(async () => {
  const m = await import('./TimeRangeDialog');
  return m.TimeRangeDialog;
});

function prefetch(): void {
  timeRangeLoader.load().catch(() => undefined);
}

/** The dialog's content, or until it is in its box, or its failure. */
function LazyTimeRangeDialog(p: TimeRangeDialogProps) {
  const chunk = useChunk(timeRangeLoader);
  if (chunk.kind === 'failed') return <LoadFailed busy={chunk.busy} onRetry={chunk.retry} />;
  if (chunk.kind === 'loading') return <div className={cx(styles['loading'])} aria-busy="true" />;
  const TimeRangeDialog = chunk.value;
  return <TimeRangeDialog {...p} />;
}

/** The inline presets and their short labels. */
const PRESETS = ['15m', '1h', '6h', '24h', '7d'] as const satisfies readonly QuickRange[];
type Preset = (typeof PRESETS)[number];
const SHORT: Readonly<Record<Preset, MessageId>> = {
  '15m': 'time.short.15m',
  '1h': 'time.short.1h',
  '6h': 'time.short.6h',
  '24h': 'time.short.24h',
  '7d': 'time.short.7d',
};

function presetOf(q: QuickRange | null): Preset | null {
  return q !== null && (PRESETS as readonly string[]).includes(q) ? (q as Preset) : null;
}

export function TimeRangePicker() {
  const time = useTimeContext();
  const [open, setOpen] = useState(false);
  const { search, window, timeZone, anchorMs, dispatch } = time;
  const relative = !(isAbsolute(search.from) && isAbsolute(search.to));
  const quick = quickRangeOf(search);
  const options: SegmentedOption<Preset>[] = PRESETS.map((q) => ({
    id: q,
    label: t(SHORT[q]),
    ariaLabel: t('time.presetName', { short: t(SHORT[q]), range: quickRangeLabel(q) }),
  }));
  return (
    <div role="group" aria-label={t('time.dialog')} className={cx(styles['group'])}>
      <span className={cx(styles['presets'])}>
        <SegmentedControl
          label={t('time.presets')}
          tone="toolbar"
          options={options}
          value={presetOf(quick)}
          onChange={(q) => {
            dispatch({ type: 'setRange', from: `now-${q}`, to: 'now' });
          }}
        />
      </span>
      <DialogTrigger isOpen={open} onOpenChange={setOpen}>
        <Button className={cx(styles['trigger'])} onHoverStart={prefetch} onFocus={prefetch}>
          <Icon name="clock" className={cx(styles['clock'])} />
          <span className={cx(styles['range'], quick === null && styles['long'])}>
            {describeRange(search, anchorMs, timeZone)}
          </span>
          {quick === null && (
            // In the range's place on a phone, by the style sheet: the range stays the name.
            <span
              aria-hidden="true"
              className={cx(styles['start'])}
              data-start={formatMoment(window.fromMs, anchorMs, timeZone)}
            />
          )}
          {quick === null && (
            <span className={cx(styles['length'])}>{formatSpan(window.fromMs, window.toMs)}</span>
          )}
          {relative && (
            <span className={cx(styles['absolute'])}>
              {formatRangeShort(window.fromMs, window.toMs, timeZone)}
            </span>
          )}
          <Icon name="chevron-down" className={cx(styles['chevron'])} />
        </Button>
        <Popover placement="bottom end" wash>
          <Dialog aria-label={t('time.dialog')}>
            <LazyTimeRangeDialog
              time={time}
              onClose={() => {
                setOpen(false);
              }}
            />
          </Dialog>
        </Popover>
      </DialogTrigger>
    </div>
  );
}
