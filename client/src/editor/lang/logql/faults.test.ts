import { describe, expect, it } from 'vitest';
import raw from '../../../../../wire/fixtures/logql/patterns.json?raw';
import { anyText } from '../../../test/logqlTexts';
import { mulberry32 } from '../../../test/random';
import { faultOf } from './faults';

const { patterns, addresses } = JSON.parse(raw) as Record<
  'patterns' | 'addresses',
  { p: string; fault?: string }[]
>;

// unit:line-faults (T09-016, T09-029): what is called wrong is what the source refuses; `TestLineFaults` has the same cases.
describe('unit:line-faults', () => {
  it.each(patterns.filter((c) => c.p !== ''))('pattern $p: $fault', ({ p, fault }) => {
    expect(faultOf('pattern', p)).toBe(fault ?? null);
    // Large and small letters alike: the same.
    expect(faultOf('pattern', `(?i)${p}`)).toBe(fault ?? null);
  });

  it.each(addresses)('address $p: $fault', ({ p, fault }) => {
    expect(faultOf('address', p)).toBe(fault ?? null);
  });

  it('a text has no faults but to be empty, and no pattern makes it throw', () => {
    expect([faultOf('text', '('), faultOf('text', '')]).toEqual([null, 'empty']);
    // Once the lines are written anew the source takes it.
    expect([faultOf('pattern', 'a{b}'), faultOf('pattern', 'a{b}', true)]).toEqual(['brace', null]);
    const r = mulberry32(31);
    for (let n = 0; n < 5000; n++) {
      const text = anyText(r);
      // An empty class is one here, and an open one to the source.
      if (text === '' || /\[\^?\]/.test(text)) continue;
      let isGood = true;
      try {
        new RegExp(text, 's');
      } catch {
        isGood = false;
      }
      const fault = faultOf('pattern', text);
      // What this language takes too is only refused for what the source has not.
      if (isGood && fault !== null) expect(['brace', 'around', 'back', 'many']).toContain(fault);
      faultOf('address', text);
    }
  });
});
