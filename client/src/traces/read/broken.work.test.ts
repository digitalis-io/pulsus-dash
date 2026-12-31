/** `unit:trace-read`: what goes wrong while a trace is worked out is said, and isn't taken for a reader that can't start. */
import { expect, it, vi } from 'vitest';
import typical from '../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import { chunksOf, reading } from '../../test/traceKit';

vi.mock('./findings', () => ({
  findingsOf: () => {
    throw new RangeError('too many arguments');
  },
}));

it('a fault of the work is an error of its own, once', () => {
  const { said, take } = reading();
  for (const bytes of chunksOf(typical)) take({ t: 'chunk', bytes });
  take({ t: 'done' });
  expect(said.map((m) => m.t)).toEqual(['trace', 'error']);
  expect(said.at(-1)).toMatchObject({ why: 'work', message: 'RangeError: too many arguments' });
});
