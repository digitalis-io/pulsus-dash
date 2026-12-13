/// <reference types="node" />
/**
 * unit:rule-yaml-canonical (#672 §5): the TS half of the canonical YAML; the Go half
 * (`server/internal/alerting/ruleyaml`) reads the same cases.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ruleYamlDocument } from './ruleYaml';

interface Case {
  readonly name: string;
  readonly uid: string;
  readonly folder: string;
  readonly spec: unknown;
  readonly yaml: string;
}

const CASES = JSON.parse(
  readFileSync(
    join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-yaml', 'cases.json'),
    'utf8',
  ),
) as readonly Case[];

describe('ruleYaml (#672, T11 §4.9)', () => {
  it('ruleYaml matches the shared fixture', () => {
    expect(CASES.map((c) => c.name)).toEqual([
      'standalone',
      'linked',
      'escapes',
      'numbers',
      'emptyList',
    ]);
    for (const c of CASES) {
      expect(ruleYamlDocument(c.uid, c.folder, c.spec), c.name).toBe(c.yaml);
    }
  });

  it('ruleYaml sorts keys', () => {
    const spec = { title: 't', labels: { b: '2', a: '1', '10': 'ten' } };
    const lines = ruleYamlDocument('x', 'root', spec).split('\n');
    const at = (s: string): number => lines.indexOf(s);
    expect(at('    "10": "ten"')).toBeGreaterThan(at('  labels:'));
    expect(at('    "10": "ten"')).toBeLessThan(at('    a: "1"'));
    expect(at('    a: "1"')).toBeLessThan(at('    b: "2"'));
    expect(at('  labels:')).toBeLessThan(at('  title: "t"'));
  });

  it('refuses a null', () => {
    expect(() => ruleYamlDocument('x', 'root', { title: null })).toThrow();
  });
});
