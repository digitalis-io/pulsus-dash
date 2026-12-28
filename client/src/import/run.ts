/**
 * Writing converted boards to a server and taking them back (#888 §4.7): the rules that the command line and the
 * screen share. A board that anyone has edited is never written over or deleted, and every write is recorded
 * before the next one starts.
 */
import type { Ask, Job, TimeRange } from './jobs';
import { flag, isRec, list, number, own, rec, text } from './json';
import { CONVERTER } from './report';

/** A server's answer: its status, and its body as parsed. */
export interface Answer {
  readonly status: number;
  readonly body: unknown;
}
/** One request under `/api/dash/v1`; it rejects only when there was no answer. */
export type Send = (method: string, path: string, body?: unknown, etag?: string) => Promise<Answer>;

/** `Send` over a `fetch` to the server at `base`. */
export function sender(
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  base: string,
  o: { readonly timeoutMs?: number; readonly headers?: Readonly<Record<string, string>> },
): Send {
  return async (method, path, body, etag) => {
    const r = await fetch(`${base}/api/dash/v1${path}`, {
      method,
      redirect: 'error',
      ...(o.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(o.timeoutMs) }),
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(etag === undefined ? {} : { 'If-Match': etag }),
        ...o.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const s = await r.text();
    let v: unknown = null;
    try {
      v = s === '' ? null : JSON.parse(s);
    } catch {
      // Not this API's answer: the status tells.
    }
    return { status: r.status, body: v };
  };
}

/** What one run takes at most, on the command line and on the screen. */
export const MAX_FILES = 200;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** The most values that the server lists for a question. */
const MAX_LISTED = 10_000;

/** `now-6h` and the other times of a board, in ms. */
function atMs(s: string, now: number): number {
  if (s === 'now') return now;
  if (s === 'now/d') return new Date(now).setUTCHours(0, 0, 0, 0);
  const m = /^now-(\d+)([smhdw])$/.exec(s);
  const unit = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m?.[2] ?? ''] ?? 0;
  if (m !== null) return now - Number(m[1]) * unit;
  const t = Date.parse(s);
  return Number.isNaN(t) ? now : t;
}

/** Asks the server for a variable's values over the board's own time; null: no answer. */
export function asker(send: Send, tenant: string, clock: () => number, time: TimeRange): Ask {
  return async (q) => {
    const now = clock();
    try {
      const r = await send('POST', `/variables/values?tenant=${encodeURIComponent(tenant)}`, {
        lang: q.lang,
        query: q.query,
        from: Math.floor(atMs(time.from, now)),
        to: Math.floor(atMs(time.to, now)),
        vars: q.vars,
        limit: MAX_LISTED,
      });
      // A list that was cut says nothing of a saved value that isn't on it.
      if (r.status !== 200 || flag(r.body, 'completeness', 'truncated')) return null;
      const values = own(r.body, 'values');
      return Array.isArray(values) ? values.filter((v) => typeof v === 'string') : null;
    } catch {
      return null;
    }
  };
}

/** A board that a run made. A run file from before #888 part B has neither its folder nor its version. */
export interface MadeBoard {
  readonly uid: string;
  readonly key: string;
  readonly title: string;
  readonly folder?: string;
  readonly version?: number;
  /** Found by its name and content after a lost answer: somebody else may have made it. */
  readonly unsure?: true;
  /** The content of an unsure one that no try has been told of yet: the next try of the same finds it. */
  readonly hash?: string;
}
export interface MadeFolder {
  readonly uid: string;
  readonly title: string;
  readonly parent?: string;
  readonly unsure?: true;
}

