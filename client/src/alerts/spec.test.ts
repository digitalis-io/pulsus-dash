/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { QueryRef } from '../boards/panelQueries';
import { queryHash } from './links/hash';
import { checkRuleSpec, checkRuleSpecBytes, checkRuleSpecText, parseRuleSpecBytes } from './spec';

/** `wire/fixtures/alert-rule-spec/` (vitest runs in `client/`), shared with the Go validator. */
const FIXTURES = join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-spec');

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

interface Case {
  name: string;
  spec?: unknown;
  raw?: string;
  raw_b64?: string;
  fields: { pointer: string; message_key: string }[];
}

const cases = fixture('invalid.json') as Case[];

function bytesOf(c: Case): Uint8Array {
  if (c.raw_b64 !== undefined) return new Uint8Array(Buffer.from(c.raw_b64, 'base64'));
  if (c.raw !== undefined) return new TextEncoder().encode(c.raw);
  return new TextEncoder().encode(JSON.stringify(c.spec));
}

function wire(fields: readonly { pointer: string; messageKey: string }[]) {
  return fields.map((f) => ({ pointer: f.pointer, message_key: f.messageKey }));
}

describe('unit:rule-spec-links (TS)', () => {
  it('has the cases', () => {
    expect(cases.length).toBeGreaterThan(100);
  });
  for (const c of cases) {
    it(`${c.name}: the same fields as the Go validator`, () => {
      expect(wire(checkRuleSpecBytes(bytesOf(c)))).toEqual(c.fields);
    });
    if (c.spec !== undefined) {
      it(`${c.name}: checkRuleSpec of the value agrees`, () => {
        expect(wire(checkRuleSpec(c.spec))).toEqual(c.fields);
      });
    }
  }
  for (const name of ['valid-standalone.json', 'valid-linked.json']) {
    it(`${name} is valid`, () => {
      const value = fixture(name);
      expect(checkRuleSpec(value)).toEqual([]);
      const r = parseRuleSpecBytes(new TextEncoder().encode(JSON.stringify(value)));
      expect(r.ok).toBe(true);
    });
  }
});

describe('unit:rule-spec-raw (TS)', () => {
  it('valid-int-max reads back exactly 2^53 - 1', () => {
    const c = cases.find((x) => x.name === 'valid-int-max');
    if (c === undefined) throw new Error('valid-int-max missing');
    const r = parseRuleSpecBytes(bytesOf(c));
    if (!r.ok) throw new Error(JSON.stringify(r.fields));
    expect(r.spec.queries[0]?.planStepMs).toBe(9007199254740991);
    expect(r.spec.links?.[0]?.source.boardVersion).toBe(9007199254740991);
  });
  it('a literal lone surrogate in the text is malformed', () => {
    const text = JSON.stringify(fixture('valid-standalone.json')).replace(
      'Checkout 5xx ratio',
      'Checkout \ud800',
    );
    expect(wire(checkRuleSpecText(text))).toEqual([
      { pointer: '', message_key: 'rule.text.malformed' },
    ]);
    expect(wire(checkRuleSpec({ title: '\udc00' }))).toEqual([
      { pointer: '', message_key: 'rule.text.malformed' },
    ]);
  });
});

describe('unit:rule-text-roundtrip (TS)', () => {
  it('escaped and literal texts decode byte-exact, with the shared hash', () => {
    const fx = fixture('valid-text.json') as {
      raw: string;
      refs: QueryRef[];
      expected_utf8_b64: string;
      query_hash: string;
    };
    const r = parseRuleSpecBytes(new TextEncoder().encode(fx.raw));
    if (!r.ok) throw new Error(JSON.stringify(r.fields));
    const want = Array.from(Buffer.from(fx.expected_utf8_b64, 'base64'));
    for (const ref of fx.refs) {
      const q = r.spec.queries.find((x) => x.ref === ref);
      expect(q).toBeDefined();
      expect(Array.from(new TextEncoder().encode(q?.text ?? ''))).toEqual(want);
    }
    expect(queryHash(r.spec.queries, fx.refs)).toBe(fx.query_hash);
  });
});

describe('spec sloBurn (#684 §3.1, ALR-100)', () => {
  const fx = fixture('slo-burn.json') as {
    valid: { name: string; spec: unknown }[];
    invalid: Case[];
  };
  it('has the cases', () => {
    expect(fx.valid.length).toBeGreaterThanOrEqual(3);
    expect(fx.invalid.length).toBeGreaterThanOrEqual(20);
  });
  for (const v of fx.valid) {
    it(`valid ${v.name}`, () => {
      expect(checkRuleSpec(v.spec)).toEqual([]);
      const r = parseRuleSpecBytes(new TextEncoder().encode(JSON.stringify(v.spec)));
      if (!r.ok) throw new Error(JSON.stringify(r.fields));
      expect(r.spec.condition.windows?.length).toBeGreaterThan(0);
      expect(r.spec.condition.objective).toBeDefined();
    });
  }
  for (const c of fx.invalid) {
    it(`${c.name}: the same fields as the Go validator`, () => {
      expect(wire(checkRuleSpecBytes(bytesOf(c)))).toEqual(c.fields);
      expect(wire(checkRuleSpec(c.spec))).toEqual(c.fields);
    });
  }
});
