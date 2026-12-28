/**
 * The command `npm run import-boards` (#888 §4.7, SRF-025): what it is asked, what it does and what it says. The
 * files, the network and the terminal are its caller's (`scripts/import-boards.ts`).
 */
import { noteText, readMessages } from '../i18n/messages.import';
import { answersFor, jobsOf, timeOf, type Job, type SourceFile } from './jobs';
import { isRec, own, shown, text } from './json';
import { readSource } from './read';
import type { Note } from './report';
import {
  asker,
  importAll,
  MAX_FILES,
  MAX_TOTAL_BYTES,
  readRun,
  RecordError,
  refusal,
  sender,
  undo,
  type Send,
  type Outcome,
  type RunRecord,
  type UndoStep,
} from './run';

const USAGE = `npm run import-boards -- <files or directories…> [--server URL] [--folder UID|root|personal]
    [--no-folders] [--import] [--replace | --again] [--out DIR] [--json] [--token-file FILE]
npm run import-boards -- --undo RUN.json [--yes] [--token-file FILE]`;

export interface Args {
  readonly paths: readonly string[];
  readonly server: string | null;
  readonly folder: string;
  readonly folders: boolean;
  readonly write: boolean;
  readonly mode: 'new' | 'replace' | 'again';
  readonly out: string | null;
  readonly json: boolean;
  readonly undo: string | null;
  readonly yes: boolean;
  /** The file with the access token; the token itself is never an argument. */
  readonly tokenFile: string | null;
}

/** The arguments, or what is wrong with them. */
export function parseArgs(argv: readonly string[]): Args | string {
  const a = {
    paths: [] as string[],
    server: null as string | null,
    folder: 'root',
    folders: true,
    write: false,
    mode: 'new' as Args['mode'],
    out: null as string | null,
    json: false,
    undo: null as string | null,
    yes: false,
    tokenFile: null as string | null,
  };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i] ?? '';
    const value = (): string | null => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return null;
      i++;
      return v;
    };
    if (!x.startsWith('--')) a.paths.push(x);
    else if (['--server', '--folder', '--out', '--undo', '--token-file'].includes(x)) {
      const v = value();
      if (v === null) return `${x} needs a value`;
      if (x === '--server') a.server = v;
      else if (x === '--folder') a.folder = v;
      else if (x === '--out') a.out = v;
      else if (x === '--token-file') a.tokenFile = v;
      else a.undo = v;
    } else if (x === '--no-folders') a.folders = false;
    else if (x === '--import') a.write = true;
    else if (x === '--replace' || x === '--again') {
      if (a.mode !== 'new') return '--replace and --again exclude each other';
      a.mode = x === '--replace' ? 'replace' : 'again';
    } else if (x === '--json') a.json = true;
    else if (x === '--yes') a.yes = true;
    else return `unknown argument ${x}`;
  }
  if (a.undo !== null) {
    return a.paths.length > 0 || a.write || a.mode !== 'new'
      ? '--undo takes a run file, --yes and --token-file only'
      : a;
  }
  if (a.paths.length === 0) return 'no files';
  if (a.yes) return '--yes belongs to --undo';
  if (a.write && a.server === null) return '--import needs --server';
  if (a.mode !== 'new' && !a.write)
    return `${a.mode === 'replace' ? '--replace' : '--again'} needs --import`;
  if (!/^[a-z0-9-]{1,40}$/.test(a.folder)) return 'a folder is a uid, root or personal';
  return a;
}

/** What the command does outside itself: `scripts/import-boards.ts` gives it Node's, a test its own. */
export interface World {
  readonly fetch: typeof fetch;
  /** The Cookie header of a session, '' for none. Never printed. */
  readonly cookie: string;
  /** An access token, '' for none. Never printed. */
  readonly token: string;
  readonly print: (line: string) => void;
  readonly now: () => number;
  /** A new id for a run. */
  readonly id: () => string;
  /** The JSON files under paths, in order, with their sizes; it throws for a path that isn't there. */
  readonly files: (paths: readonly string[]) => { readonly path: string; readonly size: number }[];
  readonly read: (path: string) => string;
  /** Writes a file of `dir` (null: the current one), whole or not at all, and answers its path. */
  readonly write: (dir: string | null, name: string, text: string) => string;
  /** Whether git would list a file of the current directory as a new one. */
  readonly tracked: (name: string) => boolean;
}

const TIMEOUT_MS = 60_000;

