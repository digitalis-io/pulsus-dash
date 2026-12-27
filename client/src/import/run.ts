/**
 * Writing converted boards to a server and taking them back (#888 §4.7): the rules that the command line and the
 * screen share. A board that anyone has edited is never written over or deleted, and every write is recorded
 * before the next one starts.
 */
import type { BoardSpec } from '../api/types';
import { CONVERTER, convertBoard, variableQuestions, type Answers } from './convert';
import { isRec, list, number, own, rec, text } from './json';
import type { ReadResult } from './read';
import type { ImportReport } from './report';
import type { VariableQuestion } from './variables';

/** A server's answer: its status, and its body as parsed. */
export interface Answer {
  readonly status: number;
  readonly body: unknown;
}
/** One request under `/api/dash/v1`; it rejects only when there was no answer. */
export type Send = (method: string, path: string, body?: unknown, etag?: string) => Promise<Answer>;

/** What a run wrote, enough to take it back. */
export interface RunRecord {
  readonly format: 1;
  readonly server: string;
  readonly run: string;
  readonly created: { readonly uid: string; readonly key: string; readonly title: string }[];
  readonly replaced: { readonly uid: string; readonly version: number; readonly title: string }[];
  readonly folders: { readonly uid: string; readonly title: string }[];
  /** What the next request makes: it may be there without its answer. */
  pending?: Pending;
}
export type Pending =
  | {
      readonly what: 'board';
      readonly key: string;
      readonly hash: string;
      readonly title: string;
      readonly folder: string;
      /** The boards of the key that were there before. */
      readonly known: readonly string[];
    }
  | { readonly what: 'folder'; readonly title: string; readonly parent: string };

/** The run can't be recorded any more: nothing else may be written to the server. */
export class RecordError extends Error {}

export class ServerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A refusal in words: the message, and the fields it is about. */
export function refusal(a: Answer): string {
  const e = rec(a.body, 'error');
  const fields = list(e, 'fields').map((f) => `${text(f, 'pointer')} ${text(f, 'message_key')}`);
  const old = fields.some((f) => f === '/import board.json.unknownKey')
    ? ' (this server does not know imports yet: update it first)'
    : '';
  return `${String(a.status)} ${text(e, 'message') || 'no message'}${fields.length === 0 ? '' : `: ${fields.join(', ')}`}${old}`;
}

function expect(a: Answer, ...ok: readonly number[]): unknown {
  if (!ok.includes(a.status)) throw new ServerError(a.status, refusal(a));
  return a.body;
}

export type SourceFile = Extract<ReadResult, { ok: true }>;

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

interface Known {
  readonly key: string;
  readonly hash: string;
  readonly converter: number;
  readonly uid: string;
  readonly title: string;
  readonly folder: string;
  readonly etag: string;
  readonly edited: boolean;
}

/** The boards that were imported from `keys`, in both areas. */
export async function lookup(send: Send, keys: readonly string[]): Promise<Known[]> {
  const out: Known[] = [];
  for (let i = 0; i < keys.length; i += 200) {
    const body = expect(
      await send('POST', '/board-imports/lookup', { keys: keys.slice(i, i + 200) }),
      200,
    );
    for (const x of list(body, 'items')) {
      out.push({
        key: text(x, 'key'),
        hash: text(x, 'hash'),
        converter: number(x, 'converter') ?? 0,
        uid: text(x, 'uid'),
        title: text(x, 'title'),
        folder: text(x, 'folder'),
        etag: text(x, 'etag'),
        edited: own(x, 'edited') !== false,
      });
    }
  }
  return out;
}

interface TreeFolder {
  readonly uid: string;
  readonly title: string;
  readonly parent: string;
}
const ROOTS = ['root', 'personal'];

/** The folders and board titles of the server, kept in step with what the run adds. */
export class Tree {
  private folders: TreeFolder[] = [];
  private boards: { title: string; folder: string }[] = [];
  private readonly send: Send;

  constructor(send: Send) {
    this.send = send;
  }

