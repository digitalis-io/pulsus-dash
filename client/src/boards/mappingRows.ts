/**
 * The rows of the mappings editor and the list they store (#423; T28-005, T28 §4.2). A row is what is typed beside
 * the last valid mapping it made (`stored`), which stays in force while what is typed isn't one. The last row waits:
 * it becomes a mapping with its first valid When and a text or a colour, and another follows. Pure: no React.
 */
import type { FieldMapping } from '../api/types';
import { BLANK, MAX_MAPPING_TEXT, MAX_MAPPINGS } from '../vis/valueMappings';
import { isNewer } from './fieldsEditor';
import { canonicalJson } from './spec';
import { matchText, parseMatch, type Holds } from './mappingText';

export type MappingColourValue = NonNullable<FieldMapping['colour']>;

export interface MappingRow {
  /** Its identity on screen, across moves. */
  readonly id: number;
  /** As typed. */
  readonly when: string;
  readonly show: string;
  readonly colour: MappingColourValue | undefined;
  /** What it stores: the last valid mapping; null while there was none. */
  readonly stored: FieldMapping | null;
}

let lastId = 0;
const newRow = (stored: FieldMapping | null): MappingRow => {
  lastId += 1;
  return {
    id: lastId,
    when: stored === null ? '' : matchText(stored.match),
    show: stored?.text ?? '',
    colour: stored?.colour,
    stored,
  };
};

/** The mappings the rows store, in order. */
export const listOf = (rows: readonly MappingRow[]): FieldMapping[] =>
  rows.flatMap((r) => (r.stored === null ? [] : [r.stored]));

/** What keeps a row's text or When from being stored, or a stored one from taking anything; null: nothing. */
export type RowIssue = 'when' | 'nothing' | 'long' | 'texts' | 'ranges';

const isBlank = (r: MappingRow): boolean =>
  r.when.trim() === '' && BLANK.test(r.show) && r.colour === undefined;

/** The match of what `r` says under When: the stored one while its text is as it was. */
export function matchOf(r: MappingRow, holds: Holds): FieldMapping['match'] | null {
  const was = r.stored?.match;
  return was !== undefined && r.when === matchText(was) ? was : parseMatch(r.when, holds);
}

export function rowIssue(r: MappingRow, holds: Holds): RowIssue | null {
  if (r.stored !== null && isNewer(r.stored)) return null;
  if (r.stored === null && isBlank(r)) return null;
  const match = matchOf(r, holds);
  if (match === null) return 'when';
  if (Array.from(r.show).length > MAX_MAPPING_TEXT) return 'long';
  if (BLANK.test(r.show) && r.colour === undefined) return 'nothing';
  // As it came from another kind or column: kept, and it takes nothing here.
  if (holds === 'numbers' && (match.kind === 'text' || match.kind === 'regex')) return 'texts';
  return holds === 'texts' && match.kind === 'range' ? 'ranges' : null;
}

/** Whether something is typed in `r` that isn't stored. */
export function isDraftRow(r: MappingRow, holds: Holds): boolean {
  if (r.stored === null) return !isBlank(r);
  const issue = rowIssue(r, holds);
  return issue === 'when' || issue === 'nothing' || issue === 'long';
}

/** `r` with the mapping that it makes, when that is valid; else as it is. */
function settled(r: MappingRow, holds: Holds): MappingRow {
  const match = matchOf(r, holds);
  const issue = rowIssue(r, holds);
  if (match === null || issue === 'when' || issue === 'long' || issue === 'nothing') return r;
  // Members of a newer version stay with it.
  const other = Object.fromEntries(
    Object.entries(r.stored ?? {}).filter(([k]) => k !== 'text' && k !== 'colour'),
  );
  return {
    ...r,
    stored: {
      ...other,
      match,
      ...(BLANK.test(r.show) ? {} : { text: r.show }),
      ...(r.colour === undefined ? {} : { colour: r.colour }),
    },
  };
}

/** `r` with `edit`, and with the mapping it makes when that is valid. */
export function editRow(
  r: MappingRow,
  edit: Partial<Pick<MappingRow, 'when' | 'show' | 'colour'>>,
  holds: Holds,
): MappingRow {
  return r.stored !== null && isNewer(r.stored) ? r : settled({ ...r, ...edit }, holds);
}

/**
 * `rows` with a waiting one at the end while there is room for its mapping, and never more than 32 that store something:
 * the last row waits then with what is typed in it, or goes when it is empty. A row that waits is never stored here.
 */
export function withEmpty(rows: readonly MappingRow[]): readonly MappingRow[] {
  const last = rows.at(-1);
  if (last === undefined) return [newRow(null)];
  const before = rows.slice(0, -1);
  if (listOf(before).length >= MAX_MAPPINGS) {
    if (isBlank(last)) return before;
    return last.stored === null ? rows : [...before, { ...last, stored: null }];
  }
  return last.stored === null || listOf(rows).length >= MAX_MAPPINGS
    ? rows
    : [...rows, newRow(null)];
}

/**
 * `rows` after an edit, for values that are `holds`: `withEmpty`, and a waiting row that is valid and has room now makes
 * its mapping. Whoever calls it stores what comes of it.
 */
export function settleRows(rows: readonly MappingRow[], holds: Holds): readonly MappingRow[] {
  const next = withEmpty(rows);
  const last = next.at(-1);
  if (last === undefined || last.stored !== null || isBlank(last)) return next;
  if (listOf(next).length >= MAX_MAPPINGS) return next;
  const now = settled(last, holds);
  return now === last ? next : withEmpty([...next.slice(0, -1), now]);
}

export const rowsOf = (list: readonly FieldMapping[] | undefined): readonly MappingRow[] =>
  withEmpty((list ?? []).map(newRow));

/** A copy of `r` as a row of its own. */
export const copyRow = (r: MappingRow): MappingRow => ({ ...r, id: newRow(null).id });

/** `rows` with row `i` one place up or down among those that store something; itself at either end. */
export function moveRow(rows: readonly MappingRow[], i: number, by: -1 | 1): readonly MappingRow[] {
  const row = rows[i];
  const other = rows[i + by];
  if (row === undefined || other === undefined || row.stored === null || other.stored === null)
    return rows;
  return rows.map((r, k) => (k === i ? other : k === i + by ? row : r));
}

/** Whether two lists are the same, whatever the order of their members. */
export const sameList = (
  a: readonly FieldMapping[] | undefined,
  b: readonly FieldMapping[] | undefined,
): boolean => a === b || canonicalJson(a ?? []) === canonicalJson(b ?? []);

/**
 * The rows of `list`, which has changed from outside: `rows` themselves while they store it; else each row whose mapping
 * is still there, with what is typed in it, new ones for the others, and the row that waits, as it is.
 */
export function reconcileRows(
  rows: readonly MappingRow[],
  list: readonly FieldMapping[] | undefined,
): readonly MappingRow[] {
  if (sameList(listOf(rows), list)) return rows;
  const left = rows.flatMap((r) =>
    r.stored === null ? [] : [{ row: r, key: canonicalJson(r.stored) }],
  );
  const next = (list ?? []).map((m) => {
    const key = canonicalJson(m);
    const at = left.findIndex((x) => x.key === key);
    return at < 0 ? newRow(m) : (left.splice(at, 1)[0]?.row ?? newRow(m));
  });
  const last = rows.at(-1);
  return withEmpty([...next, ...(last?.stored === null && !isBlank(last) ? [last] : [])]);
}