/** The base address of a server: http or https, no user, no query. */
function baseOf(server: string): string | null {
  try {
    const u = new URL(server);
    if (
      !['http:', 'https:'].includes(u.protocol) ||
      u.username !== '' ||
      u.password !== '' ||
      u.search !== ''
    )
      return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** Who the command is to a server: nobody, a session's cookie, or an access token with the id of its owner, '' while it isn't known. */
type Identity =
  { readonly cookie: string } | { readonly token: string; readonly user: string } | null;

/** The requests of the command: with its time limit, and who it is. */
const sendTo = (base: string, w: World, who: Identity): Send =>
  sender((url, init) => w.fetch(url, init), base, {
    timeoutMs: TIMEOUT_MS,
    headers:
      who === null
        ? {}
        : 'cookie' in who
          ? { Cookie: who.cookie }
          : {
              Authorization: `Bearer ${who.token}`,
              ...(who.user === '' ? {} : { 'X-Pulsus-User': who.user }),
            },
  });

const TOKENS = /(?<![0-9A-Za-z_])pulsus_(?:sa|pat)_[0-9A-Za-z]{49}(?![0-9A-Za-z_])/g;
const ID = /^X-Pulsus-User:[ \t]*([0-9a-f-]{36})[ \t]*\r?$/im;

/** The token of a file or a variable, with the owner's id where it stands beside it, as in the file with headers of the API guide. */
function tokenIn(text: string): { readonly token: string; readonly user: string } | null {
  const [token, ...more] = text.match(TOKENS) ?? [];
  return token === undefined || more.length > 0 ? null : { token, user: ID.exec(text)?.[1] ?? '' };
}

/** Who the command is, or what is wrong with what it was given. */
function identityOf(a: Args, w: World): Identity | string {
  if ([w.cookie !== '', w.token !== '', a.tokenFile !== null].filter(Boolean).length > 1)
    return 'give one of --token-file, PULSUS_DASH_TOKEN and PULSUS_DASH_COOKIE';
  if (w.cookie !== '')
    return HEADER.test(w.cookie)
      ? { cookie: w.cookie }
      : 'PULSUS_DASH_COOKIE holds a character that a cookie can’t have, such as a line break: copy it again in one line';
  const [from, text] =
    a.tokenFile === null
      ? ['PULSUS_DASH_TOKEN', w.token.trim()]
      : ['the token file', w.read(a.tokenFile)];
  if (a.tokenFile === null && text === '') return null;
  const t = tokenIn(text);
  return t === null || (a.tokenFile === null && t.token !== text)
    ? `${from} holds no access token, or more than one`
    : t;
}

/**
 * The first request, and all others with what it told. A token has to be known for one by the server: where a proxy strips it and nobody has to
 * sign in, the command would otherwise write as the local administrator. From then on each request names the token's owner, and is refused
 * where the token gets lost.
 */
async function meet(
  base: string,
  w: World,
  who: Identity,
): Promise<{ send: Send; first: unknown }> {
  const send = sendTo(base, w, who);
  const b = await send('GET', '/bootstrap');
  // With a token the general text, about a browser, is wrong.
  if (who !== null && 'token' in who && text(b.body, 'error', 'hint', 'reason') === 'user_changed')
    throw new Error(
      'the id in the token file is not that of the token’s owner, or the access token did not arrive there; see whether a proxy takes it out',
    );
  if (b.status !== 200) throw new Error(refusal(b));
  if (who === null || 'cookie' in who) return { send, first: b.body };
  const user = text(b.body, 'principal', 'id');
  if (!isRec(own(b.body, 'token')) || user === '')
    throw new Error('the access token did not arrive there; see whether a proxy takes it out');
  return { send: sendTo(base, w, { ...who, user }), first: b.body };
}

const basename = (path: string): string =>
  path.slice(path.replaceAll('\\', '/').lastIndexOf('/') + 1);

const plural = (n: number, one: string): string => `${String(n)} ${n === 1 ? one : `${one}s`}`;

/** What a header may hold: `fetch` refuses anything else with a message that quotes it. */
const HEADER = /^[\x20-\x7e]*$/;

/** `w` with a terminal that no text of a file or server can steer, and that never gets the cookie or a token. */
function guarded(w: World): World {
  const secrets = [w.cookie, ...w.cookie.split(';').map((c) => c.slice(c.indexOf('=') + 1).trim())]
    .filter((s) => s.length >= 4)
    // As it is, and as JSON has it.
    .flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]);
  return {
    ...w,
    print: (s) => {
      const one = shown(s).replace(/[\t\r\n]+/g, ' ');
      const bare = one.replace(/pulsus_(sa|pat)_[0-9A-Za-z]+/g, '[token]');
      w.print(secrets.reduce((x, secret) => x.replaceAll(secret, '[cookie]'), bare));
    },
  };
}

