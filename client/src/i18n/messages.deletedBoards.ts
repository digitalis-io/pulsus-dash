/** The strings of the deleted boards (SRF-092), loaded with their page. {title} is a board's name, {to} the way to a folder. */
export const deletedBoardsMessages = {
  list: 'Deleted boards, the last deleted first',
  search: 'Search deleted boards',
  hint: 'Type to find a deleted board',
  loading: 'Loading the deleted boards…',
  failed: 'The deleted boards can’t be read now.',
  none: 'No deleted boards',
  'none.hint': 'A board that somebody deletes is listed here, and can be brought back from here.',
  nothing: 'No deleted board is called “{q}”',
  older: 'Show older',
  'older.failed': 'Older ones can’t be read now.',
  'older.changed': 'The list has changed meanwhile. Read it again from the start.',
  again: 'Try again',
  'col.place': 'Was in',
  'col.at': 'Deleted',
  'col.by': 'Deleted by',

  // A row.
  'place.gone': 'Folder is gone',
  'place.back': 'Back in',
  'link.taken': 'Link is taken',
  'link.taken.by': 'Link is taken by “{title}”',
  'link.new': 'New link',
  'link.new.by': 'New link, “{title}” has the old one',
  private: 'Only you can open it',
  open: 'Open',
  back: 'Bring back',
  'back.ask': 'Bring back…',
  button: '{what} “{title}”',

  // What was done, and what went wrong.
  done: '“{title}” is back in {to}',
  'not.deleted': '“{title}” isn’t deleted any more',
  gone: '“{title}” isn’t there any more',
  forbidden: 'You may not edit boards any more, so “{title}” did not come back',
  refused: '“{title}” did not come back: the server refused it',
  unsure: 'No answer came: “{title}” may be back or not. You can press again.',
  'not.back': '“{title}” did not come back. Try again.',

  // The dialog.
  title: 'Bring back “{title}”',
  'folder.gone': 'Its folder “{folder}” was deleted. Where should the board go?',
  'folder.around': 'Its folder “{folder}” was deleted. It comes back into {to}.',
  to: 'Bring back to',
  make: 'Make the folder “{folder}” again in {to}',
  'make.unsure':
    'No answer came: the folder “{folder}” may be made or not. The board is still deleted. You can press again.',
  'make.failed': 'The folder “{folder}” could not be made. Try again.',
  'made.empty': 'The folder “{folder}” was made in {to}, and is empty',
  'made.in': 'The folder “{folder}” was made in {to}',
  'made.holds': 'The folder “{folder}” was made in {to}, and “{title}” may be in it',
  'made.moved': 'The folder “{folder}” that was made in {to} is in {now} now',
  'made.away':
    'The folder “{folder}” that was made here is in {now} now. Choose it there, or press again to make another in {to}.',
  'made.maybe': 'The folder “{folder}” may have been made in {to}',
  show: 'Bring back and show it',
  'private.ask':
    'It was deleted in Personal, and only you can open it. Everyone in the organisation will see it.',
} as const;
