/** The strings of panels and boards that came with #888 A3, apart from the catalogue so they load with a board. */
export const panelMessages = {
  // A complete answer with nothing to draw.
  'panel.noData': 'No data',
  'panel.noData.range': 'Nothing in this time range',
  'panel.noData.values': 'The series have no values in this time range',
  // Several queries of one panel: at least one answers a scalar or a string, and none a series.
  'panel.singleValues': 'A single value can’t be shown in a panel of several queries.',
  // Above a board whose spec has members this version doesn't know.
  'board.newer': 'This board uses settings of a newer version. Reload the page.',
  // In the conflict dialog, when the other side is such a board.
  'board.conflictNewer':
    'It uses settings of a newer version, which yours would remove. Reload the page to save changes.',
  'board.keepEditing': 'Keep editing',
  // Under the title field in the editors, when the title has a variable.
  'editor.title.shows': 'Shows: {title}',
  // The columns of a table (board spec v36).
  'unit.group.date': 'Date and time',
  'unit.id.dateTime': 'Date from milliseconds',
  'unit.id.dateTimeSeconds': 'Date from seconds',
  'column.rename': 'Rename…',
  'column.unit': 'Unit…',
  'column.decimals': 'Decimals…',
  'column.format': 'Name and format of {column}',
  'column.formatOf': 'Name and format…',
  'column.name': 'Name',
  'column.asTable': 'As the table',
  'column.whenEmpty': 'When empty',
  'table.exprNames': 'An expression names renamed columns as they were: {names}',
  'column.reset': 'Reset',
  'column.done': 'Done',
  'column.query': 'Query {ref}',
  'column.full':
    'This table has {n} overrides, as many as it can have. Remove one under Overrides to change this column.',
  'column.long': 'The name of this column is too long to be given settings of its own.',
  'editor.table.columnsShown': 'The first {n} of {total} columns',
  'editor.fields.empty.table': 'Give chosen columns a name, a unit or decimals of their own.',
  'editor.fields.all.table': 'All columns',
  'editor.fields.with.table': 'Columns with',
  'editor.fields.matchesNone.table': 'matches 0 columns',
  'editor.fields.draftMatch.table': 'Not saved yet: say which columns it is for',
  'editor.fields.closingMatch.table': 'This override has no columns yet. Close again to drop it.',
} as const;
