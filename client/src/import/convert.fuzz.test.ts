/** Files that nobody meant (#888 M1; T18-013, T28-009): whatever is changed in a source, a valid board comes out. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { checkBoardSpec } from '../boards/spec';
import { randomInts } from '../test/randomInts';
import { convertBoard, variableQuestions } from './convert';
import { readSource } from './read';
import { MAX_REPORT_BYTES } from './report';

const DIR = join(import.meta.dirname, '../../../api/fixtures/dashboard-import');

const rnd = randomInts(888);

const ODD: readonly unknown[] = [
  null,
  true,
  0,
  -1,
  1e308,
  5e-324,
  '',
  '$',
  '${',
  '$__all',
  '\u0000',
  '\ud800',
  '/(/',
  '((((',
  '"',
  '`',
  '{{',
  '}}',
  '🙂'.repeat(300),
  [],
  {},
  [[]],
  ['$__all'],
  { value: {} },
  '__proto__',
  'constructor',
  'now-1y/y',
  'x'.repeat(20_000),
  'sum by (',
  '{a="',
  '[[a]]',
  '$a:$b',
  -0,
  1e21,
  'row',
  'graph',
  'singlestat',
  'table',
  'logs',
  'text',
  'heatmap',
  'state-timeline',
  'percentage',
  'joinByField',
  'custom',
  'query',
  'interval',
];

/** One random change somewhere in `v`, in place: a value, a missing member, a copy of another part. */
function mutate(v: unknown, parts: unknown[]): void {
  let at = v;
  for (let depth = 0; depth < 14; depth++) {
    if (typeof at !== 'object' || at === null) return;
    const holder = at as Record<string, unknown>;
    const keys = Object.keys(holder);
    const k = keys[rnd(Math.max(keys.length, 1))];
    if (k === undefined) return;
    const child = holder[k];
    if (typeof child === 'object' && child !== null && rnd(6) !== 0) {
      at = child;
      continue;
    }
    const kind = rnd(4);
    if (kind === 0) Reflect.deleteProperty(holder, k);
    else if (kind === 1 && parts.length > 0) holder[k] = structuredClone(parts[rnd(parts.length)]);
    else if (kind === 2 && typeof child === 'string') {
      const cut = rnd(child.length + 1);
      holder[k] = child.slice(0, cut) + String(ODD[rnd(20)]) + child.slice(cut + rnd(3));
    } else holder[k] = structuredClone(ODD[rnd(ODD.length)]);
    return;
  }
}

function partsOf(v: unknown, out: unknown[]): unknown[] {
  if (typeof v !== 'object' || v === null || out.length > 400) return out;
  out.push(v);
  for (const x of Object.values(v)) partsOf(x, out);
  return out;
}

it('random files never throw', { timeout: 120_000 }, async () => {
  const sources = readdirSync(DIR).map(
    (f) => (JSON.parse(readFileSync(join(DIR, f), 'utf8')) as { source: unknown }).source,
  );
  const parts = sources.map((s) => partsOf(s, []));
  let read = 0;
  const seen = new Set<string>();
  for (let n = 0; n < 5000; n++) {
    const i = n % sources.length;
    const source = structuredClone(sources[i]);
    for (let k = rnd(8); k >= 0; k--) mutate(source, parts[i] ?? []);
    const text = JSON.stringify(source);
    seen.add(text);
    const r = await readSource(text);
    if (!r.ok) continue;
    read += 1;
    const answers = new Map<string, readonly string[] | null>();
    for (let round = 0; round < 40; round++) {
      const questions = variableQuestions(r.board, answers);
      if (questions.length === 0) break;
      for (const q of questions)
        answers.set(q.name, [null, [], ['a'], ['a.b', '$c', '1']][rnd(4)] ?? null);
    }
    expect(variableQuestions(r.board, answers)).toEqual([]);
    const boards = convertBoard(r.board, answers);
    const panels = r.board.groups.reduce((s, g) => s + g.panels.length, 0);
    const context = (): string => `mutation ${String(n)}: ${text.slice(0, 3000)}`;
    expect(boards.length, context()).toBeGreaterThan(0);
    let reported = 0;
    for (const b of boards) {
      const errors = checkBoardSpec(b.spec);
      if (errors.length > 0) throw new Error(`${JSON.stringify(errors.slice(0, 3))} ${context()}`);
      reported += b.report.panels.length;
      const ids = new Set(
        [...b.spec.panels, ...b.spec.sections.flatMap((s) => s.panels)].map((p) => p.id),
      );
      // Every panel is somewhere on the board.
      for (const p of b.report.panels) {
        if (p.target.length === 0 || !p.target.every((t) => ids.has(t)))
          throw new Error(`panel ${p.source} ${context()}`);
      }
      expect(JSON.stringify(b.report).length).toBeLessThan(2 * MAX_REPORT_BYTES);
    }
    expect(reported, context()).toBe(panels);
  }
  expect(read).toBeGreaterThan(4000);
  expect(seen.size).toBeGreaterThan(4500);
  expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
});
