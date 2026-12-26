/**
 * The stub's board folders (#877): the rules of the server's folder service
 * (`docs/server/boards-api.md`), held to it by the shared cases of `api/fixtures/folders/cases.json`
 * (`unit:stub-folder-parity`). In memory for the page's lifetime, as the stub's boards.
 */
import {
  ApiError,
  ROOT_FOLDER,
  type BoardTree,
  type Folder,
  type FolderChange,
  type FolderDeleted,
} from '../types';

const DEPTH_MAX = 5;
const FOLDERS_MAX = 500;
const TREE_BOARDS_MAX = 2000;
const TITLE_MAX = 100;

export interface StubFolderSeed {
  readonly folders: readonly Folder[];
  /** Board uid → folder uid. */
  readonly boards: Readonly<Record<string, string>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The seed of the `pulsus-dash.stub.folders` hook; anything of another shape is no folder. */
export function readStubFolders(v: unknown): StubFolderSeed {
  if (import.meta.env.VITE_API_MODE === 'http' || !isRecord(v)) return { folders: [], boards: {} };
  const list: unknown[] = Array.isArray(v['folders']) ? v['folders'] : [];
  const folders = list
    .filter(isRecord)
    .map((f) => ({ uid: f['uid'], title: f['title'], parent: f['parent'] }))
    .filter((f): f is Folder => Object.values(f).every((x) => typeof x === 'string'));
  const boards = Object.entries(isRecord(v['boards']) ? v['boards'] : {}).filter(
    (e): e is [string, string] => typeof e[1] === 'string',
  );
  return { folders, boards: Object.fromEntries(boards) };
}

function refuse(pointer: string, key: string, clash?: string): never {
  throw new ApiError('invalid', 'request is not valid', {
    fields: [{ pointer, messageKey: key }],
    ...(clash === undefined ? {} : { detail: { hint: { title: clash } } }),
  });
}

function checkTitle(raw: string): string {
  const title = raw.trim();
  if (title === '') refuse('/title', 'folders.title.required');
  if (Array.from(title).length > TITLE_MAX) refuse('/title', 'folders.title.tooLong');
  if (/\p{Cc}/u.test(title)) refuse('/title', 'folders.title.invalid');
  return title;
}

const fold = (s: string): string => s.toLowerCase();

/** By title, ignoring case, then uid: the server's order. */
function byTitle(
  a: { readonly title: string; readonly uid: string },
  b: { readonly title: string; readonly uid: string },
): number {
  const [x, y] = [fold(a.title), fold(b.title)];
  if (x !== y) return x < y ? -1 : 1;
  return a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
}

export class StubFolders {
  private readonly byUid = new Map<string, Folder>();
  private readonly boards = new Map<string, string>();
  private made = 0;

  constructor(seed: StubFolderSeed) {
    for (const f of seed.folders) this.byUid.set(f.uid, f);
    for (const [uid, folder] of Object.entries(seed.boards)) this.boards.set(uid, folder);
  }

  private children(parent: string): Folder[] {
    return [...this.byUid.values()].filter((f) => f.parent === parent);
  }

  private depth(uid: string): number {
    let n = 0;
    for (let f = this.byUid.get(uid); f !== undefined; f = this.byUid.get(f.parent)) n += 1;
    return n;
  }

  private height(uid: string): number {
    return 1 + Math.max(0, ...this.children(uid).map((c) => this.height(c.uid)));
  }

  /** `inner` is `uid` or lies below it. */
  private holds(uid: string, inner: string): boolean {
    for (let f = this.byUid.get(inner); f !== undefined; f = this.byUid.get(f.parent))
      if (f.uid === uid) return true;
    return false;
  }

  private taken(parent: string, title: string, but?: string): boolean {
    return this.children(parent).some((f) => f.uid !== but && fold(f.title) === fold(title));
  }

  private exists(uid: string): boolean {
    return uid === ROOT_FOLDER || this.byUid.has(uid);
  }

  tree(boards: readonly { readonly uid: string; readonly title: string }[]): BoardTree {
    const all = boards
      .map(({ uid, title }) => {
        const folder = this.boards.get(uid) ?? ROOT_FOLDER;
        return { uid, title, folder: this.exists(folder) ? folder : ROOT_FOLDER };
      })
      .sort(byTitle);
    return {
      folders: [...this.byUid.values()]
        .map((f) => ({ ...f, parent: this.exists(f.parent) ? f.parent : ROOT_FOLDER }))
        .sort(byTitle),
      boards: all.slice(0, TREE_BOARDS_MAX),
      truncated: all.length > TREE_BOARDS_MAX,
    };
  }

  create(rawTitle: string, parent: string): Folder {
    const title = checkTitle(rawTitle);
    if (!this.exists(parent)) refuse('/parent', 'folders.parent.unknown');
    if (this.depth(parent) >= DEPTH_MAX) refuse('/parent', 'folders.parent.tooDeep');
    if (this.taken(parent, title)) refuse('/title', 'folders.title.taken');
    if (this.byUid.size >= FOLDERS_MAX) refuse('', 'folders.tooMany');
    let uid;
    do uid = `f-${String(++this.made)}`;
    while (this.byUid.has(uid));
    const f = { uid, title, parent };
    this.byUid.set(uid, f);
    return f;
  }

  update(uid: string, c: FolderChange): Folder {
    if (uid === ROOT_FOLDER) refuse('', 'folders.root');
    if (c.title === undefined && c.parent === undefined) refuse('', 'folders.change.required');
    const asked = c.title === undefined ? undefined : checkTitle(c.title);
    const f = this.byUid.get(uid);
    if (f === undefined) throw new ApiError('notFound', `folder ${uid} not found`);
    const parent = c.parent ?? f.parent;
    const title = asked ?? f.title;
    if (!this.exists(parent)) refuse('/parent', 'folders.parent.unknown');
    if (parent !== f.parent) {
      if (this.holds(uid, parent)) refuse('/parent', 'folders.parent.ownSubtree');
      if (this.depth(parent) + this.height(uid) > DEPTH_MAX)
        refuse('/parent', 'folders.parent.tooDeep');
    }
    if (this.taken(parent, title, uid))
      refuse(asked === undefined ? '/parent' : '/title', 'folders.title.taken');
    const next = { uid, title, parent };
    this.byUid.set(uid, next);
    return next;
  }

  remove(uid: string): FolderDeleted {
    if (uid === ROOT_FOLDER) refuse('', 'folders.root');
    const f = this.byUid.get(uid);
    if (f === undefined) throw new ApiError('notFound', `folder ${uid} not found`);
    const { parent } = f;
    const folders = this.children(uid).sort(byTitle);
    const clash = folders.find((c) => this.taken(parent, c.title, uid));
    if (clash !== undefined) refuse('', 'folders.delete.nameTaken', clash.title);
    this.byUid.delete(uid);
    for (const c of folders) this.byUid.set(c.uid, { ...c, parent });
    const boards = [...this.boards].filter(([, at]) => at === uid);
    for (const [b] of boards) this.place(b, parent);
    return { parent, boards: boards.length, folders: folders.length };
  }

  /** The title of the folder `board` is in. */
  titleOf(board: string): string {
    return this.byUid.get(this.boards.get(board) ?? ROOT_FOLDER)?.title ?? 'Root';
  }

  checkBoardFolder(folder: string): void {
    if (!this.exists(folder)) refuse('/folder', 'boards.folder.unknown');
  }

  place(uid: string, folder: string): void {
    if (folder === ROOT_FOLDER) this.boards.delete(uid);
    else this.boards.set(uid, folder);
  }
}
