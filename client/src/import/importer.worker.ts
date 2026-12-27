/**
 * The converter of the screen (#888 part B; ADR-0042, T03-026): an application worker, so that no file, however
 * large, deep or hostile, holds up the page. It converts one file at a time. It sends no request of its own: it
 * asks the page for a variable's values. It holds no text catalogue: what it answers with are codes.
 */
import { answersFor, jobsOf, timeOf, type Ask, type Job, type TimeRange } from './jobs';
import { readSource, type ReadResult } from './read';
import type { VariableQuestion } from './variables';

export type ReadCode = Extract<ReadResult, { ok: false }>['code'];

/** The boards of a file, or why it has none. `failed`: the variables whose values were not answered. */
export type Converted =
  | { readonly ok: true; readonly jobs: readonly Job[]; readonly failed: readonly string[] }
  | { readonly ok: false; readonly code: ReadCode | 'unreadable' | 'crashed' };

export type ToImporter =
  | { readonly t: 'convert'; readonly file: Blob; readonly name: string }
  | { readonly t: 'values'; readonly values: readonly string[] | null };
export type FromImporter =
  | { readonly t: 'ask'; readonly question: VariableQuestion; readonly time: TimeRange }
  | { readonly t: 'converted'; readonly result: Converted };

async function convert(
  file: Blob,
  name: string,
  asked: (q: VariableQuestion, time: TimeRange) => ReturnType<Ask>,
): Promise<Converted> {
  let source: string;
  try {
    source = await file.text();
  } catch {
    return { ok: false, code: 'unreadable' };
  }
  try {
    const read = await readSource(source);
    if (!read.ok) return read;
    const time = timeOf(read);
    const { answers, failed } = await answersFor(read, (q) => asked(q, time), false);
    return { ok: true, jobs: jobsOf(read, name, answers), failed };
  } catch {
    return { ok: false, code: 'crashed' };
  }
}

/** The worker's side of the protocol, over `post`. */
export function serve(post: (m: FromImporter) => void): (m: ToImporter) => void {
  let answer: ((values: readonly string[] | null) => void) | null = null;
  return (m) => {
    if (m.t === 'values') {
      answer?.(m.values);
      return;
    }
    void convert(m.file, m.name, (question, time) => {
      post({ t: 'ask', question, time });
      return new Promise((resolve) => {
        answer = resolve;
      });
    }).then((result) => {
      post({ t: 'converted', result });
    });
  };
}

interface WorkerScope {
  onmessage: ((e: MessageEvent<ToImporter>) => void) | null;
  postMessage(m: FromImporter): void;
}

{
  // Only inside a dedicated worker: the tests drive `serve`.
  const scope = globalThis as { DedicatedWorkerGlobalScope?: abstract new () => unknown };
  const ctor = scope.DedicatedWorkerGlobalScope;
  if (ctor !== undefined && globalThis instanceof ctor) {
    const self = globalThis as unknown as WorkerScope;
    const take = serve((m) => {
      self.postMessage(m);
    });
    self.onmessage = (e) => {
      take(e.data);
    };
  }
}