  async load(): Promise<void> {
    const body = expect(await this.send('GET', '/board-tree'), 200);
    this.folders = list(body, 'folders').map((f) => ({
      uid: text(f, 'uid'),
      title: text(f, 'title'),
      parent: text(f, 'parent'),
    }));
    this.boards = list(body, 'boards').map((b) => ({
      title: text(b, 'title'),
      folder: text(b, 'folder'),
    }));
  }

  has(uid: string): boolean {
    return ROOTS.includes(uid) || this.folders.some((f) => f.uid === uid);
  }

  /** `root` or `personal`: the area that a folder is in. */
  area(uid: string): string {
    let at = uid;
    for (let n = 0; n < 10 && !ROOTS.includes(at); n++)
      at = this.folders.find((f) => f.uid === at)?.parent ?? 'root';
    return at;
  }

  child(parent: string, title: string): string | null {
    const t = title.toLowerCase();
    return (
      this.folders.find((f) => f.parent === parent && f.title.toLowerCase() === t)?.uid ?? null
    );
  }

  async make(parent: string, title: string): Promise<TreeFolder> {
    const body = expect(await this.send('POST', '/folders', { title, parent }), 201);
    const made = { uid: text(body, 'uid'), title: text(body, 'title'), parent };
    this.folders.push(made);
    return made;
  }

  /** `title`, or with the first free number when a board of the folder has it. */
  free(folder: string, title: string): string {
    const taken = new Set(
      this.boards.filter((b) => b.folder === folder).map((b) => b.title.toLowerCase()),
    );
    if (!taken.has(title.toLowerCase())) return title;
    for (let n = 2; ; n++) {
      const next = `${Array.from(title).slice(0, 190).join('')} (${String(n)})`;
      if (!taken.has(next.toLowerCase())) return next;
    }
  }

  added(folder: string, title: string): void {
    this.boards.push({ title, folder });
  }
}

export type Mode = 'new' | 'replace' | 'again';

export interface Outcome {
  readonly job: Job;
  readonly result: 'created' | 'replaced' | 'unchanged' | 'skipped' | 'left' | 'failed';
  readonly uid?: string;
  readonly title: string;
  /** Why, for all but created and replaced. */
  readonly why?: string;
}

export interface ImportOptions {
  readonly send: Send;
  /** The folder the boards go under: a uid, `root` or `personal`. */
  readonly folder: string;
  /** Whether the source's folders are made in it. */
  readonly folders: boolean;
  readonly mode: Mode;
  readonly record: RunRecord;
  /** Keeps the record; called before every write that makes something, and after it. It throws a `RecordError`. */
  readonly save: (r: RunRecord) => void;
  readonly done?: (o: Outcome) => void;
}

/** Saved by somebody, or moved to another area and back: the server tells no more. */
const CHANGED = 'changed or moved since its import';

const version = (etag: string): string => `"${etag}"`;

/** Imports the jobs one at a time. A failure is an outcome; the next board follows. */
export async function importAll(jobs: readonly Job[], o: ImportOptions): Promise<Outcome[]> {
  const tree = new Tree(o.send);
  await tree.load();
  if (!tree.has(o.folder)) throw new ServerError(404, `there is no folder ${o.folder}`);
  const area = tree.area(o.folder);
  const here = (
    await lookup(
      o.send,
      jobs.map((j) => j.key),
    )
  ).filter((k) => tree.area(k.folder) === area);
  const out: Outcome[] = [];
  for (const job of jobs) {
    let got: Outcome;
    try {
      got = await one(
        job,
        here.filter((k) => k.key === job.key),
        tree,
        o,
      );
    } catch (e) {
      if (e instanceof RecordError) throw e;
      got = {
        job,
        result: 'failed',
        title: job.spec.title,
        why: e instanceof Error ? e.message : String(e),
      };
    }
    out.push(got);
    o.done?.(got);
  }
  return out;
}

/** How a board that is there already differs from the one at hand. */
function differs(k: Known, job: Job): string {
  if (k.hash !== job.hash) return 'the file has changed since';
  return k.converter === CONVERTER ? 'nothing has changed' : 'the converter has changed since';
}

