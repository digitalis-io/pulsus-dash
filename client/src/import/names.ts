/**
 * The names that a source panel's queries can give to its series (#888; T28 §4.3), so that a colour left over from a
 * query that is gone takes none of ours. Only what is certain counts: a colour that a series would have had is worse to
 * lose than one too many. Pure.
 */
import { flag, isRec, list, own, rec, text, type Rec } from './json';

/** A query that gives series, as the source has it. */
export interface NamedQuery {
  /** Its text, with the source's variables. */
  readonly text: string;
  /** Its legend text, without credentials; '' for an automatic name. */
  readonly legend: string;
  readonly raw: Rec;
  /** It answers with log lines. */
  readonly lines: boolean;
}

/** The names of one query's series: `start`, then `end`, with anything between them; `end` null: `start` alone. */
interface Names {
  readonly start: string;
  readonly end: string | null;
}

const plain = (s: string): string => s.replace(/\s+/g, ' ').trim();
/** A variable of the board, in either form. */
const VARIABLE = /\$|\[\[/;

function namesOf(q: NamedQuery): Names | null {
  const s = text(q.raw, 'legendFormat');
  // Another text than the file's lost a credential, or is automatic.
  if (q.lines || s !== q.legend || VARIABLE.test(s) || /[\\\r\n\t]/.test(s)) return null;
  // A table's fields are its columns, those of buckets their edges.
  if (!['', 'time_series'].includes(text(q.raw, 'format'))) return null;
  const from = s.indexOf('{{');
  if (from < 0) return plain(s) === '' ? null : { start: plain(s), end: null };
  const to = s.lastIndexOf('}}');
  if (to < from) return null;
  const [start, end] = [plain(s.slice(0, from)), plain(s.slice(to + 2))];
  return start === '' && end === '' ? null : { start, end };
}

const gives = ({ start, end }: Names, name: string): boolean =>
  end === null
    ? name === start
    : name.length >= start.length + end.length && name.startsWith(start) && name.endsWith(end);

/** Whether something in the panel can give a series another name than its query does, or draw something else. */
function mayRename(raw: Rec): boolean {
  const config = rec(raw, 'fieldConfig');
  const reduce = rec(raw, 'options', 'reduceOptions');
  return (
    list(raw, 'transformations').some((t) => !flag(t, 'disabled')) ||
    own(rec(config, 'defaults'), 'displayName') !== undefined ||
    list(config, 'overrides').some((o) =>
      list(o, 'properties').some((p) => text(p, 'id') === 'displayName'),
    ) ||
    flag(reduce, 'values') ||
    text(reduce, 'fields') !== '' ||
    Boolean(own(rec(raw, 'options'), 'timeCompare'))
  );
}

/** Whether `name` is surely of no series of `queries`, whose names are `names`. */
function isAbsent(name: string, names: readonly Names[], queries: readonly NamedQuery[]): boolean {
  // A variable, an escape or a set of labels is read in another way; the source's own names for a field are of any.
  if (VARIABLE.test(name) || /[\\{}]/.test(name) || /^(Time|Value( #.*)?)$/.test(name))
    return false;
  // Two of one name can be told apart by a number or a word in brackets.
  const s = plain(name);
  const alone = s.replace(/ (\d+|\(.*\))$/, '');
  if (s === '' || names.some((n) => gives(n, s) || gives(n, alone))) return false;
  // A field can go by its metric as well as by its legend text.
  return !(
    /^[A-Za-z_:][\w:]*$/.test(s) &&
    queries.some((q) => q.text.includes('__name__') || q.text.split(/[^\w:]+/).includes(s))
  );
}

/**
 * `raw`, a panel of a current kind, without the colours for names that none of its series can have. As it is where that
 * isn't surely known; `queries`: null when some of them can't be read.
 */
export function withoutAbsent(raw: Rec, queries: readonly NamedQuery[] | null): Rec {
  if (queries === null || queries.length === 0 || mayRename(raw)) return raw;
  const names: Names[] = [];
  for (const q of queries) {
    const of = namesOf(q);
    if (of === null) return raw;
    names.push(of);
  }
  const config = rec(raw, 'fieldConfig');
  const overrides = list(config, 'overrides').map((o) => {
    const name = own(rec(o, 'matcher'), 'options');
    const absent =
      text(o, 'matcher', 'id') === 'byName' &&
      typeof name === 'string' &&
      isAbsent(name, names, queries);
    if (!absent || !isRec(o)) return o;
    return { ...o, properties: list(o, 'properties').filter((p) => text(p, 'id') !== 'color') };
  });
  return { ...raw, fieldConfig: { ...config, overrides } };
}
