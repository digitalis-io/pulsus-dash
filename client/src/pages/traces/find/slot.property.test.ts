/**
 * `prop:traces-box` (SRF-084, T09-025 item 6): a change of one condition in the box changes that condition alone, whichever way
 * one gets there: the text before and after it stays, and so do its step and how it is compared.
 */
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../../test/random';
import { firstQuery, pick, typedQuery } from '../../../test/traceqlTexts';
import { apply } from '../../../traces/query/edit';
import { takes } from '../../../traces/query/field';
import { readQuery } from '../../../traces/query/read';
import type { Value } from '../../../traces/query/value';
import { asked, cleaned, through } from './asks';
import { chosen, held, placed, slotOf, ticked, type Make, type Slot } from './slot';

const VALUES: readonly Value[] = [
  { type: 'string', value: 'new a' },
  { type: 'string', value: 'new b' },
  { type: 'int', value: '77' },
  { type: 'keyword', value: 'client' },
  { type: 'keyword', value: 'ok' },
];

describe('prop:traces-box', () => {
  it('changes one condition and leaves the rest as it stands', () => {
    const r = mulberry32(7);
    let done = 0;
    let gone = 0;
    for (let n = 0; n < 6000; n++) {
      const before = asked(r() < 0.5 ? firstQuery(r) : typedQuery(r));
      const q = readQuery(before);
      if (q.kind !== 'query') continue;
      const step = Math.floor(r() * q.steps.length);
      const item = Math.floor(r() * (q.steps[step]?.items.length ?? 0));
      const own = q.steps[step]?.items[item];
      if (own?.kind !== 'condition' || own.variable || own.condition.kind === 'first') continue;
      const { field } = own.condition;
      const fits = VALUES.filter((v) => takes(field, v));
      if (fits.length === 0) continue;
      let text = before;
      let slot: Slot = slotOf({ step, item }, step);
      const press = (make: Make): void => {
        const put = placed(slot, field, readQuery(text), make);
        if (put === null) return;
        const to = through(text, [put.edit]);
        if ('refused' in to) return;
        text = cleaned(to.text);
        ({ slot } = put);
      };
      const last = pick(r, fits);
      for (let k = Math.floor(r() * 5); k > 0; k--) {
        const { now, op } = held(slot, field, readQuery(text));
        press(
          pick<Make>(r, [
            // What is ticked now goes, one after the other.
            ticked(
              field,
              (now?.kind === 'is' ? now.values.find((v) => v !== null) : undefined) ??
                pick(r, fits),
              false,
            ),
            ticked(field, pick(r, fits), false),
            chosen(field, 'is'),
            ...('key' in field ? [chosen(field, 'has'), chosen(field, 'hasNot')] : []),
          ]),
        );
        const then = held(slot, field, readQuery(text));
        if (!then.isGone) continue;
        gone++;
        // Out, it is compared as it was: “is not” doesn't become “is”.
        expect(then.op, before).toBe(op);
      }
      // In the end one value alone, however it went.
      press(() => ({ kind: 'is', field, not: false, values: [last] }));
      const want = apply(q, {
        do: 'replace',
        at: { step, item },
        condition: { kind: 'is', field, not: false, values: [last] },
      });
      expect(text, before).toBe(want);
      expect(
        text.startsWith(before.slice(0, own.from)) && text.endsWith(before.slice(own.to)),
      ).toBe(true);
      done++;
    }
    expect(done).toBeGreaterThan(1500);
    expect(gone).toBeGreaterThan(300);
  });
});