async function one(
  job: Job,
  have: readonly Known[],
  tree: Tree,
  o: ImportOptions,
): Promise<Outcome> {
  const title = job.spec.title;
  const first = have[0];
  if (first !== undefined && o.mode === 'new') {
    return {
      job,
      result: 'skipped',
      uid: first.uid,
      title,
      why: `imported already as ${first.uid}; ${differs(first, job)}`,
    };
  }
  if (first !== undefined && o.mode === 'replace') {
    const untouched = have.filter((k) => !k.edited);
    const target = untouched[0];
    if (target === undefined)
      return {
        job,
        result: 'left',
        uid: first.uid,
        title,
        why: `${CHANGED}: ${have.map((k) => k.uid).join(', ')}`,
      };
    if (untouched.length > 1)
      return {
        job,
        result: 'left',
        title,
        why: `several boards were imported from it: ${untouched.map((k) => k.uid).join(', ')}`,
      };
    return replace(job, target, o);
  }
  return create(job, new Set(have.map((k) => k.uid)), tree, o);
}

const recordOf = (job: Job): Record<string, unknown> => ({
  key: job.key,
  hash: job.hash,
  name: job.name,
  converter: CONVERTER,
  report: job.report,
});

async function replace(job: Job, target: Known, o: ImportOptions): Promise<Outcome> {
  // The board keeps its title and its folder: somebody may have chosen them, or a number was added.
  const spec = { ...job.spec, title: target.title };
  const a = await o.send(
    'PUT',
    `/boards/${target.uid}`,
    { spec, import: recordOf(job) },
    version(target.etag),
  );
  if (a.status === 409)
    return {
      job,
      result: 'left',
      uid: target.uid,
      title: target.title,
      why: CHANGED,
    };
  const body = expect(a, 200);
  if (own(body, 'changed') !== true)
    return {
      job,
      result: 'unchanged',
      uid: target.uid,
      title: target.title,
      why: 'the same board',
    };
  o.record.replaced.push({
    uid: target.uid,
    version: number(body, 'board', 'version') ?? 0,
    title: target.title,
  });
  o.save(o.record);
  return { job, result: 'replaced', uid: target.uid, title: target.title };
}

/** A status that comes from something before the server, which may have done what it was asked. */
const unanswered = (status: number): boolean => status === 502 || status === 504;

/** The server has said no: what was asked for isn't there, and isn't of this run if it comes later. */
function settle(o: ImportOptions): void {
  delete o.record.pending;
  o.save(o.record);
}

async function folderFor(job: Job, tree: Tree, o: ImportOptions): Promise<string> {
  let at = o.folder;
  if (!o.folders) return at;
  for (const title of job.folder) {
    const have = tree.child(at, title);
    if (have !== null) {
      at = have;
      continue;
    }
    o.record.pending = { what: 'folder', title, parent: at };
    o.save(o.record);
    let made: TreeFolder;
    try {
      made = await tree.make(at, title);
    } catch (e) {
      if (e instanceof ServerError && !unanswered(e.status)) settle(o);
      throw e;
    }
    o.record.folders.push({ uid: made.uid, title: made.title });
    delete o.record.pending;
    o.save(o.record);
    at = made.uid;
  }
  return at;
}

async function create(
  job: Job,
  known: ReadonlySet<string>,
  tree: Tree,
  o: ImportOptions,
): Promise<Outcome> {
  const folder = await folderFor(job, tree, o);
  const title = tree.free(folder, job.spec.title);
  const made = (uid: string): Outcome => {
    o.record.created.push({ uid, key: job.key, title });
    delete o.record.pending;
    o.save(o.record);
    tree.added(folder, title);
    return { job, result: 'created', uid, title };
  };
  const body = {
    spec: { ...job.spec, title },
    folder,
    import: { ...recordOf(job), ...(o.mode === 'again' ? { again: true } : {}) },
  };
  o.record.pending = {
    what: 'board',
    key: job.key,
    hash: job.hash,
    title,
    folder,
    known: [...known],
  };
  o.save(o.record);
  let a: Answer;
  try {
    a = await o.send('POST', '/boards', body);
    if (unanswered(a.status)) throw new ServerError(a.status, refusal(a));
  } catch (e) {
    // No answer: the board may be there all the same.
    const now = (await lookup(o.send, [job.key])).filter(
      (k) => !known.has(k.uid) && k.hash === job.hash && k.folder === folder && k.title === title,
    );
    if (now[0] !== undefined) return made(now[0].uid);
    throw e;
  }
  if (a.status !== 201) settle(o);
  if (a.status === 409 && text(a.body, 'error', 'hint', 'reason') === 'imported') {
    const uid = text(a.body, 'error', 'hint', 'uid');
    return { job, result: 'skipped', uid, title, why: `imported already as ${uid}` };
  }
  return made(text(expect(a, 201), 'uid'));
}

