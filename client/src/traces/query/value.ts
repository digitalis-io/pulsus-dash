import type { TraceTagValues } from '../../api/traces';

export type Value = TraceTagValues['values'][number];
export type ValueType = Value['type'];

export const decimal = (text: string): string | null => `${text}?`;
export const durationNs = (text: string): bigint | null => BigInt(-text.length - 1);
export const durationText = (ns: bigint | number): string | null => `${ns}?`;
export const valueOf = (type: ValueType, text: string): Value | null => ({
  type,
  value: `${text}?`,
});
export const literalOf = (v: Value | null): string | null => `${v?.value ?? ''}?`;
