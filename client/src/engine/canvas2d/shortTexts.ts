/** The ticks of an axis that has little room for them: a standing bar chart's, and those beside a colour bar. */
import { formatCompact, formatValue, type Unit } from '../../i18n/format';

/** What fits into the 48 px beside standing bars, in the font of an axis. */
const MOST = 7;

/**
 * The texts of `ticks`: compact, and of times as `formatValue` has them, since their ticks stand on minutes, hours and days.
 * Where one of those is too long all are compact, so that no two are in another unit for want of room.
 */
export function shortTexts(ticks: readonly number[], unit: Unit): readonly string[] {
  if (unit.kind === 'time') {
    const whole = ticks.map((t) => formatValue(t, unit));
    if (whole.every((x) => x.length <= MOST)) return whole;
  }
  return ticks.map((t) => formatCompact(t, unit));
}
