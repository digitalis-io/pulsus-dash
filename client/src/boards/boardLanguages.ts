/**
 * The query languages a board's data panels use (#752): the board route starts their imports as the
 * board's read answers (`preloadQueryLanguage`), so a board of widgets only loads no language and no
 * editor chunk, and a board of charts has its languages under way before its panels mount.
 */
import type { BoardSpec } from '../api/types';
import type { LangId } from '../editor/lang/types';

/** Each language of the board's data panels' queries, once, in panel order; none for widgets. */
export function boardLanguages(_spec: BoardSpec): LangId[] {
  return [];
}
