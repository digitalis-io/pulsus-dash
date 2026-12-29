/** The level in words: `level is error`, not all the spellings that are asked for in the field that holds it. */
import { levelValues } from '../../editor/lang/logql/box';
import type { Chip } from '../../editor/lang/logql/chips';
import { tq } from '../../i18n/messages.logQuery';

/** Null for a chip that isn't about the level, or asks for some of the spellings in any case only. */
export function levelWords(c: Chip, level: string | null): string | null {
  if (level === null || c.field !== level || c.values === null) return null;
  if (!c.anyCase) return words(c, c.values);
  const asked = new Set(c.values.map((v) => v.toLowerCase()));
  const names = [...new Set([...asked].map((v) => levelValues(v)[0] ?? v))];
  if (!names.every((n) => levelValues(n).every((v) => asked.has(v)))) return null;
  return words(c, names);
}

function words(c: Chip, values: readonly string[]): string {
  const rest = values.slice(0, -1).join(', ');
  const last = values.at(-1) ?? '';
  return tq(c.not ? 'isNot' : 'is', {
    field: 'level',
    values: rest === '' ? last : tq('or', { a: rest, b: last }),
  });
}
