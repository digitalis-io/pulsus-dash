/**
 * What the import dialog holds (#888 part B, SRF-025): the files, what became of each, and the runs. The rules of
 * importing, replacing and taking back are the command line's (`import/run.ts`); a worker converts. No React here:
 * the dialog reads `snapshot` and hears of the next one through `subscribe`.
 */
import type { Conversion, ImporterClient } from '../../import/importerClient';
import type { Job } from '../../import/jobs';
import {
  importAll,
  lookup,
  MAX_FILES,
  MAX_TOTAL_BYTES,
  replaceable,
  Tree,
  undo,
  type Known,
  type Mode,
  type Outcome,
  type RunRecord,
  type Send,
  type UndoStep,
} from '../../import/run';

/** As the converter has it: a larger file isn't even read. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

export type BadCode = Extract<Conversion, { ok: false }>['code'];

export interface Row {
  readonly id: number;
  /** The file's name. */
  readonly file: string;
  readonly blob: Blob;
  /** Null while the file is read, a code when it can't be. */
  readonly job: Job | BadCode | null;
  /** The title the board gets; the file's until somebody changes it. */
  readonly title: string;
  /** The variables whose values the server didn't tell. */
  readonly unasked: readonly string[];
  /** Null: ticked unless it was imported before. */
  readonly tick: boolean | null;
  /** What to do with a board that was imported before. */
  readonly choice: 'replace' | 'again' | null;
  readonly busy: boolean;
  readonly outcome: Outcome | null;
}

/** A row with what follows from the others and from the server. */
export interface RowView extends Row {
  /** The boards that were imported from it, in the area of the folder. */
  readonly known: readonly Known[];
  /** The file above that has the same board. */
  readonly twin: string | null;
  readonly mode: Mode;
  readonly ticked: boolean;
  readonly importable: boolean;
}

export type Problem =
  | { readonly kind: 'tooMany' }
  /** The question what was imported before had no answer. */
  | { readonly kind: 'lookup'; readonly error: unknown }
  | { readonly kind: 'run'; readonly error: unknown }
  | { readonly kind: 'undo'; readonly error: unknown };

export interface Snapshot {
  readonly rows: readonly RowView[];
  readonly folder: string;
  /** Make the files' own folders. */
  readonly folders: boolean;
  readonly phase: 'idle' | 'running' | 'stopping' | 'asking' | 'undoing';
  readonly done: number;
  readonly total: number;
  /** The boards that Import would write. */
  readonly todo: number;
  readonly problem: Problem | null;
  readonly canUndo: boolean;
  /** What Undo would do, once asked. */
  readonly plan: readonly UndoStep[] | null;
  /** What an Undo did. */
  readonly undone: readonly UndoStep[] | null;
}

type Own = Pick<
  Snapshot,
  'folder' | 'folders' | 'phase' | 'done' | 'total' | 'problem' | 'plan' | 'undone'
> & { readonly rows: readonly Row[]; readonly known: readonly Known[] };

export interface RunDeps {
  readonly send: Send;
  readonly client: Pick<ImporterClient, 'convert' | 'end'>;
  /** The server has other boards or folders now; `boards`: those that were there before, and are another now. */
  readonly changed: (boards: readonly string[]) => void;
}

const converted = (r: Row): Job | null =>
  r.job === null || typeof r.job === 'string' ? null : r.job;

export class ImportRun {
  private own: Own;
  private shown: Snapshot;
  private readonly heard = new Set<() => void>();
  private readonly deps: RunDeps;
  private readonly tree: Tree;
  private record = newRecord();
  private ids = 0;
  private reading = 0;
  private asked = 0;
  private stop = false;
  /** Ends the conversion of a row's file. */
  private readonly offs = new Map<number, AbortController>();
  private again: AbortController | null = null;

  constructor(deps: RunDeps, folder: string) {
    this.deps = deps;
    this.tree = new Tree(deps.send);
    this.own = {
      rows: [],
      known: [],
      folder,
      folders: true,
      phase: 'idle',
      done: 0,
      total: 0,
      problem: null,
      plan: null,
      undone: null,
    };
    this.shown = this.view();
  }

  readonly subscribe = (f: () => void): (() => void) => {
    this.heard.add(f);
    return () => {
      this.heard.delete(f);
    };
  };
  readonly snapshot = (): Snapshot => this.shown;

  private set(next: Partial<Own>): void {
    this.own = { ...this.own, ...next };
    this.shown = this.view();
    for (const f of this.heard) f();
  }

  private patch(id: number, next: Partial<Row>): void {
    this.set({ rows: this.own.rows.map((r) => (r.id === id ? { ...r, ...next } : r)) });
  }

