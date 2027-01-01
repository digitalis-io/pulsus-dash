/** The name of a trace query: apart from `name.ts`, since it reads the text and the other pages have no use for the reader. */
import { conditionWords } from '../../traces/query/chips';
import { readQuery, type Condition } from '../../traces/query/read';
import { beginningOf } from './name';

/** "service.name is cart, failed": its conditions in words; if they don't say all of it, how the text begins. */
export function traceName(text: string): string {
  const r = readQuery(text);
  const items = r.steps.flatMap((s) => s.items);
  const all = items.flatMap((i): Condition[] => (i.kind === 'condition' ? [i.condition] : []));
  // Two steps would read as one that has all of it.
  const isWhole = r.steps.length === 1 && r.tail === null && all.length === items.length;
  // That a request is looked for by its first step goes without saying beside anything else.
  const said = all.filter((c) => c.kind !== 'first');
  const fields = said.flatMap((c) => ('field' in c ? [c.field] : []));
  const words = (said.length === 0 ? all : said).map((c) => conditionWords(c, fields));
  return (isWhole && beginningOf(words.join(', '))) || beginningOf(text) || 'TraceQL';
}
