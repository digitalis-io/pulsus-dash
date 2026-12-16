// unit:log-templates (T26-043; #377 §5.1): the TS half of `templateOf` and `fragmentOf` over the
// shared fixture `wire/fixtures/json/log-templates.json` (the Go half is `templates_test.go`), the
// caps of the Go `TestTemplateCaps`, `cutBytes` at a code point, and the mean time per line.
import { describe, expect, it } from 'vitest';
import fixtureRaw from '../../../wire/fixtures/json/log-templates.json?raw';
import { cutBytes, fragmentOf, templateOf } from './templates';

interface Case {
  readonly name: string;
  readonly line?: string;
  readonly line_repeat?: { readonly text: string; readonly count: number };
  readonly template: string;
  readonly fragment: string | null;
}
interface Fixture {
  readonly cases: readonly Case[];
  readonly fragments: readonly { readonly template: string; readonly fragment: string | null }[];
}

const fixture = JSON.parse(fixtureRaw) as Fixture;
const utf8 = (s: string): number => new TextEncoder().encode(s).length;

describe('unit:log-templates', () => {
  it('fixture: templateOf and fragmentOf of every case', () => {
    expect(fixture.cases).toHaveLength(21);
    for (const c of fixture.cases) {
      const line =
        c.line ??
        (c.line_repeat === undefined ? '' : c.line_repeat.text.repeat(c.line_repeat.count));
      expect(templateOf(line), c.name).toBe(c.template);
      expect(fragmentOf(c.template), c.name).toBe(c.fragment);
    }
    for (const f of fixture.fragments) expect(fragmentOf(f.template), f.template).toBe(f.fragment);
  });

  it('caps: 64 tokens; the 512-byte cut inside a code point keeps 511 bytes', () => {
    expect(templateOf('é1 '.repeat(500))).toBe(Array.from({ length: 64 }, () => '<_>').join(' '));
    const tok = `x${'é'.repeat(9)}`;
    const got = templateOf(`${tok} `.repeat(200));
    expect(got).toBe(`${`${tok} `.repeat(25)}x${'é'.repeat(5)}`);
    expect(utf8(got)).toBe(511);
  });

  it('cutBytes: at a code point; a lone surrogate counts 3 bytes', () => {
    expect(cutBytes(`${'é'.repeat(511)}\uD800`, 1024)).toBe('é'.repeat(511));
    expect(cutBytes('aé', 2)).toBe('a');
    expect(cutBytes('a😀b', 4)).toBe('a');
    expect(cutBytes('a😀b', 5)).toBe('a😀');
    expect(cutBytes('abc', 3)).toBe('abc');
  });

  it('speed: mean µs per 200-byte line (reported)', () => {
    const lines = Array.from(
      { length: 100_000 },
      (_, i) =>
        `ts=2026-11-29T12:00:${String(i % 60).padStart(2, '0')}Z level=info msg="request handled" ` +
        `path=/api/v1/users/${String(i)} status=200 took=${String(i % 97)}ms user=alice ` +
        `region=eu-west trace=${String(i * 7919)} pod=checkout-7f9c`.padEnd(91, 'x'),
    );
    let sink = 0;
    const t0 = performance.now();
    for (const l of lines) sink += templateOf(l).length;
    const us = ((performance.now() - t0) * 1000) / lines.length;
    console.info(`unit:log-templates templateOf: ${us.toFixed(2)} µs per line`);
    expect(sink).toBeGreaterThan(0);
    expect(templateOf(lines[1] ?? '')).toContain('path=<_> status=<_>');
  });
});