const because = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function main(argv: readonly string[], world: World): Promise<number> {
  const w = guarded(world);
  const a = parseArgs(argv);
  if (typeof a === 'string') {
    w.print(a);
    world.print(USAGE);
    return 2;
  }
  let who: Identity | string;
  try {
    who = identityOf(a, w);
  } catch (e) {
    who = because(e); // the file can't be read
  }
  if (typeof who === 'string') {
    w.print(who);
    return 2;
  }
  try {
    return await (a.undo === null ? importFiles(a, w, who) : undoRun(a, a.undo, w, who));
  } catch (e) {
    w.print(`failed: ${because(e)}`);
    return 1;
  }
}

async function undoRun(a: Args, path: string, w: World, who: Identity): Promise<number> {
  let r: RunRecord | null;
  try {
    r = readRun(JSON.parse(w.read(path)));
  } catch {
    r = null;
  }
  const base = baseOf(a.server ?? r?.server ?? '');
  if (r === null || base === null) {
    w.print(`${path} is not the file of an import run`);
    return 2;
  }
  const send =
    who !== null && 'token' in who ? (await meet(base, w, who)).send : sendTo(base, w, who);
  const steps: UndoStep[] = await undo(r, send, !a.yes);
  const word = { delete: a.yes ? 'deleted' : 'would delete', gone: 'gone already', keep: 'kept' };
  if (a.json) w.print(JSON.stringify(steps));
  else {
    for (const s of steps)
      w.print(
        `${word[s.action]}: ${s.what} ${s.title} (${s.uid})${s.why === undefined ? '' : `: ${s.why}`}`,
      );
    if (!a.yes) w.print('Nothing was deleted. Add --yes to do it.');
  }
  return 0;
}

const noAnswer = (): Promise<null> => Promise.resolve(null);

interface Read1 {
  readonly path: string;
  readonly file: SourceFile;
}

function readAll(a: Args, w: World): { path: string; source: string }[] | string {
  let files: { readonly path: string; readonly size: number }[];
  try {
    files = w.files(a.paths);
  } catch (e) {
    return because(e);
  }
  if (files.length === 0) return 'no JSON files there';
  if (files.length > MAX_FILES) {
    return `${String(files.length)} files; at most ${String(MAX_FILES)} in one run`;
  }
  if (files.reduce((n, f) => n + f.size, 0) > MAX_TOTAL_BYTES) return 'more than 64 MiB in one run';
  return files.map(({ path }) => ({ path, source: w.read(path) }));
}