/** What a run wrote, enough to take it back. */
export interface RunRecord {
  readonly format: 1;
  readonly server: string;
  readonly run: string;
  readonly created: MadeBoard[];
  readonly replaced: { readonly uid: string; readonly version: number; readonly title: string }[];
  readonly folders: MadeFolder[];
  /** What the next request makes: it may be there without its answer. */
  pending?: Pending;
  /** Earlier ones of this run whose answers never came. */
  lost?: Pending[];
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

/** A field that a refusal is about. */
export interface RefusedField {
  readonly pointer: string;
  readonly key: string;
}

export class ServerError extends Error {
  readonly status: number;
  readonly fields: readonly RefusedField[];
  constructor(status: number, message: string, fields: readonly RefusedField[] = []) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

const refusedFields = (a: Answer): RefusedField[] =>
  list(rec(a.body, 'error'), 'fields').map((f) => ({
    pointer: text(f, 'pointer'),
    key: text(f, 'message_key'),
  }));

/** How a server from before the imports refuses one. */
const UNKNOWN_IMPORT: RefusedField = { pointer: '/import', key: 'board.json.unknownKey' };
const OLD_SERVER = ' (this server does not know imports yet: update it first)';

/** A refusal in words: the message, and the fields it is about. */
export function refusal(a: Answer): string {
  const e = rec(a.body, 'error');
  const fields = refusedFields(a).map((f) => `${f.pointer} ${f.key}`);
  const old = fields.includes(`${UNKNOWN_IMPORT.pointer} ${UNKNOWN_IMPORT.key}`) ? OLD_SERVER : '';
  return `${String(a.status)} ${text(e, 'message') || 'no message'}${fields.length === 0 ? '' : `: ${fields.join(', ')}`}${old}`;
}

const refused = (a: Answer): ServerError => new ServerError(a.status, refusal(a), refusedFields(a));

function expect(a: Answer, ...ok: readonly number[]): unknown {
  if (!ok.includes(a.status)) throw refused(a);
  return a.body;
}

/** A board that was imported before. */
export interface Known {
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
    const a = await send('POST', '/board-imports/lookup', { keys: keys.slice(i, i + 200) });
    if (a.status === 404 || a.status === 405)
      throw new ServerError(a.status, `${refusal(a)}${OLD_SERVER}`, [UNKNOWN_IMPORT]);
    const body = expect(a, 200);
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
  /** What `why` is about, for a caller with words of its own. */
  readonly code?: 'known' | 'changed' | 'several' | 'same';
  /** What a failed one failed with. */
  readonly error?: unknown;
}

export interface ImportOptions {
  readonly send: Send;
  /** The folder the boards go under: a uid, `root` or `personal`. */
  readonly folder: string;
  /** Whether the source's folders are made in it. */
  readonly folders: boolean;
  readonly mode: Mode | ((job: Job) => Mode);
  readonly record: RunRecord;
  /** Keeps the record; called before every write that makes something, and after it. It throws a `RecordError`. */
  readonly save: (r: RunRecord) => void;
  readonly begin?: (job: Job) => void;
  readonly done?: (o: Outcome) => void;
  /** Asked before each board: true ends the run there. */
  readonly stopped?: () => boolean;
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
  await adopt(o);
  const out: Outcome[] = [];
  for (const job of jobs) {
    if (o.stopped?.() === true) break;
    o.begin?.(job);
    let got: Outcome;
    try {
      const mine = foundFor(job, tree, o);
      got =
        mine === null
          ? await one(
              job,
              here.filter((k) => k.key === job.key),
              tree,
              o,
            )
          : { job, result: 'created', uid: mine.uid, title: mine.title };
    } catch (e) {
      if (e instanceof RecordError) throw e;
      got = {
        job,
        result: 'failed',
        title: job.spec.title,
        why: e instanceof Error ? e.message : String(e),
        error: e,
      };
    }
    out.push(got);
    o.done?.(got);
  }
  return out;
}

/** The folder that the job's board goes into, if it is there already. */
function placeOf(job: Job, tree: Tree, o: ImportOptions): string | null {
  let at: string | null = o.folder;
  for (const title of o.folders ? job.folder : []) if (at !== null) at = tree.child(at, title);
  return at;
}

/** The board that an earlier try of the same made without an answer, once it is found: the try is told of it once. */
function foundFor(job: Job, tree: Tree, o: ImportOptions): MadeBoard | null {
  const all = o.record.created;
  const at = all.findIndex((b) => b.key === job.key && b.hash === job.hash);
  const mine = all[at];
  if (mine === undefined || mine.folder !== placeOf(job, tree, o)) return null;
  const rest: MadeBoard & { hash?: string } = { ...mine };
  delete rest.hash;
  all[at] = rest;
  o.save(o.record);
  return rest;
}

/**
 * Looks for what the run has made without an answer, and takes it into the record as unsure: Undo names it. What
 * isn't there stays among the lost: it may come yet. */
async function findLost(r: RunRecord, send: Send): Promise<void> {
  const left: Pending[] = [];
  for (const p of unanswereds(r)) {
    const { boards, folders } = await pendingOf(p, r, send);
    r.created.push(...boards.map((b) => (p.what === 'board' ? { ...b, hash: p.hash } : b)));
    r.folders.push(...folders);
    if (boards.length + folders.length === 0) left.push(p);
  }
  delete r.pending;
  if (left.length === 0) delete r.lost;
  else r.lost = left;
}

async function adopt(o: ImportOptions): Promise<void> {
  if (unanswereds(o.record).length === 0) return;
  await findLost(o.record, o.send);
  o.save(o.record);
}

const unanswereds = (r: RunRecord): Pending[] => [
  ...(r.lost ?? []),
  ...(r.pending === undefined ? [] : [r.pending]),
];

/** Records what the next request makes. One before it that had no answer is kept, also an equal one: a refusal of the next says nothing of it. */
function expectNext(o: ImportOptions, next: Pending): void {
  const { record: r } = o;
  if (r.pending !== undefined) {
    const same = JSON.stringify(r.pending);
    const before = r.lost ?? [];
    if (!before.some((p) => JSON.stringify(p) === same)) r.lost = [...before, r.pending];
  }
  r.pending = next;
  o.save(r);
}

/** How a board that is there already differs from the one at hand. */
function differs(k: Known, job: Job): string {
  if (k.hash !== job.hash) return 'the file has changed since';
  return k.converter === CONVERTER ? 'nothing has changed' : 'the converter has changed since';
}

/** The one board of `have` that may be written anew, or why none may: a board that anybody has edited never is. */
export function replaceable(have: readonly Known[]): Known | 'changed' | 'several' {
  const untouched = have.filter((k) => !k.edited);
  return untouched.length > 1 ? 'several' : (untouched[0] ?? 'changed');
}

async function one(
  job: Job,
  have: readonly Known[],
  tree: Tree,
  o: ImportOptions,
): Promise<Outcome> {
  const title = job.spec.title;
  const first = have[0];
  const mode = typeof o.mode === 'function' ? o.mode(job) : o.mode;
  if (first !== undefined && mode === 'new') {
    return {
      job,
      result: 'skipped',
      uid: first.uid,
      title,
      why: `imported already as ${first.uid}; ${differs(first, job)}`,
      code: 'known',
    };
  }
  if (first !== undefined && mode === 'replace') {
    const target = replaceable(have);
    if (target === 'changed')
      return {
        job,
        result: 'left',
        uid: first.uid,
        title,
        why: `${CHANGED}: ${have.map((k) => k.uid).join(', ')}`,
        code: 'changed',
      };
    if (target === 'several')
      return {
        job,
        result: 'left',
        title,
        why: `several boards were imported from it: ${have
          .filter((k) => !k.edited)
          .map((k) => k.uid)
          .join(', ')}`,
        code: 'several',
      };
    return replace(job, target, o);
  }
  return create(job, mode, new Set(have.map((k) => k.uid)), tree, o);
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
      code: 'changed',
    };
  const body = expect(a, 200);
  if (own(body, 'changed') !== true)
    return {
      job,
      result: 'unchanged',
      uid: target.uid,
      title: target.title,
      why: 'the same board',
      code: 'same',
    };
  o.record.replaced.push({
    uid: target.uid,
    version: number(body, 'board', 'version') ?? 0,
    title: target.title,
  });
  o.save(o.record);
  return { job, result: 'replaced', uid: target.uid, title: target.title };
}

/** A status that doesn't tell whether the server has done what it was asked. */
const unanswered = (status: number): boolean => [500, 502, 504].includes(status);

/** The server has said no: what was asked for isn't there, and isn't of this run if it comes later. */
function settle(o: ImportOptions): void {
  delete o.record.pending;
  o.save(o.record);
}

async function folderFor(job: Job, tree: Tree, o: ImportOptions): Promise<string> {
  let at = o.folder;
  if (!o.folders) return at;
  for (const title of job.folder) {
    let have = tree.child(at, title);
    const parent = at;
    if (
      have === null &&
      unanswereds(o.record).some(
        (p) => p.what === 'folder' && p.parent === parent && p.title === title,
      )
    ) {
      // It was asked for before, without an answer: it may be there.
      await adopt(o);
      await tree.load();
      have = tree.child(at, title);
    }
    if (have !== null) {
      at = have;
      continue;
    }
    expectNext(o, { what: 'folder', title, parent: at });
    let made: TreeFolder;
    try {
      made = await tree.make(at, title);
    } catch (e) {
      if (e instanceof ServerError && !unanswered(e.status)) settle(o);
      throw e;
    }
    o.record.folders.push({ uid: made.uid, title: made.title, parent: at });
    delete o.record.pending;
    o.save(o.record);
    at = made.uid;
  }
  return at;
}

async function create(
  job: Job,
  mode: Mode,
  known: ReadonlySet<string>,
  tree: Tree,
  o: ImportOptions,
): Promise<Outcome> {
  const folder = await folderFor(job, tree, o);
  const title = tree.free(folder, job.spec.title);
  const made = (uid: string, v: number, unsure?: true): Outcome => {
    const about = { uid, key: job.key, title, folder, version: v };
    o.record.created.push(unsure === undefined ? about : { ...about, unsure });
    delete o.record.pending;
    o.save(o.record);
    tree.added(folder, title);
    return { job, result: 'created', uid, title };
  };
  const body = {
    spec: { ...job.spec, title },
    folder,
    import: { ...recordOf(job), ...(mode === 'again' ? { again: true } : {}) },
  };
  expectNext(o, {
    what: 'board',
    key: job.key,
    hash: job.hash,
    title,
    folder,
    known: [...known],
  });
  let a: Answer;
  try {
    a = await o.send('POST', '/boards', body);
    if (unanswered(a.status)) throw refused(a);
  } catch (e) {
    // No answer: the board may be there all the same.
    const now = (await lookup(o.send, [job.key])).filter(
      (k) => !known.has(k.uid) && k.hash === job.hash && k.folder === folder && k.title === title,
    );
    if (now[0] !== undefined) return made(now[0].uid, 1, true);
    throw e;
  }
  if (a.status !== 201) settle(o);
  if (a.status === 409 && text(a.body, 'error', 'hint', 'reason') === 'imported') {
    const uid = text(a.body, 'error', 'hint', 'uid');
    return {
      job,
      result: 'skipped',
      uid,
      title,
      why: `imported already as ${uid}`,
      code: 'known',
    };
  }
  const board = expect(a, 201);
  return made(text(board, 'uid'), number(board, 'version') ?? 1);
}

export interface UndoStep {
  readonly what: 'board' | 'folder';
  readonly uid: string;
  readonly title: string;
  /** `delete`: it goes, or went; `gone`: it was gone; `keep`: it stays, for the reason in `why`. */
  readonly action: 'delete' | 'gone' | 'keep';
  readonly why?: string;
  /** What `why` is about, for a caller with words of its own. */
  readonly code?: UndoCode;
}
/** `place`: an older run file doesn't tell whether it was moved; `unread`: its alert rules, or whether it is empty, could not be read; `unsure`: made without an answer; `silent`: the
 * server didn't answer. */
export type UndoCode =
  'place' | 'changed' | 'replaced' | 'rule' | 'unread' | 'filled' | 'refused' | 'unsure' | 'silent';

/** A reason to keep something. */
type Reason = readonly [UndoCode, string];
const step = (
  what: UndoStep['what'],
  x: { readonly uid: string; readonly title: string },
  action: UndoStep['action'],
  reason?: Reason,
): UndoStep => ({
  what,
  uid: x.uid,
  title: x.title,
  action,
  ...(reason === undefined ? {} : { code: reason[0], why: reason[1] }),
});

/** Whether an alert rule is linked to a board, or filed in a folder. A question without an answer counts as yes. */
async function ruled(send: Send, by: 'board' | 'folder', uid: string): Promise<Reason | null> {
  const unread = ['unread', 'its alert rules could not be read'] as const;
  try {
    const a = await send('GET', `/alerting/rules?${by}=${uid}&limit=1`);
    const items = own(a.body, 'items');
    if (a.status !== 200 || !Array.isArray(items)) return unread;
    if (items.length === 0) return null;
    return ['rule', `an alert rule is ${by === 'board' ? 'linked to' : 'filed in'} it`];
  } catch {
    return unread;
  }
}

const SILENT: Reason = ['silent', 'the server did not answer for it'];

/**
 * Takes a run back: its boards that nobody has edited, then its folders that are empty. `dry` only says so. What the
 * server doesn't answer for stays, and another Undo goes on with it.
 */
export async function undo(
  r: RunRecord,
  send: Send,
  dry: boolean,
  /** What a dry run has said: nothing else is deleted, and nothing more is looked for. */
  said?: readonly UndoStep[],
): Promise<UndoStep[]> {
  const out: UndoStep[] = [];
  const gone = new Set<string>();
  if (said === undefined) await findLost(r, send);
  /** The connection is lost: the rest isn't asked for one by one. */
  let lost = false;
  const take = async (
    what: UndoStep['what'],
    x: MadeBoard | MadeFolder,
    go: () => Promise<UndoStep>,
  ): Promise<UndoStep> => {
    const before = said?.find((s) => s.what === what && s.uid === x.uid);
    if (said !== undefined && before?.action !== 'delete')
      return before ?? step(what, x, 'keep', SILENT);
    if (lost) return step(what, x, 'keep', SILENT);
    try {
      return unsure(await go(), x.unsure === true);
    } catch (e) {
      if (!(e instanceof ServerError)) {
        // Before anything is deleted there is nothing to tell but that.
        if (dry) throw e;
        lost = true;
      }
      return step(what, x, 'keep', SILENT);
    }
  };
  const places = new Set(r.folders.map((f) => f.uid));
  for (const b of r.created) {
    // The run's own replace of its board is no change by somebody else.
    const replaced = r.replaced.filter((x) => x.uid === b.uid).map((x) => x.version);
    const made = Math.max(b.version ?? 1, ...replaced);
    const s = await take('board', b, () => undoBoard(b, made, places, send, dry));
    if (s.action !== 'keep') gone.add(b.uid);
    out.push(s);
  }
  for (const b of r.replaced) {
    if (!r.created.some((c) => c.uid === b.uid)) {
      out.push(
        step('board', b, 'keep', [
          'replaced',
          'the run only replaced it; its earlier version is kept',
        ]),
      );
    }
  }
  // The folders were made from the top down.
  const left = new Set<string>();
  for (const f of [...r.folders].reverse()) {
    const s = await take('folder', f, () => undoFolder(f, send, dry, gone, left));
    if (s.action !== 'keep') left.add(f.uid);
    out.push(s);
  }
  return out;
}

/** A step for something that is only known by its name and its content, not by an answer. */
const unsure = (s: UndoStep, pending: boolean): UndoStep =>
  pending && s.action === 'delete'
    ? { ...s, code: 'unsure', why: 'may be of this run: its answer never came' }
    : s;

/** What a request without an answer has made after all. */
async function pendingOf(
  p: Pending,
  r: RunRecord,
  send: Send,
): Promise<Pick<RunRecord, 'folders'> & { readonly boards: RunRecord['created'] }> {
  if (p.what === 'board') {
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
        found.length === 1
          ? found.map(({ uid, key, title, folder }) => ({
              uid,
              key,
              title,
              folder,
              version: 1,
              unsure: true,
            }))
          : [],
      folders: [],
    };
  }
  const tree = expect(await send('GET', '/board-tree'), 200);
  const found = list(tree, 'folders').filter(
    (f) =>
      text(f, 'title') === p.title &&
      text(f, 'parent') === p.parent &&
      !r.folders.some((x) => x.uid === text(f, 'uid')),
  );
  return {
    boards: [],
    folders: found.map((f) => ({
      uid: text(f, 'uid'),
      title: p.title,
      parent: p.parent,
      unsure: true,
    })),
  };
}

