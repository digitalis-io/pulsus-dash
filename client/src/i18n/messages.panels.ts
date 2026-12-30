/** The strings of panels and boards that came with #888 A3, apart from the catalogue so they load with a board. */
export const panelMessages = {
  // A complete answer with nothing to draw.
  'panel.noData': 'No data',
  // The sign in a small panel's header for what its tiles leave no room to say.
  'panel.notes': 'Notes on {title}',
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
  // A gauge's and a bullet's tiles have a stat's texts; the bars and slices (board spec v39) their own.
  'editor.fields.empty.bars': 'Give chosen bars decimals, a name or a no-value text of their own.',
  'editor.fields.all.bars': 'All bars',
  'editor.fields.with.bars': 'Bars with',
  'editor.fields.matchesNone.bars': 'matches 0 bars',
  'editor.fields.draftMatch.bars': 'Not saved yet: say which bars it is for',
  'editor.fields.closingMatch.bars': 'This override has no bars yet. Close again to drop it.',
  'editor.fields.empty.slices': 'Give chosen slices decimals or a name of their own.',
  'editor.fields.all.slices': 'All slices',
  'editor.fields.with.slices': 'Slices with',
  'editor.fields.matchesNone.slices': 'matches 0 slices',
  'editor.fields.draftMatch.slices': 'Not saved yet: say which slices it is for',
  'editor.fields.closingMatch.slices': 'This override has no slices yet. Close again to drop it.',
  'editor.fields.oneUnit.bars':
    'These bars share one axis, so they have one unit. Set it under Unit.',
  'editor.fields.oneUnit.slices':
    'These slices share one whole, so they have one unit. Set it under Unit.',
  'editor.fields.apart.thresholds': 'thresholds',
  'editor.fields.apart.target': 'target',
  'editor.fields.apart.limits': 'limits',
  'editor.fields.apart.two': '{a} and {b}',
  'editor.fields.apart.three': '{a}, {b} and {c}',
  'editor.fields.apart.one': 'The panel’s {what} is in {unit}, so it doesn’t apply here.',
  'editor.fields.apart.many': 'The panel’s {what} are in {unit}, so they don’t apply here.',
  'editor.fields.apart.oneSome':
    'The panel’s {what} is in {unit}, so it doesn’t apply to some of these tiles.',
  'editor.fields.apart.manySome':
    'The panel’s {what} are in {unit}, so they don’t apply to some of these tiles.',
  // The minimum step of a panel and the data interval of its queries (board spec v37).
  'step.min': 'Minimum step',
  'step.min.hint': 'Auto',
  'step.min.help':
    'The points are at least this far apart. If the line has gaps or is too jagged on short time ranges, enter for example 5m.',
  'step.interval.help':
    'How often this data arrives. If that is once a minute and the field is empty, rates have gaps or stay empty: enter 1m.',
  'step.interval': 'Data interval',
  'step.intervalRef': 'Data interval {ref}',
  'step.interval.hint': '15s',
  'step.now': 'Now one point per {step}',
  'step.nowAt': 'Now a step of {step}',
  'step.bad': '${name} isn’t a duration from 15 s to 1 d: the step follows the width',
  'field.board.query.dataInterval.invalid':
    'Enter a time from 15s to 1d, such as 30s, 1m or 1h, or one variable, such as $res',
  'field.board.panel.minStep.invalid':
    'Enter a time from 15s to 1d, such as 30s, 1m or 1h, or one variable, such as $res',
  'board.save.stepUnsupported':
    'This server does not support a minimum step or a data interval yet',
  // A variable of a kind that this version of the page doesn't know (board spec v40 on).
  'variables.newer': 'This variable needs a newer version of the page. Reload the page.',
  'panel.variableNewer': 'The variable {label} needs a newer version of the page. Reload the page.',
  // A text variable (board spec v46): its field above the board, the panels that use it, and its form.
  'variables.emptyText': '(empty)',
  'variables.text.apply': 'Press Enter to apply',
  'variables.text.regex': 'Regular expression',
  'variables.text.clear': 'Clear {label}',
  'variables.pattern.unclosed': 'A ( or [ is not closed',
  'variables.pattern.unopened': 'A ) has no (',
  'variables.pattern.escape': 'Nothing follows the last \\',
  'variables.pattern.repeat': 'Nothing before *, + or ? to repeat',
  'variables.pattern.unsupported': 'This syntax can’t be used here',
  'panel.variablePattern': 'The text of {label} isn’t a complete regular expression.',
  'varEditor.kind.text': 'Text',
  'varEditor.pattern': 'The text is a regular expression',
  'varEditor.text.plain':
    'Found as it is typed, in the same case, also where a query matches a pattern.',
  'varEditor.text.pattern':
    'Takes a|b, .* or (?i)error. For queries that match a pattern: |~, !~ or =~.',
  // On a panel drawn without some of its settings, and on one that failed while it was drawn.
  'panel.cut': 'Some settings need a newer version of the page',
  'panel.broken': 'This panel could not be drawn.',
  'panel.broken.again': 'Try again',
  // What a panel shows, in words (board spec v40): the button in its header, and the editors' field.
  'panel.about': 'About {title}',
  'editor.description': 'Description',
  'editor.description.hint': 'Markdown: bold, lists, links',
  'editor.description.count': '{n} of {max} characters',
  'field.board.panel.description.invalid': 'Use 1 to 2,000 characters, without control characters',
  'board.save.descriptionUnsupported': 'This server does not support panel descriptions yet',
  // A legend's columns, place and first sort (board spec v41).
  'legend.min': 'Min',
  'editor.legend.values': 'Values',
  'editor.legend.values.one': 'A table shows at least one value',
  'editor.legend.below.width': 'Shown below on the board: beside the chart it needs a wider panel.',
  'editor.legend.below.height':
    'Shown below on the board: beside the chart it needs a higher panel.',
  'editor.legend.sort': 'Sort by',
  'editor.legend.sort.none': 'As answered',
  'editor.legend.sort.series': 'Name',
  'editor.legend.order': 'Order',
  'editor.legend.order.high': 'High first',
  'editor.legend.order.low': 'Low first',
  'editor.legend.order.az': 'A to Z',
  'editor.legend.order.za': 'Z to A',
  'field.board.legend.columns.invalid': 'Choose 1 to 4 of Min, Mean, Max and Last',
  'field.board.legend.sort.invalid': 'Sort by Name, Min, Mean, Max or Last, up or down',
  'board.save.legendTableUnsupported': 'This server does not support this legend setting yet',
  // A colour of its own for a series, tile, bar or slice (board spec v42).
  'editor.fields.colour': 'Colour',
  'editor.fields.mappings': 'Mappings',
  'colour.byMappings': 'A value with a mapped state shows that state’s colour.',
  'colour.byThresholds': 'Thresholds colour this panel: this colour doesn’t show.',
  'colour.byValue': 'The chart is coloured by value: this colour shows only on a second axis.',
  'colour.nowhere': 'This panel’s colour is None: this colour doesn’t show.',
  'colour.trendOnly': 'This panel’s colour is None: only the trend line shows this colour.',
  'colour.scale': 'By value',
  'colour.tiles': 'The colours that would read as a warning on a tile are left out.',
  'colour.of': 'Colour of {name}',
  'colour.key': 'Left arrow: colour',
  'colour.automatic': 'Automatic',
  'colour.undo': 'Undo',
  'colour.long':
    'The name of this series is over {n} characters. Set its colour under Overrides, with a pattern.',
  'colour.full': 'This panel has {n} overrides already, the most it can have.',
  'colour.twins':
    'Another query has a series with this name and these labels. Set the colour under Overrides, by query.',
  'field.board.fields.colour.invalid': 'Choose one of the colours',
  'board.save.fieldColourUnsupported': 'This server does not support a colour of its own yet',
  // The editor of value mappings: "0 is DOWN in red" (#423).
  'column.values': 'Values…',
  'mappings.when': 'When',
  'mappings.show': 'Show',
  'mappings.colour': 'Colour',
  'mappings.noColour': 'No colour',
  'mappings.add': 'Add…',
  'mappings.upDown': 'Up / down',
  'mappings.upDown.does': 'Up / down: 1 shows UP, 0 shows DOWN',
  'mappings.up': 'UP',
  'mappings.down': 'DOWN',
  'mappings.row': 'Mapping {n}, {when} shows {what}',
  'mappings.rowNewer': 'Mapping {n}, of a newer version',
  'mappings.rowNew': 'New mapping',
  'mappings.menu': 'Mapping {n} menu',
  'mappings.moved': 'Mapping moved to {n} of {total}',
  'mappings.removed': 'Removed the mapping of {when}',
  'mappings.removedNewer': 'Removed the mapping',
  'mappings.limit': 'Up to {n} mappings',
  'mappings.now': 'In this panel now',
  'mappings.nowHere': 'Here now',
  'mappings.now.times': '{value}, {n} times',
  'mappings.now.add': '{value}: add a mapping',
  'mappings.now.shows': '{value}: shows {what}',
  'mappings.noValue': 'No value shows as',
  'mappings.bad.when': 'Enter a number, a range such as 1 to 5, or >= 80.',
  'mappings.bad.whenTexts':
    'Enter a number, a range such as 1 to 5, >= 80, a text or a /pattern/. In quotes everything is a text: "80".',
  'mappings.bad.whenOnlyTexts':
    'Enter a text, a /pattern/ or "" for an empty cell. In quotes everything is a text: "/a/".',
  'mappings.bad.range':
    'A range takes no text. Write "{text}" in quotes for this text, or a pattern such as /5\\d\\d/.',
  'mappings.bad.zeros': 'Write the number without zeros in front: {number}.',
  'mappings.bad.zerosText': 'For the text, "{text}".',
  'mappings.bad.full': 'There are {n} mappings already. Remove one to store this.',
  'mappings.bad.ranges': 'This column has texts. A range takes nothing here.',
  'mappings.bad.waits': 'Not stored yet. Press Enter to store it.',
  'mappings.closing': 'Close again to drop it.',
  'mappings.bad.nothing': 'Give it a text or a colour.',
  'mappings.bad.long': 'Use at most {n} characters.',
  'mappings.bad.texts': 'Only the labels of a table have texts. This row takes nothing here.',
  'mappings.keepsWhen': 'Until then it takes {when}.',
  'mappings.keepsText': 'Until then it shows {text}.',
  'mappings.newer': 'A newer version set this mapping. It stays as it is.',
  'mappings.taken': 'Row {n} already takes this.',
  'mappings.healthy': 'Thresholds call {value} {state}. This row shows it as healthy.',
  'mappings.mean':
    'The panel shows the mean. A value between {a} and {b} is in no row and shows as a number.',
  'mappings.gap': 'Nothing takes values between {a} and {b}.',
  'mappings.gapAt': 'Nothing takes {a}.',
  'mappings.line': 'Colours don’t show on a time chart.',
  'mappings.gauge': 'A gauge shows states only, so the other colours are off.',
  'mappings.bullet': 'A bullet shows states only, so the other colours are off.',
  'mappings.table':
    'Numbers and ranges are for the columns of numbers; texts and patterns are for the labels. For the numbers of a label, such as 200, use Values… in that column’s menu.',
  'mappings.follows':
    'The mappings set for all or by another override apply here. The first one you add replaces them all.',
  'mappings.noneHere': 'None here',
  'mappings.none': 'None here: the values show as they are.',
  'mappings.reads': '{typed} is {shown}',
  'mappings.reads.text': 'The text {text}',
  'mappings.reads.empty': 'An empty cell',
  'mappings.reads.pattern': 'Whole texts that fit',
  // What was there before, where the text of a value mapping says it (T28-005).
  'stat.was': 'was {value} {offset} ago',
  // Thresholds of a field's own, and in percent (board spec v44, #422).
  'editor.fields.thresholds': 'Thresholds',
  'thresholds.in': 'Steps in',
  'thresholds.values': 'Values',
  'thresholds.percent': 'Percent',
  'thresholds.of': '0 % is {min}, 100 % is {max}.',
  'thresholds.limits': 'Percent needs Min and Max. Until both are set, nothing is judged.',
  'thresholds.order': 'Min is not below Max, so nothing is judged.',
  'thresholds.limitsHere':
    'The panel’s thresholds are in percent, which needs Min and Max here: nothing is judged.',
  'thresholds.orderHere':
    'The panel’s thresholds are in percent, and Min is not below Max here: nothing is judged.',
  'thresholds.unsayable':
    '{value} has more digits than a percent can say, so the steps stay values.',
  'thresholds.overMax': '{percent} % is {value}, over Max. Use a percent from 0 to 100',
  'thresholds.underMin': '{percent} % is {value}, under Min. Use a percent from 0 to 100',
  'field.board.thresholds.mode.invalid': 'Choose Values or Percent',
  'field.board.thresholds.value.invalid': 'Use a percent from 0 to 100',
  'field.board.fields.mappings.count': 'Set at most 32 value mappings',
  'field.board.fields.mappings.invalid': 'This value mapping is not valid',
  // All as the values a variable lists (board spec v38).
  'variables.empty': '{label} has no values in this time range',
  'variables.wide.short': 'Every value of {label}',
  'variables.wide.panel':
    'All of {label} is over 200 values: this panel takes every value of the label, listed or not.',
  'variables.wide.panelLong':
    'All of {label} is too long a list to send: this panel takes every value of the label, listed or not.',
  'variables.wide.picker':
    'All is over 200 values: panels take every value of the label, listed or not, or say that it is too many.',
  'variables.wide.pickerLong':
    'All is too long a list to send: panels take every value of the label, listed or not, or say that it is too many.',
  // In the picker of a variable whose own query uses such an All.
  'variables.wide.list':
    'All of {label} is too long for the query of this list: it was read for every value of the label.',
  'variables.wide.blocked':
    'All of {label} is too long for the query of this list. Pick some values of {label}.',
  // A query that is over 64 KiB with all listed values in it.
  'panel.listTooLong':
    'With all values of {label} this query is over 64 KiB, the most the server accepts. Pick fewer values of {label}.',
  'varEditor.allMode': 'All means',
  'varEditor.allMode.pattern': 'Any value',
  'varEditor.allMode.listed': 'The values in the list',
  'field.board.variable.allMode.invalid': 'Choose Any value or The values in the list',
  'field.board.variable.allMode.forbidden': 'Needs Include All',
  'field.board.variable.allMode.conflict': 'The values in the list can’t have an All value too',
  'board.save.allModeUnsupported': 'This server does not support All as the values in the list yet',
  'editor.fields.closingMatch.table': 'This override has no columns yet. Close again to drop it.',
} as const;
