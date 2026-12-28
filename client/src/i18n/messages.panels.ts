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
} as const;
