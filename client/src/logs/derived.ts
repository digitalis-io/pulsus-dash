/** The derived list's bound and notes (T26-020; #372): stub. */
export const DERIVED_ROWS = 0;

export function derivedNotes(_s: {
  readonly filter: boolean;
  readonly dedupe: boolean;
  readonly complete: boolean;
  readonly capped: boolean;
  readonly hidden: number;
  readonly matches: number;
  readonly text: string;
}): string[] {
  return [];
}
