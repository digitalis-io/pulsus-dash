/**
 * The time zone table the engine's time axis uses (#69 Part 1, plan §4.1; T02-018): the main thread
 * reads the zone's UTC offsets from `Intl` over the window ± one span and sends them as
 * `[startMs, offsetMs]` pairs (at most 64), so the engine carries no zone database. The first pair
 * holds before its start too.
 */

const STEP_MS = 7 * 86_400_000;
const MAX = 64;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The zone's offset at UTC instant `t`, ms (whole seconds, as `Intl` resolves them). */
export function zoneOffset(tz: string, t: number): number {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(t)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  const wall = Date.UTC(
    parts['year'] ?? 1970,
    (parts['month'] ?? 1) - 1,
    parts['day'] ?? 1,
    parts['hour'] ?? 0,
    parts['minute'] ?? 0,
    parts['second'] ?? 0,
  );
  return wall - Math.floor(t / 1000) * 1000;
}

/** The first instant in (lo, hi] whose offset differs from `lo`'s (bisection to the ms). */
function transition(tz: string, lo: number, hi: number): number {
  const at = zoneOffset(tz, lo);
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (zoneOffset(tz, mid) === at) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** The zone's offsets over [fromMs, toMs]: `[startMs, offsetMs]` pairs, the first at `fromMs`. */
export function zoneTable(tz: string, fromMs: number, toMs: number): [number, number][] {
  if (!(Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs >= fromMs)) return [[0, 0]];
  const out: [number, number][] = [[fromMs, zoneOffset(tz, fromMs)]];
  let t = fromMs;
  let o = out[0]?.[1] ?? 0;
  while (t < toMs && out.length < MAX) {
    const next = Math.min(toMs, t + STEP_MS);
    const n = zoneOffset(tz, next);
    if (n !== o) {
      const at = transition(tz, t, next);
      o = zoneOffset(tz, at);
      out.push([at, o]);
      t = at;
      continue;
    }
    t = next;
  }
  return out;
}

/** The table a frame sends for its window: the window ± one span. */
export function windowZone(tz: string, fromMs: number, toMs: number): [number, number][] {
  const span = Math.max(0, toMs - fromMs);
  return zoneTable(tz, fromMs - span, toMs + span);
}
