/** Stub (#674 tests first). */
export interface DiffPart {
  readonly kind: 'same' | 'del' | 'add';
  readonly text: string;
}

export function textDiff(_a: string, _b: string): { readonly rule: DiffPart[]; readonly panel: DiffPart[] } {
  return { rule: [], panel: [] };
}