async function undoBoard(
  b: MadeBoard,
  made: number,
  /** The folders that the run made. */
  places: ReadonlySet<string>,
  send: Send,
  dry: boolean,
): Promise<UndoStep> {
  const say = (action: UndoStep['action'], reason?: Reason): UndoStep =>
    step('board', b, action, reason);
  const head = await send('GET', `/boards/${b.uid}`);
  if (head.status === 404) return say('gone');
  if (head.status !== 200) return say('keep', ['refused', refusal(head)]);
  // Its place too: a move changes no version.
  const now = (await lookup(send, [b.key])).find((k) => k.uid === b.uid);
  if (now?.edited !== false || number(head.body, 'version') !== made)
    return say('keep', ['changed', CHANGED]);
  if (b.folder === undefined && !places.has(now.folder))
    return say('keep', [
      'place',
      'its run file is an older one, and does not say where it was made',
    ]);
  if (b.folder !== undefined && b.folder !== now.folder) return say('keep', ['changed', CHANGED]);
  const rule = await ruled(send, 'board', b.uid);
  if (rule !== null) return say('keep', rule);
  if (dry) return say('delete');
  const a = await send('DELETE', `/boards/${b.uid}`, undefined, version(text(head.body, 'etag')));
  if (a.status === 204) return say('delete');
  if (a.status === 404) return say('gone');
  return say('keep', a.status === 409 ? ['changed', 'changed just now'] : ['refused', refusal(a)]);
}