async function importFiles(a: Args, w: World, who: Identity): Promise<number> {
  const base = a.server === null ? null : baseOf(a.server);
  if (a.server !== null && base === null) {
    w.print('--server must be an http or https address');
    return 2;
  }
  const texts = readAll(a, w);
  if (typeof texts === 'string') {
    w.print(texts);
    return 2;
  }
  const id = w.id();
  const runFile = `import-${id}.json`;
  if (a.write && a.out === null && w.tracked(runFile)) {
    w.print(
      'The run file has the titles of your boards, and git would list it here. Give a directory with --out.',
    );
    return 2;
  }
  let failures = 0;
  const say = (s: string): void => {
    if (!a.json) w.print(s);
  };

  const files: Read1[] = [];
  for (const { path, source } of texts) {
    const r = await readSource(source);
    if (r.ok) files.push({ path, file: r });
    else {
      failures++;
      say(`not read: ${basename(path)}: ${readMessages[r.code]}`);
    }
  }

  let send: Send | null = null;
  let tenant = '';
  if (base !== null) {
    try {
      const met = await meet(base, w, who);
      send = met.send;
      tenant = text(met.first, 'default_tenant');
    } catch (e) {
      w.print(`the server does not answer: ${because(e)}`);
      return 1;
    }
  }
  const jobs: Job[] = [];
  const failedOf = new Map<Job, readonly string[]>();
  for (const { path, file } of files) {
    const ask = send === null ? noAnswer : asker(send, tenant, w.now, timeOf(file));
    const got = await answersFor(file, ask, a.write);
    for (const j of jobsOf(file, basename(path), got.answers)) {
      jobs.push(j);
      if (send !== null) failedOf.set(j, got.failed);
    }
  }

  const used = new Set<string>();
  const total = { exact: 0, approximated: 0, missing: 0, look: 0 };
  for (const j of jobs) {
    const { verdicts: v, look } = j.report;
    total.exact += v.exact;
    total.approximated += v.approximated;
    total.missing += v.missing;
    total.look += look;
    const failed = failedOf.get(j) ?? [];
    say(
      `${j.spec.title} [${j.folder.join(' / ') || 'no folder'}]: ${counts(v, look)}` +
        (failed.length === 0 ? '' : `; not answered: ${failed.join(', ')}`),
    );
    if (a.out === null) continue;
    const stem =
      j.name
        .replace(/\.json$/, '')
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .slice(0, 100) || 'board';
    let name = stem;
    for (let n = 2; used.has(name); n++) name = `${stem}-${String(n)}`;
    used.add(name);
    w.write(a.out, `${name}.board.json`, `${JSON.stringify(j.spec, null, 2)}\n`);
    w.write(a.out, `${name}.report.json`, `${JSON.stringify(j.report, null, 2)}\n`);
  }
  for (const s of grouped(jobs)) say(s);
  say(`${plural(jobs.length, 'board')}: ${counts(total, total.look)}`);

  if (!a.write || send === null || base === null) {
    if (a.json) w.print(JSON.stringify({ boards: jobs.map(summary), failures }));
    else say('Nothing was written to a server. Add --server and --import to import.');
    return failures === 0 ? 0 : 1;
  }

  const record: RunRecord = {
    format: 1,
    server: base,
    run: id,
    created: [],
    replaced: [],
    folders: [],
  };
  let kept = '';
  const save = (r: RunRecord): void => {
    try {
      kept = w.write(a.out, runFile, `${JSON.stringify(r, null, 2)}\n`);
    } catch (e) {
      throw new RecordError(because(e));
    }
  };
  let outcomes: Outcome[];
  try {
    // Before the first write: without it nothing could be taken back.
    save(record);
    outcomes = await importAll(jobs, {
      send,
      folder: a.folder,
      folders: a.folders,
      mode: a.mode,
      record,
      save,
      done: (o) => {
        say(
          `${o.result}: ${o.title}${o.uid === undefined || o.why !== undefined ? '' : ` (${o.uid})`}${o.why === undefined ? '' : `: ${o.why}`}`,
        );
      },
    });
  } catch (e) {
    if (!(e instanceof RecordError)) throw e;
    w.print(`stopped: the run file can’t be written (${because(e)}).`);
    const made = [...record.created, ...record.replaced, ...record.folders];
    w.print(made.length === 0 ? 'Nothing was made.' : 'This run has made:');
    for (const x of made) w.print(`  ${x.title} (${x.uid})`);
    if (kept !== '')
      w.print(`To take it back: npm run import-boards -- --undo ${JSON.stringify(kept)}`);
    return 1;
  }
  failures += outcomes.filter((o) => o.result === 'failed').length;
  if (a.json) {
    w.print(
      JSON.stringify({
        outcomes: outcomes.map(({ job, ...o }) => ({ ...o, ...summary(job) })),
        failures,
        run: kept === '' ? null : kept,
      }),
    );
  } else {
    const n = (r: Outcome['result']): number => outcomes.filter((o) => o.result === r).length;
    say(
      (['created', 'replaced', 'unchanged', 'skipped', 'left', 'failed'] as const)
        .filter((r) => n(r) > 0)
        .map((r) => `${String(n(r))} ${r}`)
        .join(', '),
    );
    if (kept !== '')
      say(`To take it back: npm run import-boards -- --undo ${JSON.stringify(kept)}`);
  }
  return failures === 0 ? 0 : 1;
}

function counts(v: { exact: number; approximated: number; missing: number }, look: number): string {
  const lost = look === 0 ? '' : ` (${String(look)} with a lost detail)`;
  return `${String(v.exact)} exact${lost}, ${String(v.approximated)} approximated, ${String(v.missing)} missing`;
}

const summary = (j: Job): Record<string, unknown> => ({
  title: j.spec.title,
  file: j.name,
  key: j.key,
  verdicts: j.report.verdicts,
  look: j.report.look,
});

const LEVELS = [
  ['missing', 'Without an equivalent'],
  ['approximated', 'A number, a state or a selection may differ'],
  ['look', 'A detail is not drawn'],
] as const;

/** The notes of all boards by code, each with how many panels it is about: the worst first. */
function grouped(jobs: readonly Job[]): string[] {
  const out: string[] = [];
  for (const [level, title] of LEVELS) {
    const seen = new Map<string, { n: number; text: string }>();
    const add = (n: Note, by: number): void => {
      if (n.level !== level || n.code === 'variable') return;
      const have = seen.get(n.code) ?? { n: 0, text: noteText(n) };
      seen.set(n.code, { ...have, n: have.n + by });
    };
    for (const { report: r } of jobs) {
      for (const p of r.panels)
        for (const code of new Map(p.notes.map((n) => [n.code, n])).values()) add(code, 1);
      for (const v of r.variables) for (const n of v.notes) add(n, v.panels);
      for (const n of r.board) add(n, 1);
    }
    if (seen.size === 0) continue;
    out.push(`${title}:`);
    for (const x of [...seen.values()].sort((a, b) => b.n - a.n))
      out.push(`  ${String(x.n)} × for example: ${x.text}`);
  }
  return out;
}
