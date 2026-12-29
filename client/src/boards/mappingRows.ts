/**
 * The rows of the mappings editor and the list they store (#423; T28-005, T28 §4.2). A row is what is typed beside
 * the last valid mapping it made (`stored`), which stays in force while what is typed isn't one. The last row waits:
 * it becomes a mapping with its first valid When and a text or a colour, and another follows. Pure: no React.
 */
import type { FieldMapping } from '../api/types';
import { BLANK, MAX_MAPPING_TEXT, MAX_MAPPINGS } from '../vis/valueMappings';
import { canonicalJson } from './spec';
import { matchText, parseMatch } from './mappingText';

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

const KINDS: readonly string[] = ['value', 'range', 'text', 'regex'];
const ROLES: readonly string[] = ['state', 'series'];

/** Whether only a newer version knows what `m` takes or the sort of its colour. */
export const isNewer = ({ match, colour }: FieldMapping): boolean =>
  !KINDS.includes(match.kind) || (colour !== undefined && !ROLES.includes(colour.role));

/** The mappings the rows store, in order. */
export const listOf = (rows: readonly MappingRow[]): FieldMapping[] =>
  rows.flatMap((r) => (r.stored === null ? [] : [r.stored]));

/** `rows` with a waiting one at the end, while there is room for its mapping. */
export function withEmpty(rows: readonly MappingRow[]): readonly MappingRow[] {
  return rows.at(-1)?.stored === null || listOf(rows).length >= MAX_MAPPINGS
    ? rows
    : [...rows, newRow(null)];
}

export const rowsOf = (list: readonly FieldMapping[] | undefined): readonly MappingRow[] =>
  withEmpty((list ?? []).map(newRow));

/** What keeps a row's text or When from being stored; null when it is, or when nothing is typed. */
export type RowIssue = 'when' | 'nothing' | 'long' | 'texts';

/** The match of what `r` says under When: the stored one while its text is as it was. */
function matchOf(r: MappingRow, texts: boolean): FieldMapping['match'] | null {
  const was = r.stored?.match;
  return was !== undefined && r.when === matchText(was) ? was : parseMatch(r.when, texts);
}

export function rowIssue(r: MappingRow, texts: boolean): RowIssue | null {
  if (r.stored !== null && isNewer(r.stored)) return null;
  const blank = BLANK.test(r.show);
  if (r.stored === null && r.when.trim() === '' && blank && r.colour === undefined) return null;
  const match = matchOf(r, texts);
  if (match === null) return 'when';
  if (Array.from(r.show).length > MAX_MAPPING_TEXT) return 'long';
  if (blank && r.colour === undefined) return 'nothing';
  // As it came from a table: kept, and it takes nothing here.
  return !texts && (match.kind === 'text' || match.kind === 'regex') ? 'texts' : null;
}

/** `r` with `edit`, and with the mapping it makes when that is valid. */
export function editRow(
  r: MappingRow,
  edit: Partial<Pick<MappingRow, 'when' | 'show' | 'colour'>>,
  texts: boolean,
): MappingRow {
  if (r.stored !== null && isNewer(r.stored)) return r;
  const next: MappingRow = { ...r, ...edit };
  const match = matchOf(next, texts);
  const issue = rowIssue(next, texts);
  if (match === null || (issue !== null && issue !== 'texts')) return next;
  // Members of a newer version stay with it.
  const other = Object.fromEntries(
    Object.entries(r.stored ?? {}).filter(([k]) => k !== 'text' && k !== 'colour'),
  );
  return {
    ...next,
    stored: {
      ...other,
      match,
      ...(BLANK.test(next.show) ? {} : { text: next.show }),
      ...(next.colour === undefined ? {} : { colour: next.colour }),
    },
  };
}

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

/** The rows of `list`: `rows` themselves while they store it, else new ones, with the row that waits kept. */
export function reconcileRows(
  rows: readonly MappingRow[],
  list: readonly FieldMapping[] | undefined,
): readonly MappingRow[] {
  if (sameList(listOf(rows), list)) return rows;
  const last = rows.at(-1);
  const waits = last !== undefined && last.stored === null && last.when + last.show !== '';
  return withEmpty([...(list ?? []).map(newRow), ...(waits ? [last] : [])]);
}
