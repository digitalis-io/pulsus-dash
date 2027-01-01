/**
 * The values of a trace query. TraceQL has types: a step whose `attempt` is the number 1 isn't found by `"1"`. So a value
 * is never without its type, from the answers of the API into the text and back.
 */
import type { TraceValue } from '../../api/traces';
import { quote } from '../../editor/lang/strings';

/**
 * A value with its type, as the API gives it. Here its text has one form: a duration as `durationText` writes it, numbers
 * without an exponent or needless zeros. `valueOf` makes it from any.
 */
export type Value = TraceValue;
export type ValueType = Value['type'];

export const STATUSES: readonly string[] = ['error', 'ok', 'unset'];
export const KINDS: readonly string[] = [
  'server',
  'client',
  'producer',
  'consumer',
  'internal',
  'unspecified',
];

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d{1,3}))?$/i;

/** `text` as a plain decimal number, digit for digit; null when it is none. */
export function decimal(text: string): string | null {
  const [, sign, whole = '', part = '', exponent = '0'] = DECIMAL.exec(text) ?? [];
  if (whole + part === '') return null;
  const point = whole.length + Number(exponent);
  const digits = `${'0'.repeat(Math.max(0, -point))}${whole}${part}`.padEnd(point, '0');
  const at = Math.max(0, point);
  const before = digits.slice(0, at).replace(/^0+(?=\d)/, '') || '0';
  const after = digits.slice(at).replace(/0+$/, '');
  const size = after === '' ? before : `${before}.${after}`;
  return sign === '-' && size !== '0' ? `-${size}` : size;
}

const MOST = 2n ** 63n - 1n;

const NS: Readonly<Record<string, bigint>> = {
  ns: 1n,
  us: 1_000n,
  µs: 1_000n,
  ms: 1_000_000n,
  s: 1_000_000_000n,
  m: 60_000_000_000n,
  h: 3_600_000_000_000n,
};
const PIECE = /(?:(\d+)(?:\.(\d+))?|\.(\d+))(ns|us|µs|ms|s|m|h)/y;

/** `1.5s` or `1m1.5s` in whole ns; null when it is no duration, or not of whole ns. */
export function durationNs(text: string): bigint | null {
  let sum = 0n;
  PIECE.lastIndex = 0;
  while (PIECE.lastIndex < text.length) {
    const m = PIECE.exec(text);
    if (m === null) return null;
    const [, whole = '0', part = m[3] ?? '', , unit = ''] = m;
    const size = BigInt(whole + part) * (NS[unit] ?? 0n);
    const scale = 10n ** BigInt(part.length);
    if (size % scale !== 0n) return null;
    sum += size / scale;
  }
  return text === '' || sum > MOST ? null : sum;
}

/** A duration as a query has it: `2.84s`, `604ms`, `2h`. Exact; null for less than nothing or part of a ns. */
export function durationText(ns: bigint | number): string | null {
  if (typeof ns === 'number' && !Number.isSafeInteger(ns)) return null;
  const n = BigInt(ns);
  if (n < 0n || n > MOST) return null;
  if (n === 0n) return '0s';
  for (const unit of ['h', 'm']) {
    const size = NS[unit] ?? 1n;
    if (n % size === 0n) return `${n / size}${unit}`;
  }
  const [unit, places] =
    n >= 1_000_000_000n
      ? ['s', 9]
      : n >= 1_000_000n
        ? ['ms', 6]
        : n >= 1_000n
          ? ['us', 3]
          : ['ns', 0];
  return `${decimal(`${n}e-${places}`) ?? ''}${unit}`;
}

/** What `text` is as a value of this type, such as one that was typed; null when it is none, or a query can't hold it. */
export function valueOf(type: ValueType, text: string): Value | null {
  const made = (value: string | null): Value | null => (value === null ? null : { type, value });
  switch (type) {
    case 'string':
      // Half of a character has no bytes.
      return /\p{Surrogate}/u.test(text) ? null : made(text);
    case 'int': {
      if (!/^[+-]?\d{1,30}$/.test(text)) return null;
      const n = BigInt(text.replace('+', ''));
      return n > MOST || n < -MOST - 1n ? null : made(n.toString());
    }
    case 'float':
      return made(decimal(text));
    case 'bool':
      return text === 'true' || text === 'false' ? made(text) : null;
    case 'duration': {
      const ns = durationNs(text);
      return ns === null ? null : made(durationText(ns));
    }
    case 'keyword':
      return STATUSES.includes(text) || KINDS.includes(text) ? made(text) : null;
  }
}

/** A value as a query writes it, `nil` for none; null when it can't be written. */
export function literalOf(v: Value | null): string | null {
  if (v === null) return 'nil';
  const own = valueOf(v.type, v.value);
  if (own === null) return null;
  if (own.type === 'string') return quote(own.value);
  // With a point, so that it is read as one again.
  return own.type === 'float' && !own.value.includes('.') ? `${own.value}.0` : own.value;
}

export const sameValue = (a: Value | null, b: Value | null): boolean =>
  a === b || (a !== null && b !== null && a.type === b.type && a.value === b.value);

/** A number is one whether it is whole or not. */
const kindOf = (t: ValueType): string => (['int', 'float', 'duration'].includes(t) ? 'size' : t);

/** Whether the values are of one type, but for none: only then one can be another one than all of them. */
export const areAlike = (values: readonly (Value | null)[]): boolean =>
  new Set(values.flatMap((v) => (v === null ? [] : [kindOf(v.type)]))).size < 2;
