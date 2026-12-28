/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { panelQueries, type QueryRef } from '../../boards/panelQueries';
import { referencedRefs } from '../../boards/refRuns';
import { closure, jcs, queryHash, type HashQuery } from './hash';

/** `wire/fixtures/alert-links/hash.json`, shared with Go `internal/alertlinks`. */
const FIXTURE = join(process.cwd(), '..', 'wire', 'fixtures', 'alert-links', 'hash.json');

interface HashFixture {
  version: number;
  cases: {
    name: string;
    queries?: HashQuery[];
    panel?: DataPanelSpec;
    refs: QueryRef[];
    canonical: string;
    hash: string;
  }[];
  equal: [string, string][];
  different: [string, string][];
  refs: { expr: string; named: string[] }[];
}

const fx = JSON.parse(readFileSync(FIXTURE, 'utf8')) as HashFixture;

function queriesOf(c: HashFixture['cases'][number]): readonly HashQuery[] {
  if (c.panel !== undefined) {
    return panelQueries(c.panel).map((q) => ({ ref: q.ref, lang: q.lang, text: q.text }));
  }
  return c.queries ?? [];
}

describe('unit:rule-query-hash (TS)', () => {
  it('is version 1 with cases', () => {
    expect(fx.version).toBe(1);
    expect(fx.cases.length).toBeGreaterThan(0);
  });
  const hashes = new Map<string, string>();
  for (const c of fx.cases) {
    it(`${c.name}: canonical and hash`, () => {
      const qs = queriesOf(c);
      expect(jcs(closure(qs, c.refs))).toBe(c.canonical);
      const h = queryHash(qs, c.refs);
      expect(h).toBe(c.hash);
      hashes.set(c.name, h);
    });
  }
  it('equal and different pairs', () => {
    for (const [a, b] of fx.equal) {
      expect(hashes.get(a)).toBeDefined();
      expect(hashes.get(a)).toBe(hashes.get(b));
    }
    for (const [a, b] of fx.different) {
      expect(hashes.get(a)).toBeDefined();
      expect(hashes.get(a)).not.toBe(hashes.get(b));
    }
  });
  it('the refs an expression names', () => {
    for (const r of fx.refs) expect(referencedRefs(r.expr)).toEqual(r.named);
  });
  it('a missing ref throws', () => {
    expect(() => queryHash([{ ref: 'C', lang: 'expression', text: 'A / B' }], ['C'])).toThrow();
  });
});
