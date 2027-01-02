/** The words of saved queries (`tsq`), a catalogue of its own for the query pages. */
import { fill } from './t';

const savedQueriesMessages = {
  list: 'Saved queries',
  'list.short': 'Saved',
  save: 'Save query…',
  'save.short': 'Save',

  personal: 'Personal',
  shared: 'Shared',
  onlyYou: 'Only you',
  everybody: 'Everybody',
  notPrivate:
    'Not private yet. Until sign-in is set up, everyone who can open this site sees these queries.',
  inLog: 'Only you can open it. What you do in it is in the organisation’s audit log, with names.',

  // The line over the query.
  line: 'Saved query',
  changed: 'changed since',
  change: 'Save changes',
  asNew: 'Save as a new one…',
  off: 'Go on without the name “{title}”',
  'off.unread': 'Go on without the name',
  'line.unread': 'Its name couldn’t be read.',
  stale: 'Somebody changed it. Save yours as a new one, or open it again from Saved queries.',
  newer:
    'The saved one is newer than what is here. Save yours as a new one, or open it again from Saved queries.',
  deleted: 'It was deleted. Save yours as a new one.',
  nothing: 'There is no query to save.',

  // Saving.
  'save.title': 'Save query',
  'save.what': 'What to save',
  'save.change': 'Change “{title}”',
  'save.new': 'Save as a new one',
  'save.name': 'Name',
  'save.who': 'Who sees it',
  'save.shares': 'Everybody will see it.',
  'save.takes': 'Others lose it.',
  'save.go': 'Save',
  cancel: 'Cancel',
  'queries.many': '{n} queries',
  'hidden.one': 'one of them hidden',
  'hidden.many': '{n} of them hidden',
  'rows.by': 'Rows by {by}',

  // Finding.
  find: 'Find by name or query',
  'find.none': 'No saved query has these words.',
  'find.clear': 'Clear the search',
  reading: 'Reading the saved queries…',
  unread: 'The saved queries couldn’t be read.',
  again: 'Try again',
  empty: 'Nothing is saved yet. Write a query, then press {save}',
  justNow: 'just now',
  more: 'More for “{title}”',
  rename: 'Rename…',
  delete: 'Delete…',
  'delete.go': 'Delete',
  'delete.ask': 'It can’t be brought back.',
  'delete.shared': 'It can’t be brought back. Everybody loses it.',
  'row.stale': 'Somebody changed it. Look, then do it again.',
  'row.gone': 'It was deleted by now.',

  // What was done, for those who don't see it.
  'said.opened': '“{title}” is open.',
  'said.saved': '“{title}” was saved.',
  'said.renamed': 'The name is “{title}” now.',
  'said.deleted': '“{title}” was deleted.',

  // Why not.
  'no.title.required': 'Give it a name.',
  'no.title.tooLong': 'The name is too long: at most 200 characters.',
  'no.title.invalid': 'The name has a character that can’t be saved.',
  'no.text.required': 'There is no query to save.',
  'no.text.tooLong': 'The query is too long to be saved.',
  'no.text.invalid': 'The query has a character that can’t be saved.',
  'no.filters.invalid': 'A filter has a character that can’t be saved.',
  'no.tooMany': 'There are as many as can be kept there. Delete one that nobody needs any more.',
  'no.role': 'Your role can’t change what everybody sees.',
  'no.answer': 'No answer came, so it may be done or not. Press again: nothing is done twice.',
  'no.failed': 'It couldn’t be done. Try again.',
} as const satisfies Record<string, string>;

export type SavedQueriesMessage = keyof typeof savedQueriesMessages;

export const tsq = (
  id: SavedQueriesMessage,
  v?: Readonly<Record<string, string | number>>,
): string => fill(savedQueriesMessages[id], v);

/** The words for a key of the server's; null: it has none here. */
export function refusedWords(key: string): string | null {
  const id = key.replace(/^savedQueries\./, 'no.');
  return id in savedQueriesMessages ? tsq(id as SavedQueriesMessage) : null;
}
