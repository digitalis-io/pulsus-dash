/**
 * The state timeline's segment texts (T21-009, T21 §4.2), shared by the readout, the crosshair
 * slider's value text and the table: no React and no CSS, so the e2e helpers can import them.
 */
import type { HoverItem, Unit } from '../engine/api';
import { formatTime, formatValue } from '../i18n/format';
import { t } from '../i18n/t';

export type Segment = Extract<HoverItem, { kind: 'segment' }>;

/** The part's text, "(in other)" for a member of "other (n)". */
export const partText = (p: Segment['part']): string =>
  p.inOther ? t('inspector.state.inOther', { text: p.text }) : p.text;

/** "Shown as" text: the drawn text, "(reduced: n parts)" on a reduction. */
export const shownText = (s: Segment): string =>
  s.reason === 'reduced'
    ? t('inspector.state.reduced', { text: s.displayed.text, n: s.parts })
    : s.displayed.text;

/** The slider's value text for a focused or hovered segment. */
export function segmentText(s: Segment, unit: Unit, tz: string): string {
  return t('chart.state.valueText', {
    time: formatTime(s.atMs, tz),
    text: partText(s.part),
    value: s.part.value === null ? t('state.noData') : formatValue(s.part.value, unit),
    shown: shownText(s),
  });
}