export interface UndoStep {
  readonly what: 'board' | 'folder';
  readonly uid: string;
  readonly title: string;
  /** `delete`: it goes, or went; `gone`: it was gone; `keep`: it stays, for the reason in `why`. */
  readonly action: 'delete' | 'gone' | 'keep';
  readonly why?: string;
}

/** Whether an alert rule is linked to a board, or filed in a folder. A question without an answer counts as yes. */
async function ruled(send: Send, by: 'board' | 'folder', uid: string): Promise<string | null> {
  try {
    const a = await send('GET', `/alerting/rules?${by}=${uid}&limit=1`);
    const items = own(a.body, 'items');
    if (a.status !== 200 || !Array.isArray(items)) return 'its alert rules could not be read';
    if (items.length === 0) return null;
    return by === 'board' ? 'an alert rule is linked to it' : 'an alert rule is filed in it';
  } catch {
    return 'its alert rules could not be read';
  }
}

/** Takes a run back: its boards that nobody has edited, then its folders that are empty. `dry` only says so. */
export async function undo(r: RunRecord, send: Send, dry: boolean): Promise<UndoStep[]> {
  const out: UndoStep[] = [];
  const gone = new Set<string>();
  const last = await pendingOf(r, send);
  for (const b of [...r.created, ...last.boards]) {
    const step = unsure(await undoBoard(b, send, dry), last.boards.includes(b));
    if (step.action !== 'keep') gone.add(b.uid);
    out.push(step);
  }
  for (const b of r.replaced) {
    if (!r.created.some((c) => c.uid === b.uid)) {
      out.push({
        what: 'board',
        uid: b.uid,
        title: b.title,
        action: 'keep',
        why: 'the run only replaced it; its earlier version is kept',
      });
    }
  }
  // The folders were made from the top down.
  const left = new Set<string>();
  for (const f of [...r.folders, ...last.folders].reverse()) {
    const step = unsure(await undoFolder(f, send, dry, gone, left), last.folders.includes(f));
    if (step.action !== 'keep') left.add(f.uid);
    out.push(step);
  }
  return out;
}

/** A step for something that is only known by its name and its content, not by an answer. */
const unsure = (s: UndoStep, pending: boolean): UndoStep =>
  pending && s.action === 'delete' ? { ...s, why: 'may be of this run: its answer never came' } : s;

/** What the last request of a run that stopped has made after all. */
async function pendingOf(
  r: RunRecord,
  send: Send,
): Promise<Pick<RunRecord, 'folders'> & { readonly boards: RunRecord['created'] }> {
  const p = r.pending;
  if (p?.what === 'board') {
    const found = (await lookup(send, [p.key])).filter(
      (k) =>
        k.hash === p.hash &&
        k.title === p.title &&
        k.folder === p.folder &&
        !p.known.includes(k.uid) &&
        !r.created.some((c) => c.uid === k.uid),
    );
    // More than one: another run made one of them too, and nothing tells them apart.
    return {
      boards:
        found.length === 1 ? found.map((k) => ({ uid: k.uid, key: k.key, title: k.title })) : [],
      folders: [],
    };
  }
  if (p?.what === 'folder') {
    const tree = expect(await send('GET', '/board-tree'), 200);
    const found = list(tree, 'folders').filter(
      (f) =>
        text(f, 'title') === p.title &&
        text(f, 'parent') === p.parent &&
        !r.folders.some((x) => x.uid === text(f, 'uid')),
    );
    return { boards: [], folders: found.map((f) => ({ uid: text(f, 'uid'), title: p.title })) };
  }
  return { boards: [], folders: [] };
}

