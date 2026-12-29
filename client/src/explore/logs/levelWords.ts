/** The level in words: `level is error`, not all the spellings that are asked for in the field that holds it. */
import { levelValues } from '../../editor/lang/logql/box';
import type { Chip } from '../../editor/lang/logql/chips';
import { tq } from '../../i18n/messages.logQuery';

/** Null for a chip that isn't about the level, or not about all spellings of some. */
export function levelWords(c: Chip, level: string | null): string | null {
  if (level === null || c.field !== level || c.values === null || !c.anyCase) return null;
  const asked = new Set(c.values.map((v) => v.toLowerCase()));
  const names = [...new Set([...asked].map((v) => levelValues(v)[0] ?? v))];
  if (!names.every((n) => levelValues(n).every((v) => asked.has(v)))) return null;
  const last = names.pop() ?? '';
  const values = names.length === 0 ? last : tq('or', { a: names.join(', '), b: last });
  return tq(c.not ? 'isNot' : 'is', { field: 'level', values });
}
