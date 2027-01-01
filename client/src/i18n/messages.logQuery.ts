/** The words for the parts of a log query and for what the search box understood, a catalogue of its own (`tq`). */
import { fill } from './t';

export const logQueryMessages = {
  // Parts of a query.
  is: '{field} is {values}',
  isNot: '{field} is not {values}',
  matches: '{field} matches {values}',
  matchesNot: '{field} doesn’t match {values}',
  has: 'has {field}',
  hasNot: 'has no {field}',
  above: '{field} above {values}',
  atLeast: '{field} at least {values}',
  below: '{field} below {values}',
  atMost: '{field} at most {values}',
  inNet: '{field} is an address in {values}',
  notInNet: '{field} is no address in {values}',
  contains: 'contains {values}',
  containsNot: 'doesn’t contain {values}',
  lineMatches: 'matches {values}',
  lineMatchesNot: 'doesn’t match {values}',
  lineInNet: 'has an address in {values}',
  lineNotInNet: 'has no address in {values}',
  readAs: 'read as {parser}',
  readBy: 'fields by {parser}',
  either: 'several conditions, joined by “or”',
  hand: 'written by hand',
  metric: 'a query that counts, written by hand',
  or: '{a} or {b}',
  and: 'and',
  anyCase: '{words}, in any case',
  more: '{n} more',
  quoted: '“{text}”',
  empty: 'empty',

  // Queries that count.
  unreadCounted: 'Lines that can’t be read are counted too.',
  unreadOut: 'Lines that can’t be read are left out.',
  numberOut: 'Lines without a number in {field} are left out.',
  unreadRefused: 'If a single line can’t be read, the source refuses this count.',
  noByHand: 'This would change what is written by hand. Change it in the text.',
  noSeveral:
    'The query takes lines from several places, so it isn’t clear which is meant. Change it in the text.',
  noCount: 'Choose first what to count.',
  noGroup:
    'With the fields of the lines, almost every line would be a curve of its own. Group by a label first.',
  noOwnNumber: 'A sum can’t be grouped by the number that it adds up.',
  noTop: 'Write a whole number from 1 to 1,000.',

  // What the search box says.
  unknown: 'There is no field {field}.',
  unknownNear: 'There is no field {field}. Did you mean {near}?',
  unknownInSample: 'No field {field} was found in the lines looked at. Did you mean {near}?',
  valueMissing: 'Which {field}? Write a value after the colon.',
  fieldsMissing: 'The fields aren’t known yet, so {field} can’t be looked up.',
  textAddress: '“{text}” is searched for as text: it is an address or a path.',
  textNear: '“{text}” is searched for as text: there is no field {field}. Did you mean {near}?',
  textNearInSample:
    '“{text}” is searched for as text: no field {field} was found in the lines looked at. Did you mean {near}?',
  textQuery: 'This is searched for word by word. A query begins with a label, such as {selector}.',
  conflict: '“{text}” isn’t used: with the rest of the box no line could pass.',
  notRange: '“{text}” isn’t used. Write {instead}: lines without {field} have neither.',
  textNoField: '“{text}” is searched for as text: there is no field {field}.',
  textNoNumber: '“{text}” is searched for as text: {field} can’t be compared with that.',
} as const;

export type LogQueryMessageId = keyof typeof logQueryMessages;

export const tq = (
  id: LogQueryMessageId,
  values?: Readonly<Record<string, string | number>>,
): string => fill(logQueryMessages[id], values);
