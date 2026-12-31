/** The words of "Add to a board" (`tb`), a catalogue of its own for whichever page offers it. */
import { fill } from './t';

const addToBoardMessages = {
  title: 'Add to a board',
  where: 'Where',
  'where.old': 'Existing board',
  'where.new': 'New board',
  board: 'Board',
  find: 'Find a board',
  panelTitle: 'Panel title',
  add: 'Add',
  again: 'Try again',
  reading: 'Reading the boards…',
  unread: 'The boards couldn’t be read.',
  none: 'There are no boards yet.',
  first: 'The query has to run first.',

  limit: 'Limit',
  'title.by': '{what} by {by}',

  'no.board': 'Choose a board first.',
  'no.newer': 'This board was saved by a newer version. Reload the page, then add to it.',
  'no.gone': 'This board was deleted. Choose another one.',
  'no.denied': 'Your role can’t change boards.',
  'no.changing': 'Others are changing this board just now. Try again.',
  'no.broken': 'Something else on this board isn’t accepted. Open the board and mend it first.',
  'no.failed': 'The board couldn’t be saved. Try again.',

  'no.unknown':
    'No answer came, so it may be there or not. Press Add again: it is looked for first, and not added twice.',
  'no.maybe':
    'No answer came, so the board may still be made. Look at the list of boards before you press Add again, or there may be two.',
  'no.made':
    '“{title}” was made after all, with this panel on it. Press Add again if you want another board.',
  'no.filters':
    'This query is too long to write the label filters into it. Take the label filters away, or put them into the query.',

  done: 'Added to {board}.',
  open: 'Open {board}',
} as const satisfies Record<string, string>;

export type AddToBoardMessage = keyof typeof addToBoardMessages;

export const tb = (id: AddToBoardMessage, v?: Readonly<Record<string, string | number>>): string =>
  fill(addToBoardMessages[id], v);
