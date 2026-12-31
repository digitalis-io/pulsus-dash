/** Lengths of time in a trace, in ns: `2.84 s`, `589 ms`, `1.0 ms`, `42 µs`. */

const S = 1e9;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** `3 min 20 s`: the two largest units, the second only when it is there. */
function long(ns: number): string {
  const [size, name, below, small] =
    ns >= DAY
      ? ([DAY, 'd', HOUR, 'h'] as const)
      : ns >= HOUR
        ? ([HOUR, 'h', MIN, 'min'] as const)
        : ([MIN, 'min', S, 's'] as const);
  const whole = Math.round(ns / below) * below;
  const n = Math.floor(whole / size);
  const rest = Math.round((whole - n * size) / below);
  return rest === 0 ? `${String(n)} ${name}` : `${String(n)} ${name} ${String(rest)} ${small}`;
}

/** A duration, in three digits or so. */
export function took(ns: number): string {
  // Each unit ends where it would be rounded up to the next.
  if (ns >= 99.95 * S) return long(ns);
  if (ns >= 9.995 * S) return `${(ns / S).toFixed(1)} s`;
  if (ns >= 0.9995 * S) return `${(ns / S).toFixed(2)} s`;
  if (ns >= 9.95e6) return `${(ns / 1e6).toFixed(0)} ms`;
  if (ns >= 0.9995e6) return `${(ns / 1e6).toFixed(1)} ms`;
  if (ns >= 999.5) return `${(ns / 1e3).toFixed(ns < 9950 ? 1 : 0)} µs`;
  return ns === 0 ? '0' : `${ns.toFixed(0)} ns`;
}

const UNITS = [
  [DAY, 'd'],
  [HOUR, 'h'],
  [MIN, 'min'],
  [S, 's'],
] as const;

/** `1 h 5 min 10 s`: down to the unit in which `step` can be told. */
function longMoment(ns: number, step: number): string {
  const [least] = UNITS.find(([size]) => step >= size) ?? [S];
  let rest = Math.round(ns / least) * least;
  const out: string[] = [];
  for (const [size, name] of UNITS) {
    const n = Math.floor(rest / size);
    rest -= n * size;
    if (n > 0) out.push(`${String(n)} ${name}`);
  }
  return out.join(' ');
}

/** A moment, told apart from another one `step` away. */
export function moment(ns: number, step: number): string {
  if (ns === 0) return '0';
  if (Math.abs(ns) >= 2 * MIN && step >= S) return longMoment(ns, step);
  const [size, name, least] =
    Math.abs(ns) >= S
      ? ([S, 's', Math.abs(ns) >= 10 * S ? 1 : 2] as const)
      : Math.abs(ns) >= 1e6
        ? ([1e6, 'ms', 0] as const)
        : ([1e3, 'µs', 0] as const);
  const digits = Math.max(least, Math.ceil(-Math.log10(step / size) - 1e-9));
  return `${(ns / size).toFixed(Math.min(9, Math.max(0, digits)))} ${name}`;
}

/** Steps of an axis above a minute. */
const LONG_STEPS = [1, 2, 5, 10, 15, 30]
  .map((n) => n * MIN)
  .concat(
    [1, 2, 3, 6, 12].map((n) => n * HOUR),
    [1, 2, 5, 10, 20, 50].map((n) => n * DAY),
  );

/** About `n` round moments from `from` to `to`, and how far they are apart. */
export function ticks(from: number, to: number, n: number): { at: number[]; step: number } {
  const least = Math.max(1, (to - from) / n);
  const p = 10 ** Math.floor(Math.log10(least));
  const decimal = [1, 2, 5, 10].map((k) => k * p).find((s) => s >= least) ?? least;
  const step = decimal > 50 * S ? (LONG_STEPS.find((s) => s >= least) ?? decimal) : decimal;
  const at: number[] = [];
  for (let k = Math.ceil(from / step); k * step <= to; k++) at.push(k * step);
  return { at, step };
}