  private view(): Snapshot {
    const { rows: own, known, ...rest } = this.own;
    const area = this.tree.area(rest.folder);
    const seen = new Map<string, string>();
    const rows = own.map((r): RowView => {
      const job = converted(r);
      const have =
        job === null
          ? []
          : known.filter((k) => k.key === job.key && this.tree.area(k.folder) === area);
      const twin = job === null ? null : (seen.get(job.key) ?? null);
      if (job !== null && twin === null) seen.set(job.key, r.file);
      const made = r.outcome !== null && r.outcome.result !== 'failed';
      const importable = job !== null && twin === null && !made;
      return {
        ...r,
        known: have,
        twin,
        mode: have.length === 0 ? 'new' : (r.choice ?? 'new'),
        // One that was imported before only with a choice, however it was ticked.
        ticked:
          importable &&
          (have.length === 0 ? (r.tick ?? true) : r.tick === true && r.choice !== null),
        importable,
      };
    });
    const { created, folders, pending, lost } = this.record;
    return {
      ...rest,
      rows,
      todo: rows.filter((r) => r.ticked).length,
      canUndo: created.length + folders.length > 0 || pending !== undefined || lost !== undefined,
    };
  }

  /** Adds files to the list, and converts them one after another. */
  add(files: readonly File[]): void {
    if (files.length === 0) return;
    // A file may have become several boards.
    const all = [...new Set([...this.own.rows.map((r) => r.blob), ...files])];
    if (all.length > MAX_FILES || all.reduce((n, f) => n + f.size, 0) > MAX_TOTAL_BYTES) {
      this.set({ problem: { kind: 'tooMany' } });
      return;
    }
    const rows = files.map((f): Row => ({
      id: ++this.ids,
      file: f.name,
      blob: f,
      job: null,
      title: '',
      unasked: [],
      tick: null,
      choice: null,
      busy: false,
      outcome: null,
    }));
    this.set({ rows: [...this.own.rows, ...rows], problem: null });
    for (const r of rows) void this.read(r);
  }

  private async read(r: Row): Promise<void> {
    this.reading++;
    const off = new AbortController();
    this.offs.set(r.id, off);
    const c: Conversion =
      r.blob.size > MAX_FILE_BYTES
        ? { ok: false, code: 'tooLarge' }
        : await this.deps.client.convert(r.blob, r.file, off.signal);
    this.offs.delete(r.id);
    this.reading--;
    const made = c.ok
      ? c.jobs.map((job, i): Row => ({
          ...r,
          id: i === 0 ? r.id : ++this.ids,
          job,
          title: job.spec.title,
          unasked: c.failed,
        }))
      : [{ ...r, job: c.code }];
    this.set({ rows: this.own.rows.flatMap((x) => (x.id === r.id ? made : [x])) });
    if (this.reading === 0) await this.check();
  }

  /** Asks which of the boards were imported before. */
  async check(): Promise<void> {
    const turn = ++this.asked;
    const keys = this.own.rows.flatMap((r) => converted(r)?.key ?? []);
    if (keys.length === 0) return;
    const { problem } = this.own;
    try {
      await this.tree.load();
      const known = await lookup(this.deps.send, [...new Set(keys)]);
      if (turn === this.asked)
        this.set({ known, problem: problem?.kind === 'lookup' ? null : this.own.problem });
    } catch (error) {
      if (turn === this.asked) this.set({ problem: { kind: 'lookup', error } });
    }
  }

  remove(id: number): void {
    if (this.own.phase !== 'idle') return;
    this.set({ rows: this.own.rows.filter((r) => r.id !== id) });
    this.offs.get(id)?.abort();
  }

  /** Files are recognised in the area they go to: what was chosen for a known board is asked anew in another. */
  into(folder: string): void {
    if (folder === this.own.folder) return;
    const moved = this.tree.area(folder) !== this.tree.area(this.own.folder);
    this.set({
      folder,
      ...(moved
        ? {
            rows: this.own.rows.map((r) =>
              r.choice === null ? r : { ...r, choice: null, tick: null },
            ),
          }
        : {}),
    });
  }

  withFolders(folders: boolean): void {
    this.set({ folders });
  }

  rename(id: number, title: string): void {
    this.patch(id, { title });
  }

  /** Ticks a board; one that was imported before is replaced if it may be, else imported once more. */
  tick(id: number, on: boolean): void {
    const r = this.shown.rows.find((x) => x.id === id);
    if (r?.importable !== true || this.own.phase !== 'idle') return;
    if (on && r.known.length > 0 && r.choice === null) {
      this.choose(id, typeof replaceable(r.known) === 'string' ? 'again' : 'replace');
    } else this.patch(id, { tick: on });
  }

  /** What to do with a board that was imported before; null: nothing. */
  choose(id: number, choice: Row['choice']): void {
    this.patch(id, { choice, tick: choice !== null, outcome: null });
  }

  tickAll(on: boolean): void {
    this.set({
      rows: this.shown.rows.map((r) =>
        r.importable && (r.known.length === 0 || (!on && r.ticked)) ? { ...r, tick: on } : r,
      ),
    });
  }

