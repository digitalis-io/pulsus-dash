/** `unit:prom-generic`: the reader and its edits know no label by name but those of the language (T09-021). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const FILES = [
  'args',
  'arrange',
  'read',
  'edit',
  'functions',
  'facts',
  'group',
  'labels',
  'metric',
  'rewrite',
  'sense',
  'steps',
  'values',
  'work',
].map((f) => `src/editor/lang/promql/${f}.ts`);
/** Labels that many sources have. None may be favoured. */
const COMMON =
  'job instance cluster namespace pod container service service_name app application host hostname node region zone env ' +
  'environment team version status status_code code method path route handler endpoint device interface mode cpu state ' +
  'reason type component image severity tenant deployment uid workload image_id';

describe('unit:prom-generic', () => {
  it.each(FILES)('%s', (file) => {
    const source = readFileSync(file, 'utf8')
      .replace(/\/\*[^]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const strings = [...source.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)].map(
      (m) => m[1] ?? m[2] ?? m[3] ?? '',
    );
    for (const label of COMMON.split(' ')) {
      expect(strings).not.toContain(label);
      expect(strings.filter((s) => new RegExp(`\\b${label}(?:=|!)`).test(s))).toEqual([]);
    }
  });
});
