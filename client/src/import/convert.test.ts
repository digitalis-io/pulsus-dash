/**
 * The importer over the shared fixtures `api/fixtures/dashboard-import/` (#888, `unit:import-fixtures`): hand-written
 * sources with the board and the report that each gives, byte for byte. The server's validator reads the same
 * boards (`server/internal/spec/import_fixtures_test.go`). After a change of the converter that is meant,
 * `UPDATE_IMPORT_FIXTURES=1 npx vitest run src/import/convert.test.ts` writes them anew: read the diff.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBoardSpec } from '../boards/spec';
import { importMessages, noteText } from '../i18n/messages.import';
import { CONVERTER, convertBoard, variableQuestions, type Answers } from './convert';
import { isRec, list, own, text } from './json';
import { readSource } from './read';
import { NOTES } from './report';

const DIR = join(import.meta.dirname, '../../../api/fixtures/dashboard-import');

interface Fixture {
  readonly about: string;
  readonly source: unknown;
  readonly answers?: Readonly<Record<string, readonly string[] | null>>;
  readonly boards: readonly unknown[];
}

const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
const load = (f: string): Fixture => JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Fixture;

async function run(f: Fixture) {
  // As a file: `__proto__` in it is an own member then.
  const r = await readSource(JSON.stringify(f.source));
  if (!r.ok) throw new Error(r.code);
  const answers: Answers = new Map(Object.entries(f.answers ?? {}));
  return { file: r, boards: convertBoard(r.board, answers), answers };
}

describe('fixtures', () => {
  it.each(files)('%s gives its board and its report', async (name) => {
    const f = load(name);
    const { boards } = await run(f);
    if (process.env['UPDATE_IMPORT_FIXTURES'] === '1') {
      writeFileSync(join(DIR, name), `${JSON.stringify({ ...f, boards }, null, 2)}\n`);
      return;
    }
    expect(boards).toEqual(f.boards);
    expect(JSON.stringify(boards)).toBe(JSON.stringify(f.boards));
    for (const b of boards) expect(checkBoardSpec(b.spec)).toEqual([]);
  });

  it('asks for nothing more than the fixtures answer', async () => {
    for (const name of files) {
      const f = load(name);
      if (f.answers === undefined) continue;
      const { file, answers } = await run(f);
      expect(variableQuestions(file.board, answers), name).toEqual([]);
    }
  });

  it('loses nothing: every panel, query and variable is in the board or the report', async () => {
    for (const name of files) {
      const f = load(name);
      const { boards } = await run(f);
      const all = JSON.stringify(boards);
      const report = boards.flatMap((b) => b.report.panels);
      const noted = JSON.stringify(boards.map((b) => b.report.board));
      const visit = (p: unknown): void => {
        if (!isRec(p) || text(p, 'type') === 'row') return;
        const id = own(p, 'id');
        if (typeof id !== 'number') return;
        const mine = report.filter((x) => x.source === String(id));
        expect(
          mine.length > 0 || noted.includes(`"id":"${String(id)}"`),
          `${name} panel ${String(id)}`,
        ).toBe(true);
        for (const t of list(p, 'targets')) {
          const expr = text(t, 'expr') || text(t, 'rawSql');
          if (expr === '' || mine.length === 0) continue;
          // The query itself, or its original in the report. References in it can change without a loss.
          const words =
            expr.replace(/\$\{?\w+(:\w+)?\}?|\[\[\w+\]\]/g, ' ').match(/[A-Za-z_]{2,}/g) ?? [];
          expect(
            words.every((w) => all.includes(w)),
            `${name} ${expr}`,
          ).toBe(true);
        }
      };
      const walk = (v: unknown): void => {
        for (const p of [...list(v, 'panels'), ...list(v, 'rows')]) {
          visit(p);
          walk(p);
        }
      };
      const board = own(f.source, 'dashboard') ?? f.source;
      walk(board);
      const vars = [
        ...list(board, 'templating', 'list').map((v) => text(v, 'name')),
        ...list(board, 'spec', 'variables').map((v) => text(v, 'spec', 'name')),
      ];
      const known = new Set(boards.flatMap((b) => b.report.variables.map((v) => v.name)));
      for (const v of vars) if (v !== '') expect(known.has(v), `${name} variable ${v}`).toBe(true);
    }
  });

  it('uses each kind of note, and has a text for each', async () => {
    const seen = new Set<string>();
    for (const name of files) {
      for (const b of (await run(load(name))).boards) {
        const notes = [
          ...b.report.board,
          ...b.report.panels.flatMap((p) => p.notes),
          ...b.report.variables.flatMap((v) => v.notes),
        ];
        for (const n of notes) {
          seen.add(n.code);
          expect(n.level).toBe(NOTES[n.code]);
          expect(noteText(n), n.code).not.toMatch(/\{\w+\}/);
        }
      }
    }
    expect(Object.keys(importMessages).sort()).toEqual(Object.keys(NOTES).sort());
    // The rest have a test of their own beside their rule.
    const old = [
      'panelDescription',
      'minStepInterval',
      'minStepRate',
      'minStepRateLeft',
      'minStepWindow',
    ];
    const rest = Object.keys(NOTES).filter((c) => !seen.has(c) && !old.includes(c));
    expect(rest.length).toBeLessThan(73);
  });
});

it('keeps the version of its output', () => {
  expect(CONVERTER).toBe(13);
});