  dismiss(): void {
    this.set({ problem: null, undone: null });
  }

  /** Imports what is ticked, one board at a time. */
  async start(): Promise<void> {
    const todo = this.shown.rows.filter((r) => r.ticked);
    if (this.own.phase !== 'idle' || todo.length === 0) return;
    this.stop = false;
    this.set({
      phase: 'running',
      done: 0,
      total: todo.length,
      problem: null,
      plan: null,
      undone: null,
    });
    try {
      const byJob = new Map<Job, RowView>();
      for (const r of todo) {
        const job = await this.jobOf(r);
        if (job !== null) byJob.set(job, r);
      }
      const row = (job: Job): RowView | undefined => byJob.get(job);
      await importAll([...byJob.keys()], {
        send: this.deps.send,
        folder: this.own.folder,
        folders: this.own.folders,
        mode: (job) => row(job)?.mode ?? 'new',
        record: this.record,
        // It lives as long as the dialog.
        save: () => undefined,
        stopped: () => this.stop,
        begin: (job) => {
          this.patch(row(job)?.id ?? 0, { busy: true, outcome: null });
        },
        done: (outcome) => {
          this.patch(row(outcome.job)?.id ?? 0, {
            busy: false,
            // Somebody has imported it meanwhile: as any other that was imported before.
            ...(outcome.result === 'skipped'
              ? { outcome: null, tick: null, choice: null }
              : { outcome }),
          });
          this.set({ done: this.own.done + 1 });
        },
      });
    } catch (error) {
      this.set({ problem: { kind: 'run', error } });
    }
    this.set({ phase: 'idle' });
    this.deps.changed(this.record.replaced.map((b) => b.uid));
    await this.check();
  }

  /** The job as it is imported now: with the title given here, and its unanswered questions asked once more. */
  private async jobOf(r: RowView): Promise<Job | null> {
    let job = converted(r);
    if (job === null) return null;
    if (r.unasked.length > 0 && !this.stop) {
      const { key } = job;
      this.again = new AbortController();
      const c = await this.deps.client.convert(r.blob, r.file, this.again.signal);
      const again = c.ok ? c.jobs.find((j) => j.key === key) : undefined;
      if (c.ok && again !== undefined) {
        job = again;
        this.patch(r.id, { job, unasked: c.failed });
      }
    }
    const title = r.title.trim();
    return { ...job, spec: { ...job.spec, title: title === '' ? job.spec.title : title } };
  }

  /** The board at hand is finished, and no other begun. */
  halt(): void {
    this.stop = true;
    this.again?.abort();
    if (this.own.phase === 'running') this.set({ phase: 'stopping' });
  }

  /** Says what an Undo would do. */
  async askUndo(): Promise<void> {
    if (this.own.phase !== 'idle') return;
    this.set({ phase: 'asking', problem: null, undone: null });
    try {
      this.set({ plan: await undo(this.record, this.deps.send, true) });
    } catch (error) {
      this.set({ problem: { kind: 'undo', error } });
    }
    this.set({ phase: 'idle' });
  }

  keep(): void {
    this.set({ plan: null });
  }

  /** Takes back what this dialog has imported; what stays can be tried again. */
  async undo(): Promise<void> {
    if (this.own.phase !== 'idle') return;
    this.set({ phase: 'undoing', problem: null });
    try {
      const undone = await undo(this.record, this.deps.send, false, this.own.plan ?? []);
      const gone = new Set(
        undone.filter((s) => s.action !== 'keep').map((s) => `${s.what} ${s.uid}`),
      );
      const { created, folders, replaced, pending, lost } = this.record;
      this.record = {
        ...newRecord(),
        // Their answers may come yet, and what they make is this run's.
        ...(pending === undefined ? {} : { pending }),
        ...(lost === undefined ? {} : { lost }),
        created: created.filter((b) => !gone.has(`board ${b.uid}`)),
        folders: folders.filter((f) => !gone.has(`folder ${f.uid}`)),
        replaced,
      };
      this.set({
        undone,
        plan: null,
        rows: this.own.rows.map((r) =>
          r.outcome?.result === 'created' && gone.has(`board ${r.outcome.uid ?? ''}`)
            ? { ...r, outcome: null, tick: false, choice: null }
            : r,
        ),
      });
    } catch (error) {
      this.set({ problem: { kind: 'undo', error } });
    }
    this.set({ phase: 'idle' });
    this.deps.changed((this.own.undone ?? []).map((s) => s.uid));
    await this.check();
  }

  /** The dialog is gone. */
  end(): void {
    this.stop = true;
    this.deps.client.end();
  }
}

function newRecord(): RunRecord {
  return { format: 1, server: location.origin, run: '', created: [], replaced: [], folders: [] };
}
