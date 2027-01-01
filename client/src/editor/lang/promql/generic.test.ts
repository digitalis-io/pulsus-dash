/** `unit:prom-generic`: the reader, its edits and the page know no label by name but those of the language (T09-021). */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { setOf } from '../../../api/stub/promSets';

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
/** The page, its lists and their client; the stub's made-up data is the only place with labels. */
const PAGE = [
  'src/explore/lists',
  'src/explore/prom',
  'src/pages/explore/prom',
  'src/pages/explore/browse',
]
  .flatMap((d) => readdirSync(d).map((f) => `${d}/${f}`))
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .concat('src/api/promBrowse.ts', 'src/api/http/promBrowse.ts', 'src/api/stub/promBrowse.ts');
/** Labels that many sources have. None may be favoured. */
const COMMON =
  'job instance cluster namespace pod container service service_name app application host hostname node region zone env ' +
  'environment team version status status_code code method path route handler endpoint device interface mode cpu state ' +
  'reason type component image severity tenant deployment uid workload image_id';

/** Of the code itself on the page: a role, a property, a parameter of the address, a method. */
const WORDS = ['status', 'type', 'tenant', 'press'];
const OWN = [setOf('demo'), setOf('sandbox')].flatMap((s) => Object.keys(s.values));

describe('unit:prom-generic', () => {
  it.each([...FILES, ...PAGE])('%s', (file) => {
    const source = readFileSync(file, 'utf8')
      .replace(/\/\*[^]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      // Names of styles, of modules and of parts of a type are none of a label.
      .replace(/\b(?:styles|browse|dataset)\['[^']*'\]|from '[^']*'|\bExtract<[^>]*>/g, '');
    const strings = [...source.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g)].map(
      (m) => m[1] ?? m[2] ?? m[3] ?? '',
    );
    for (const label of [...COMMON.split(' '), ...OWN]) {
      if (!PAGE.includes(file) || !WORDS.includes(label)) expect(strings).not.toContain(label);
      expect(strings.filter((s) => new RegExp(`\\b${label}(?:=|!)`).test(s))).toEqual([]);
    }
  });
});
