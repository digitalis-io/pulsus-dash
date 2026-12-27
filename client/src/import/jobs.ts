/**
 * From a file to the boards that a run imports (#888): what the command line runs in Node, and the screen in a
 * worker (`importer.worker.ts`).
 */
import type { BoardSpec } from '../api/types';
import { convertBoard, variableQuestions, type Answers } from './convert';
import type { ReadResult } from './read';
import type { ImportReport } from './report';
import type { VariableQuestion } from './variables';

export type SourceFile = Extract<ReadResult, { ok: true }>;
export type TimeRange = { readonly from: string; readonly to: string };

/** One board to import, converted. */
export interface Job {
  readonly key: string;
  readonly hash: string;
  /** The file's name. */
  readonly name: string;
  readonly folder: readonly string[];
  readonly spec: BoardSpec;
  readonly report: ImportReport;
}

/** The boards of a file; a second and later part has a key of its own. */
export function jobsOf(file: SourceFile, name: string, answers: Answers): Job[] {
  return convertBoard(file.board, answers).map((b, i) => ({
    key: i === 0 ? file.key : `${file.key}#${String(i + 1)}`,
    hash: file.hash,
    name: Array.from(name).slice(0, 200).join(''),
    folder: file.folder,
    spec: b.spec,
    report: b.report,
  }));
}

/** The board's own time, as the converted board has it: its variables are asked for over it. */
export function timeOf(file: SourceFile): TimeRange {
  return jobsOf(file, '', new Map())[0]?.spec.time ?? { from: 'now-1h', to: 'now' };
}

export type Ask = (q: VariableQuestion) => Promise<readonly string[] | null>;

/** Asks until nothing is left to ask. `again` asks a failed question once more. */
export async function answersFor(
  file: SourceFile,
  ask: Ask,
  again: boolean,
): Promise<{ readonly answers: Answers; readonly failed: readonly string[] }> {
  const answers = new Map<string, readonly string[] | null>();
  const failed: string[] = [];
  for (;;) {
    const questions = variableQuestions(file.board, answers);
    if (questions.length === 0) return { answers, failed };
    for (const q of questions) {
      const got = (await ask(q)) ?? (again ? await ask(q) : null);
      if (got === null) failed.push(q.name);
      answers.set(q.name, got);
    }
  }
}
