// unit:saved-name (SRF-083)
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../test/random';
import { logName } from './name';
import { promName } from './promName';
import { traceName } from './traceName';
import { newUid } from './uid';

const length = (s: string) => Array.from(s).length;

describe('the name that is offered (unit:saved-name)', () => {
  it('of PromQL: the title of a panel', () => {
    for (const [texts, want] of [
      [['up'], 'up'],
      [['sum by (route) (rate(a_total[5m]))'], 'a_total by route'],
      [['rate(a_total[5m]) / rate(b_total[5m])'], 'a_total / b_total'],
      [['up', 'sum by (job) (b_total)', 'up'], 'up, b_total by job'],
      [['', 'up', ' '], 'up'],
    ] as const)
      expect(promName(texts)).toBe(want);
  });

  it('of PromQL without a metric: how the text begins', () => {
    expect(promName(['{job="a",\n\t env="b"}'])).toBe('{job="a", env="b"}');
    expect(promName(['sum(' + 'x'.repeat(9)])).not.toBe('');
  });

  it('of LogQL: how the text begins, on one line', () => {
    expect(logName('{app="api"}')).toBe('{app="api"}');
    expect(logName('  {app="api"}\r\n  |= `a\u0085b`\u0000 ')).toBe('{app="api"} |= `a b`');
    expect(logName('x'.repeat(80))).toBe('x'.repeat(80));
    expect(logName('x'.repeat(81))).toBe('x'.repeat(79) + '…');
    expect(logName('🙂'.repeat(81))).toBe('🙂'.repeat(79) + '…');
    expect(logName('x'.repeat(78) + ' yy')).toBe('x'.repeat(78) + '…');
  });

  it('of TraceQL: its conditions in words, else how the text begins', () => {
    for (const [text, want] of [
      ['{ nestedSetParent < 0 }', 'first step of a request'],
      [
        '{ nestedSetParent < 0 && resource.service.name = "cart" && status = error }',
        'service.name is cart, failed',
      ],
      // In words it would be one step that has both.
      ['{ name = "a" } && { duration > 1s }', '{ name = "a" } && { duration > 1s }'],
      ['{ name = "a" || kind = server }', '{ name = "a" || kind = server }'],
      ['{ name = "a" } | rate()', '{ name = "a" } | rate()'],
      ['{ }', '{ }'],
      ['{\n name = ', '{ name ='],
      ['', 'TraceQL'],
    ] as const)
      expect(traceName(text), text).toBe(want);
    expect(length(traceName(`{ name = "${'x'.repeat(200)}" }`))).toBe(80);
  });

  it('is always one that can be saved', () => {
    const rnd = mulberry32(83);
    const some = (of: readonly string[]) => of[Math.floor(rnd() * of.length)] ?? '';
    const parts = [
      ...[
        'a_total',
        '{',
        '}',
        '"',
        '`',
        '\\',
        ' ',
        '\n',
        '\u0000',
        '\u0085',
        '\u007f',
        '🙂',
        ' by ',
      ],
      ...['sum by (job) (', ')', '{job="a"}', '{"b\u0001\n c"}', 'x'.repeat(90), 'y_total + ', '#'],
    ];
    const text = () => Array.from({ length: Math.floor(rnd() * 8) }, () => some(parts)).join('');
    for (let i = 0; i < 1_000; i++) {
      const texts = Array.from({ length: Math.floor(rnd() * 7) }, text);
      for (const name of [promName(texts), logName(texts[0] ?? ''), traceName(texts[0] ?? '')]) {
        const said = JSON.stringify([texts, name]);
        expect(name.trim(), said).toBe(name);
        expect(length(name), said).toBeGreaterThan(0);
        expect(length(name), said).toBeLessThanOrEqual(200);
        expect(/\p{Cc}/u.test(name), said).toBe(false);
      }
      expect(length(logName(texts[0] ?? ''))).toBeLessThanOrEqual(80);
    }
  });
});

it('a new uid is one the server takes, and never the same', () => {
  const all = Array.from({ length: 200 }, newUid);
  for (const uid of all) expect(uid).toMatch(/^[a-z0-9-]{1,40}$/);
  expect(new Set(all).size).toBe(200);
});
