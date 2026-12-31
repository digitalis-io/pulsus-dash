import { describe, expect, it } from 'vitest';
import { decimal, durationNs, durationText, literalOf, valueOf, type ValueType } from './value';

// unit:traceql-chips (T09-024): values keep their type.
describe('unit:traceql-chips: values', () => {
  it.each([
    ['1e+21', '1000000000000000000000'],
    ['1.50', '1.5'],
    ['.5', '0.5'],
    ['5.', '5'],
    ['-0.0', '0'],
    ['1.25e-7', '0.000000125'],
    ['12.5E1', '125'],
    ['0012', '12'],
    ['+3', '3'],
    ['NaN', null],
    ['+Inf', null],
    ['', null],
    ['.', null],
    ['1e9999', null],
  ])('%s is %s in plain digits', (text, plain) => {
    expect(decimal(text)).toBe(plain);
  });

  it.each([
    ['604ms', 604_000_000n, '604ms'],
    ['2.84s', 2_840_000_000n, '2.84s'],
    ['1m1.5s', 61_500_000_000n, '61.5s'],
    ['1h30m', 5_400_000_000_000n, '90m'],
    ['1h0m0s', 3_600_000_000_000n, '1h'],
    ['1.5µs', 1_500n, '1.5us'],
    ['1000us', 1_000_000n, '1ms'],
    ['.5ms', 500_000n, '500us'],
    ['0s', 0n, '0s'],
    ['2562047h47m16.854775807s', 2n ** 63n - 1n, '9223372036.854775807s'],
  ])('%s is %s ns, written %s', (text, ns, written) => {
    expect(durationNs(text)).toBe(ns);
    expect(durationText(ns)).toBe(written);
    expect(durationNs(written)).toBe(ns);
  });

  it.each(['', '5', 'ms', '1.5ns', '-1s', '1d', '1s ', '3000000h'])('%j is no duration', (text) => {
    expect(durationNs(text)).toBeNull();
  });

  it('a duration of the page is whole ns, none below 0', () => {
    expect(durationText(604_000_000)).toBe('604ms');
    expect([durationText(-1), durationText(1.5), durationText(2 ** 60)]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it.each<[ValueType, string, string | null]>([
    ['string', '1', '"1"'],
    ['string', 'say "hi"\\\n$x', '"say \\"hi\\"\\\\\\n\\x24x"'],
    ['string', '\ud800', null],
    ['int', '1', '1'],
    ['int', '007', '7'],
    ['int', '9223372036854775807', '9223372036854775807'],
    ['int', '9223372036854775808', null],
    ['int', '-9223372036854775808', '-9223372036854775808'],
    ['int', '1.0', null],
    ['float', '1', '1.0'],
    ['float', '1e-3', '0.001'],
    ['float', 'NaN', null],
    ['bool', 'true', 'true'],
    ['bool', 'True', null],
    ['duration', '1m0s', '1m'],
    ['keyword', 'error', 'error'],
    ['keyword', 'errors', null],
  ])('%s %j is written %s', (type, value, literal) => {
    expect(literalOf({ type, value })).toBe(literal);
  });

  it('a value that was typed is of the type of its attribute, or none', () => {
    expect(valueOf('int', '500')).toEqual({ type: 'int', value: '500' });
    expect(valueOf('int', 'many')).toBeNull();
    expect(valueOf('duration', '1500ms')).toEqual({ type: 'duration', value: '1.5s' });
    expect(literalOf(null)).toBe('nil');
  });
});
