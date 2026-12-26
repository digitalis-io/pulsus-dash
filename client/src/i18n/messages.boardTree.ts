/** The board tree's strings (#877), a catalogue of its own that loads with it (`tt`). */
export const boardTreeMessages = {
  tree: 'Boards',
  add: 'New board or folder',
  newBoard: 'New board',
  newFolder: 'New folder',
  actions: 'Actions for {title}',

  // The rows' menus.
  newBoardHere: 'New board here',
  newFolderHere: 'New folder here',
  tooDeep: 'Folders go five levels deep',
  openTab: 'Open in new tab',
  star: 'Star',
  unstar: 'Unstar',
  rename: 'Rename',
  move: 'Move to…',
  delete: 'Delete…',

  // What takes the place of rows.
  none: 'No boards yet',
  empty: 'Empty',
  cut: 'Not all boards are shown',

  // The dialogs.
  name: 'Name',
  in: 'In',
  top: 'Boards',
  cancel: 'Cancel',
  create: 'Create',
  save: 'Save',
  'folder.new': 'New folder',
  'folder.rename': 'Rename folder',
  'folder.delete': 'Delete folder',
  'move.title': 'Move “{title}”',
  'move.to': 'Move to',
  'move.go': 'Move',
  'block.here': 'It is here',
  'block.itself': 'Itself',
  'block.inside': 'Inside it',
  'block.tooDeep': 'Too deep',
  'block.nameTaken': 'Name in use',
  'delete.ask': 'Delete “{title}”?',
  'delete.moves': 'Its {what} to “{to}”.',
  'delete.unknown': 'Its boards and folders move to “{to}”.',
  'delete.empty': 'It is empty.',
  'delete.kept': 'No board is deleted.',
  'board.one': '1 board',
  'board.many': '{n} boards',
  'folder.one': '1 folder',
  'folder.many': '{n} folders',
  both: '{a} and {b}',
  'moves.one': '{what} moves',
  'moves.many': '{what} move',
  'rules.one': '1 alert rule keeps this folder’s name.',
  'rules.many': '{n} alert rules keep this folder’s name.',

  // The status line.
  'did.create': 'Created “{title}”',
  'did.rename': 'Renamed to “{title}”',
  'did.move': 'Moved “{title}” to {to}',
  'did.delete': 'Deleted “{title}”. {what} moved to {to}',
  'did.deleteEmpty': 'Deleted “{title}”',
  'did.starFailed': 'The star could not be saved',

  // Refusals, by the server's message key.
  failed: 'The change could not be saved. Try again.',
  gone: 'This was deleted meanwhile.',
  'folders.title.required': 'Enter a name',
  'folders.title.tooLong': 'Use at most 100 characters',
  'folders.title.invalid': 'The name has a character that can’t be used',
  'folders.title.taken': 'A folder with this name is already here',
  'folders.parent.unknown': 'That folder was deleted meanwhile',
  'folders.parent.ownSubtree': 'A folder can’t move into itself',
  'folders.parent.tooDeep': 'Folders go five levels deep',
  'folders.tooMany': 'There are 500 folders, the most there can be',
  'folders.delete.nameTaken':
    '“{to}” already has a folder “{title}”. Rename or move one of the two first.',
  'boards.folder.unknown': 'That folder was deleted meanwhile',
} as const;

export type BoardTreeMessageId = keyof typeof boardTreeMessages;
