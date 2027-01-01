/** stub */
export type PatternHow = 'contains' | 'starts' | 'ends' | 'matches';
export const patternOf = (e: { readonly how: string; readonly text: string }): string => e.text;
export const patternWords = (
  value: string,
): { readonly how: PatternHow; readonly text: string } => ({
  how: 'matches',
  text: value,
});