async function undoFolder(
  f: MadeFolder,
  send: Send,
  dry: boolean,
  boards: ReadonlySet<string>,
  folders: ReadonlySet<string>,
): Promise<UndoStep> {
  const say = (action: UndoStep['action'], reason?: Reason): UndoStep =>
    step('folder', f, action, reason);
  const tree = expect(await send('GET', '/board-tree'), 200);
  const now = list(tree, 'folders').find((x) => text(x, 'uid') === f.uid);
  if (now === undefined) return say('gone');
  if (
    text(now, 'title') !== f.title ||
    (f.parent !== undefined && text(now, 'parent') !== f.parent)
  )
    return say('keep', ['changed', 'renamed or moved since its import']);
  if (own(tree, 'truncated') !== false)
    return say('keep', ['unread', 'the server does not list all boards']);
  // A dry run counts what it would have deleted as gone.
  const held =
    list(tree, 'boards').some((b) => text(b, 'folder') === f.uid && !boards.has(text(b, 'uid'))) ||
    list(tree, 'folders').some((x) => text(x, 'parent') === f.uid && !folders.has(text(x, 'uid')));
  if (held) return say('keep', ['filled', 'it is not empty']);
  const rule = await ruled(send, 'folder', f.uid);
  if (rule !== null) return say('keep', rule);
  if (dry) return say('delete');
  const a = await send('DELETE', `/folders/${f.uid}`);
  return a.status === 200 ? say('delete') : say('keep', ['refused', refusal(a)]);
}

