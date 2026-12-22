import type { FieldError } from '../../api/types';

/** Stubs: #764's tests come first. */
export const errorText = (key: string): string => key;
export const mapErrors = (fields: readonly FieldError[], _at: readonly number[]) =>
  fields.map((f) => ({ field: '', text: f.messageKey }));
