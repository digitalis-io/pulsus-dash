/**
 * The draft condition as the preview draws it (#528 §3.3; ALR-100, T27-013): `ThresholdLine`s on
 * the preview's own line chart, in the severity's state, and the chip that names the condition.
 * Lines only: no breach colouring, markers or counts, and no true/false claim (the backtest is
 * #627). Change and No data draw no line.
 */
import type { ThresholdLine, ThresholdState } from '../engine/api';
import { parseNumber } from '../kit/Stepper';
import type { DraftCondition, Severity } from './draft';
import { burnText } from './ruleChip';

/** SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch: the strip's and the lines' state. */
export function severityState(s: Severity): ThresholdState {
  switch (s) {
    case 'SEV1':
      return 'failing';
    case 'SEV4':
      return 'watch';
    default:
      return 'degraded';
  }
}

const SYMBOL: Readonly<Record<string, string>> = { above: '>', below: '<' };

/** `" · 5m"` for a `for` other than 0. */
const forPart = (forDur: string): string => (forDur === '0' || forDur === '' ? '' : ` · ${forDur}`);

/** The chip: "⚠ SEV2 > 0.02 · 5m", "⚠ SEV2 outside 1–5 · 5m", "⚠ SEV2 increase 10% over 15m · 5m". */
export function conditionChip(c: DraftCondition, sev: Severity, forDur: string): string {
  const head = `⚠ ${sev}`;
  switch (c.type) {
    case 'threshold':
      return `${head} ${SYMBOL[c.op] ?? c.op} ${c.value}${forPart(forDur)}`;
    case 'range':
      return `${head} ${c.op} ${c.low}–${c.high}${forPart(forDur)}`;
    case 'change':
      return `${head} ${c.op} ${c.by}${c.byMode === 'percent' ? '%' : ''} over ${c.over}${forPart(forDur)}`;
    case 'noData':
      return `${head} no data for ${c.over}${forPart(forDur)}`;
    case 'sloBurn':
      return `${head} ${burnText(c.windows)}${forPart(forDur)}`;
  }
}

/**
 * The lines of the condition: one at a threshold, the low and the high of a range, none for
 * Change and No data or while a number does not read.
 */
export function previewThresholds(
  c: DraftCondition,
  sev: Severity,
  forDur: string,
): readonly ThresholdLine[] | undefined {
  const state = severityState(sev);
  const read = (t: string): number | null => {
    const v = parseNumber(t);
    return typeof v === 'number' ? v : null;
  };
  if (c.type === 'threshold') {
    const value = read(c.value);
    return value === null ? undefined : [{ value, state, label: conditionChip(c, sev, forDur) }];
  }
  if (c.type === 'range') {
    const low = read(c.low);
    const high = read(c.high);
    if (low === null || high === null) return undefined;
    return [
      { value: low, state, label: `⚠ ${sev} low ${c.low}` },
      { value: high, state, label: `⚠ ${sev} high ${c.high}` },
    ];
  }
  return undefined;
}
