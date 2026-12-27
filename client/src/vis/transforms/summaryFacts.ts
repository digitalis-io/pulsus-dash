/**
 * The state timeline's summary facts (T21-010; #160 renders them as text): `current` is the
 * highest-ranked display state at the last covered instant across rows, with its series; `change`
 * is that series' latest transition into that state. `extent` and `baselineRatio` are null.
 */
import type { SummaryFacts, TimeWindow } from '../../engine/api';
import { healthRank, type Run } from './stateRuns';

export function summaryFacts(
  title: string,
  rows: readonly Run[],
  w: TimeWindow,
  name: (key: string) => string = (k) => k,
): SummaryFacts {
  // The last covered instant: the latest end of a run with a sample.
  let last = -Infinity;
  for (const r of rows) if (r.samples > 0 && r.toMs > last) last = Math.min(r.toMs, w.toMs);
  const none = { subject: title, current: null, change: null, extent: null, baselineRatio: null };
  if (last === -Infinity) return none;
  // Each row's run there, or its newest sample after it (#857).
  const at = new Map<number, Run>();
  for (const r of rows) {
    if ((r.fromMs < last && last <= r.toMs) || r.fromMs >= w.toMs) at.set(r.series, r);
  }
  let best: Run | undefined;
  for (const r of at.values()) {
    if (best === undefined || healthRank(r.state) > healthRank(best.state)) best = r;
  }
  if (best === undefined) return none;
  const series = name(best.key);
  // Walk back over the series' runs in the same state: the change is into the first of them.
  const own = rows.filter((r) => r.series === best.series);
  let i = own.indexOf(best);
  while (i > 0 && own[i - 1]?.state === best.state) i -= 1;
  const into = own[i];
  const before = own[i - 1];
  return {
    subject: title,
    current: { text: best.text, series },
    change:
      into === undefined || before === undefined
        ? null
        : { series, from: before.text, to: into.text, atMs: into.fromMs },
    extent: null,
    baselineRatio: null,
  };
}
