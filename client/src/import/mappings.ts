/** A source's value mappings (#423). Nothing yet. */
import type { FieldMapping } from '../api/types';

export { mappingsOf } from './fieldConfig';
export const textMappings = (_xs: readonly unknown[], _o: { all?: boolean }) => ({
  entries: [] as FieldMapping[],
  lost: [] as string[],
  look: [] as string[],
  labels: [] as string[],
});
export const paintMappings = (_input: unknown): { lists: FieldMapping[][] } | null => null;