function readPending(p: unknown): Pending | null {
  if (text(p, 'what') === 'board')
    return {
      what: 'board',
      key: text(p, 'key'),
      hash: text(p, 'hash'),
      title: text(p, 'title'),
      folder: text(p, 'folder'),
      known: list(p, 'known').filter((x): x is string => typeof x === 'string'),
    };
  return text(p, 'what') === 'folder'
    ? { what: 'folder', title: text(p, 'title'), parent: text(p, 'parent') }
    : null;
}

/** A run file as read back; null when it isn't one. */
export function readRun(v: unknown): RunRecord | null {
  if (!isRec(v) || own(v, 'format') !== 1 || text(v, 'server') === '') return null;
  const uid = (x: unknown): boolean => /^[a-z0-9-]{1,40}$/.test(text(x, 'uid'));
  const of = (k: string): unknown[] => list(v, k).filter(uid);
  const pending = readPending(own(v, 'pending'));
  const lost = list(v, 'lost').flatMap((p) => readPending(p) ?? []);
  return {
    ...(pending === null ? {} : { pending }),
    ...(lost.length === 0 ? {} : { lost }),
    format: 1,
    server: text(v, 'server'),
    run: text(v, 'run'),
    created: of('created').map((x): MadeBoard => {
      const made = number(x, 'version');
      return {
        uid: text(x, 'uid'),
        key: text(x, 'key'),
        title: text(x, 'title'),
        ...(text(x, 'folder') === '' ? {} : { folder: text(x, 'folder') }),
        ...(made === null ? {} : { version: made }),
        ...(own(x, 'unsure') === true ? { unsure: true } : {}),
        ...(text(x, 'hash') === '' ? {} : { hash: text(x, 'hash') }),
      };
    }),
    replaced: of('replaced').map((x) => ({
      uid: text(x, 'uid'),
      version: number(x, 'version') ?? 0,
      title: text(x, 'title'),
    })),
    folders: of('folders').map((x): MadeFolder => ({
      uid: text(x, 'uid'),
      title: text(x, 'title'),
      ...(text(x, 'parent') === '' ? {} : { parent: text(x, 'parent') }),
      ...(own(x, 'unsure') === true ? { unsure: true } : {}),
    })),
  };
}
