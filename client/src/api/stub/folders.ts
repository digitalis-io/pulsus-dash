/**
 * The stub's board folders (#877): the rules of the server's folder service
 * (`docs/server/boards-api.md`), held to it by the shared cases of `api/fixtures/folders/cases.json`
 * (`unit:stub-folder-parity`). In memory for the page's lifetime, as the stub's boards.
 */
import {
  ApiError,
  PERSONAL_FOLDER,
  ROOT_FOLDER,
  type BoardTree,
  type Folder,
  type FolderChange,
  type FolderDeleted,
} from '../types';

import type { StubPlace } from './boardHistory';

const DEPTH_MAX = 5;
const FOLDERS_MAX = 500;
const TREE_BOARDS_MAX = 2000;
const TITLE_MAX = 100;

export interface StubFolderSeed {
  readonly folders: readonly Folder[];
  /** Board uid → folder uid. */
  readonly boards: Readonly<Record<string, string>>;
  /** As once people sign in (#879). */
  readonly private?: boolean;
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
  return { folders, boards: Object.fromEntries(boards), private: v['private'] === true };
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

/** The top level of an area (#879). */
const isArea = (uid: string): boolean => uid === ROOT_FOLDER || uid === PERSONAL_FOLDER;

/**
 * Asks before boards go to the other area: throws the server's 409. `share`: to Shared, where `said` is the number
 * of them the caller agreed to.
 */
export type AskMove = (boards: readonly string[], share: boolean, said?: number) => void;

export class StubFolders {
  private readonly byUid = new Map<string, Folder>();
  private readonly boards = new Map<string, string>();
  private made = 0;
  readonly private: boolean;

  constructor(seed: StubFolderSeed) {
    this.private = seed.private === true;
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
    return isArea(uid) || this.byUid.has(uid);
  }

  /** The folder is Personal, or in it. */
  private inPersonal(uid: string): boolean {
    let at = uid;
    for (let f = this.byUid.get(at); f !== undefined; f = this.byUid.get(at)) at = f.parent;
    return at === PERSONAL_FOLDER;
  }

  /** The board is in Personal. */
  isPersonal(board: string): boolean {
    return this.inPersonal(this.boards.get(board) ?? ROOT_FOLDER);
  }

  tree(boards: readonly { readonly uid: string; readonly title: string }[]): BoardTree {
    const all = boards
      .map(({ uid, title }) => {
        const folder = this.boards.get(uid) ?? ROOT_FOLDER;
        return { uid, title, folder: this.exists(folder) ? folder : ROOT_FOLDER };
      })
      .sort(byTitle);
    // The cut is made in each area.
    const left = { shared: TREE_BOARDS_MAX, personal: TREE_BOARDS_MAX };
    const kept = all.filter((b) => left[this.inPersonal(b.folder) ? 'personal' : 'shared']-- > 0);
    return {
      folders: [...this.byUid.values()]
        .map((f) => ({ ...f, parent: this.exists(f.parent) ? f.parent : ROOT_FOLDER }))
        .sort(byTitle),
      boards: kept,
      truncated: all.length > kept.length,
      private: this.private,
    };
  }

  /** `more` folders fit into the area. */
  private checkRoom(personal: boolean, more: number): void {
    const there = [...this.byUid.keys()].filter((uid) => this.inPersonal(uid) === personal).length;
    if (there + more > FOLDERS_MAX) refuse('', 'folders.tooMany');
  }

  create(rawTitle: string, parent: string, own?: string): Folder {
    const title = checkTitle(rawTitle);
    if (!this.exists(parent)) refuse('/parent', 'folders.parent.unknown');
    if (own !== undefined && this.byUid.has(own))
      throw new ApiError('conflict', 'stub: the uid is taken', {
        detail: { hint: { reason: 'uid_taken', uid: own } },
      });
    if (this.depth(parent) >= DEPTH_MAX) refuse('/parent', 'folders.parent.tooDeep');
    if (this.taken(parent, title)) refuse('/title', 'folders.title.taken');
    this.checkRoom(this.inPersonal(parent), 1);
    let uid = own;
    while (uid === undefined || this.byUid.has(uid)) uid = `f-${String(++this.made)}`;
    const f = { uid, title, parent };
    this.byUid.set(uid, f);
    return f;
  }

  update(uid: string, c: FolderChange, ask: AskMove): Folder {
    if (isArea(uid)) refuse('', 'folders.root');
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
    const [from, to] = [this.inPersonal(uid), this.inPersonal(parent)];
    if (from !== to)
      this.checkRoom(to, [...this.byUid.keys()].filter((x) => this.holds(uid, x)).length);
    if (from !== to && (from || c.confirm !== true))
      ask(
        [...this.boards].filter(([, at]) => this.holds(uid, at)).map(([b]) => b),
        from,
        c.shares,
      );
    const next = { uid, title, parent };
    this.byUid.set(uid, next);
    return next;
  }

  remove(uid: string): FolderDeleted {
    if (isArea(uid)) refuse('', 'folders.root');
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

  /** Where `board` is. The folders of Personal have no names there, as the server keeps none. */
  placeOf(board: string): StubPlace {
    const titles: string[] = [];
    let at = this.boards.get(board) ?? ROOT_FOLDER;
    for (let f = this.byUid.get(at); f !== undefined; f = this.byUid.get(at)) {
      titles.unshift(f.title);
      at = f.parent;
    }
    return at === PERSONAL_FOLDER ? { area: 'personal' } : { area: 'shared', titles };
  }

  /** The titles on the way to a folder; null: it isn't there. */
  wayTo(folder: string): { readonly area: StubPlace['area']; readonly titles: string[] } | null {
    if (!this.exists(folder)) return null;
    const titles: string[] = [];
    let at = folder;
    for (let f = this.byUid.get(at); f !== undefined; f = this.byUid.get(at)) {
      titles.unshift(f.title);
      at = f.parent;
    }
    return { area: at === PERSONAL_FOLDER ? 'personal' : 'shared', titles };
  }

  folderOf(board: string): string {
    return this.boards.get(board) ?? ROOT_FOLDER;
  }

  /** The title of the folder `board` is in. */
  titleOf(board: string): string {
    return this.byUid.get(this.boards.get(board) ?? ROOT_FOLDER)?.title ?? 'Root';
  }

  checkBoardFolder(folder: string): void {
    if (!this.exists(folder)) refuse('/folder', 'boards.folder.unknown');
  }

  move(
    board: string,
    folder: string,
    c: { readonly confirm: boolean; readonly shares?: number },
    ask: AskMove,
  ): void {
    this.checkBoardFolder(folder);
    const from = this.isPersonal(board);
    if (from !== this.inPersonal(folder) && (from || !c.confirm)) ask([board], from, c.shares);
    this.place(board, folder);
  }

  place(uid: string, folder: string): void {
    if (folder === ROOT_FOLDER) this.boards.delete(uid);
    else this.boards.set(uid, folder);
  }
}
