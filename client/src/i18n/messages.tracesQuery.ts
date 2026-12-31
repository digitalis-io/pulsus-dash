/** The words for the conditions of a trace query, a catalogue of its own (`tc`). */
import { fill } from './t';

export const tracesQueryMessages = {
  // What every step has.
  'field.name': 'name',
  'field.kind': 'kind',
  'field.status': 'status',
  'field.statusMessage': 'message',
  'field.duration': 'duration',
  'field.trace:duration': 'duration of the whole request',
  'field.trace:id': 'id of the request',
  'field.span:id': 'id of the step',
  'field.span:parentID': 'id of the step before',
  'field.rootName': 'name of the first step',

  // An attribute whose name could mean another one, too.
  'in.resource': '{field} (resource)',
  'in.span': '{field} (step)',
  'in.event': '{field} (event)',
  'in.scope': '{field} (instrumentation)',
  'in.any': '{field} (step or resource)',

  // Conditions.
  is: '{field} is {values}',
  isNot: '{field} is not {values}',
  has: 'has {field}',
  hasNot: 'has no {field}',
  contains: '{field} contains “{text}”',
  containsNot: '{field} doesn’t contain “{text}”',
  matches: '{field} matches {text}',
  matchesNot: '{field} doesn’t match {text}',
  above: '{field} over {value}',
  atLeast: '{field} at least {value}',
  below: '{field} under {value}',
  atMost: '{field} at most {value}',
  aboveBelow: '{field} over {min} and under {max}',
  aboveAtMost: '{field} over {min}, up to {max}',
  atLeastBelow: '{field} from {min} to under {max}',
  atLeastAtMost: '{field} from {min} to {max}',
  first: 'first step of a request',
  failed: 'failed',
  notFailed: 'didn’t fail',
  hand: 'Written by hand',
  or: '{a} or {b}',
  more: '{n} more',
  quoted: '“{text}”',
  empty: 'empty',
  none: 'nothing',

  // What “only” does with its value.
  'only.here': 'Adds it to the conditions',
  'only.instead':
    'Takes the place of “first step of a request”; durations are of the whole request',
  'only.beside': 'Asks it of another step of the same request',

  // Why a control is off.
  'why.by-hand': 'Written by hand, so change it in the text',
  'why.two-steps': 'Can’t be counted over two steps',
  'why.variable': 'A variable stands here, so change it in the text',
  'why.value': 'It can’t have this value',
  'why.nothing-there': 'There is nothing to change here',
} as const;

export type TracesQueryMessageId = keyof typeof tracesQueryMessages;

export const tc = (
  id: TracesQueryMessageId,
  values?: Readonly<Record<string, string | number>>,
): string => fill(tracesQueryMessages[id], values);