async function undoBoard(
  b: RunRecord['created'][number],
  send: Send,
  dry: boolean,
): Promise<UndoStep> {
  const say = (action: UndoStep['action'], why?: string): UndoStep => ({
    what: 'board',
    uid: b.uid,
    title: b.title,
    action,
    ...(why === undefined ? {} : { why }),
  });
  const head = await send('GET', `/boards/${b.uid}`);
  if (head.status === 404) return say('gone');
  if (head.status !== 200) return say('keep', refusal(head));
  const last = await send('GET', `/boards/${b.uid}/import`);
  if (last.status !== 200 || number(last.body, 'version') !== number(head.body, 'version'))
    return say('keep', CHANGED);
  const rule = await ruled(send, 'board', b.uid);
  if (rule !== null) return say('keep', rule);
  if (dry) return say('delete');
  const a = await send('DELETE', `/boards/${b.uid}`, undefined, version(text(head.body, 'etag')));
  if (a.status === 204) return say('delete');
  if (a.status === 404) return say('gone');
  return say('keep', a.status === 409 ? 'changed just now' : refusal(a));
}

async function undoFolder(
  f: RunRecord['folders'][number],
  send: Send,
  dry: boolean,
  boards: ReadonlySet<string>,
  folders: ReadonlySet<string>,
): Promise<UndoStep> {
  const say = (action: UndoStep['action'], why?: string): UndoStep => ({
    what: 'folder',
    uid: f.uid,
    title: f.title,
    action,
    ...(why === undefined ? {} : { why }),
  });
  const tree = expect(await send('GET', '/board-tree'), 200);
  if (!list(tree, 'folders').some((x) => text(x, 'uid') === f.uid)) return say('gone');
  if (own(tree, 'truncated') !== false) return say('keep', 'the server does not list all boards');
  // A dry run counts what it would have deleted as gone.
  const held =
    list(tree, 'boards').some((b) => text(b, 'folder') === f.uid && !boards.has(text(b, 'uid'))) ||
    list(tree, 'folders').some((x) => text(x, 'parent') === f.uid && !folders.has(text(x, 'uid')));
  if (held) return say('keep', 'it is not empty');
  const rule = await ruled(send, 'folder', f.uid);
  if (rule !== null) return say('keep', rule);
  if (dry) return say('delete');
  const a = await send('DELETE', `/folders/${f.uid}`);
  return a.status === 200 ? say('delete') : say('keep', refusal(a));
}

/** A run file as read back; null when it isn't one. */
export function readRun(v: unknown): RunRecord | null {
  if (!isRec(v) || own(v, 'format') !== 1 || text(v, 'server') === '') return null;
  const uid = (x: unknown): boolean => /^[a-z0-9-]{1,40}$/.test(text(x, 'uid'));
  const of = (k: string): unknown[] => list(v, k).filter(uid);
  const p = own(v, 'pending');
  const pending: Pending | null =
    text(p, 'what') === 'board'
      ? {
          what: 'board',
          key: text(p, 'key'),
          hash: text(p, 'hash'),
          title: text(p, 'title'),
          folder: text(p, 'folder'),
          known: list(p, 'known').filter((x): x is string => typeof x === 'string'),
        }
      : text(p, 'what') === 'folder'
        ? { what: 'folder', title: text(p, 'title'), parent: text(p, 'parent') }
        : null;
  return {
    ...(pending === null ? {} : { pending }),
    format: 1,
    server: text(v, 'server'),
    run: text(v, 'run'),
    created: of('created').map((x) => ({
      uid: text(x, 'uid'),
      key: text(x, 'key'),
      title: text(x, 'title'),
    })),
    replaced: of('replaced').map((x) => ({
      uid: text(x, 'uid'),
      version: number(x, 'version') ?? 0,
      title: text(x, 'title'),
    })),
    folders: of('folders').map((x) => ({ uid: text(x, 'uid'), title: text(x, 'title') })),
  };
}
