/**
 * Puts a panel on a board from outside it (SRF-082): the board is read as it stands on the server, changed as its own page
 * changes it (`boardReducer`) and saved by the same route with the etag that was read, so nothing else on it is touched. When
 * somebody else saved it in between, what they saved takes its place and the panel is put on that, once.
 */
import type { Api } from '../api/Api';
import {
  BoardConflictError,
  isApiError,
  type Board,
  type BoardSpec,
  type DataPanelSpec,
  type FieldError,
  type PanelSpec,
} from '../api/types';
import { withTimeout } from '../data/requestTimeout';
import { allPanels, boardReducer, initialState, panelPointer } from './editorState';
import { isNewerBoard } from './newer';
import { canonicalJson, checkBoardSpec } from './spec';

export type NewPanel = Pick<DataPanelSpec, 'title' | 'query' | 'vis'>;

/**
 * `newer`: only a newer version of the page may write the board. `changing`: others saved it twice meanwhile. `invalid`: the
 * panel, or a new board's name or folder. `broken`: something else on the board isn't accepted. `failed`: it was looked for, and
 * isn't there. `unknown`: no answer, nor to the question whether it is there. `maybe`: a new board without an answer that
 * wasn't found, and may still come. `made`: one that was thought lost is there, with another name or in another folder than asked for now.
 */
export type AddRefusal =
  | 'full'
  | 'newer'
  | 'gone'
  | 'denied'
  | 'changing'
  | 'invalid'
  | 'broken'
  | 'failed'
  | 'unknown'
  | 'maybe'
  | 'made';

/** Something sent of which nobody knows yet whether it arrived. */
type Sent = { readonly tenant: string; readonly id: string; readonly panel: NewPanel } & (
  | { readonly uid: string }
  | {
      readonly uid: null;
      readonly title: string;
      readonly folder: string;
      /** The boards there were before. */
      readonly before: ReadonlySet<string>;
    }
);
/** Outlives the dialog: whoever closes it after a lost answer and opens it again doesn't add twice. */
export type SentMemory = Set<Sent>;
export const sentMemory = (): SentMemory => new Set();

export interface NotAdded {
  readonly ok: false;
  readonly reason: AddRefusal;
  /** What is wrong with the panel, by its place in it. */
  readonly fields: readonly FieldError[];
  /** What is wrong with the rest of the board. */
  readonly own: readonly FieldError[];
  /** `full`: which limit, in the board page's words. `made`: the name of the board. */
  readonly text?: string;
}
export type Added = { readonly ok: true; readonly board: Board; readonly panel: string } | NotAdded;
export type WithPanel =
  { readonly ok: true; readonly spec: BoardSpec; readonly panel: string } | NotAdded;

/** The longest a request is waited for. */
const TIMEOUT_MS = 30_000;

const no = (reason: AddRefusal, more: Partial<NotAdded> = {}): NotAdded => ({
  ok: false,
  reason,
  fields: [],
  own: [],
  ...more,
});

/** The errors of a spec, those of `panel` apart. */
function invalid(spec: BoardSpec, panel: string, errors: readonly FieldError[]): NotAdded {
  const at = allPanels(spec).find((x) => x.panel.id === panel);
  const prefix = at === undefined ? '' : `${panelPointer(at.grid, at.index)}/`;
  const isOf = (f: FieldError) => prefix !== '' && f.pointer.startsWith(prefix);
  const fields = errors
    .filter(isOf)
    .map((f) => ({ ...f, pointer: f.pointer.slice(prefix.length - 1) }));
  const own = errors.filter((f) => !isOf(f));
  const isKnown =
    fields.length > 0 || own.some((f) => f.pointer === '/title' || f.pointer === '/folder');
  return no(isKnown ? 'invalid' : 'broken', { fields, own });
}

/** `spec` with `p` in the first free place, or in that of its panel `there`; no request. */
export function withPanel(spec: BoardSpec, p: NewPanel, there?: string): WithPanel {
  if (isNewerBoard(spec)) return no('newer');
  const head = { uid: '', title: '', version: 0, updatedAt: '', updatedBy: '', etag: '', spec };
  const placed = boardReducer(
    initialState(head),
    there === undefined ? { type: 'addPanel' } : { type: 'select', id: there },
  );
  const panel = placed.selected;
  if (panel === null) return no('full', { text: placed.announce });
  const { draft } = boardReducer(placed, { type: 'updatePanel', id: panel, patch: p });
  const errors = checkBoardSpec(draft);
  return errors.length > 0 ? invalid(draft, panel, errors) : { ok: true, spec: draft, panel };
}

/** What the server has said no to; null: it hasn't said, so it may have done it. */
function refusal(e: unknown, spec: BoardSpec, panel: string): NotAdded | null {
  if (isApiError(e, 'notFound')) return no('gone');
  if (isApiError(e, 'forbidden')) return no('denied');
  if (isApiError(e, 'invalid')) return invalid(spec, panel, e.fields);
  return null;
}

/** The same panel, whatever its title and wherever it was moved to. */
const isSame = (a: Pick<PanelSpec, 'query' | 'vis'>, b: NewPanel): boolean =>
  canonicalJson([a.query, a.vis]) === canonicalJson([b.query, b.vis]);

type Boards = Pick<Api, 'getBoard' | 'saveBoard' | 'createBoard' | 'getBoardTree'>;

/**
 * Adds a panel, and says what is so: when the answer to a save is lost it looks whether the panel is there. What it can't find
 * out it remembers (`SentMemory`) and looks for again before it sends anything more.
 */
export class BoardAdder {
  readonly #api: Boards;
  readonly #tenant: string;
  readonly #sent: SentMemory;

  constructor(api: Boards, tenant: string, sent: SentMemory) {
    this.#api = api;
    this.#tenant = tenant;
    this.#sent = sent;
  }

  #read(uid: string): Promise<Board> {
    return withTimeout(
      undefined,
      (signal) => this.#api.getBoard(this.#tenant, uid, signal),
      TIMEOUT_MS,
    );
  }

  /** The panel sent earlier that is on the board after all; what came of the others is known by then too. */
  #arrived(head: Board, p: NewPanel): string | null {
    const panels = allPanels(head.spec);
    let mine: string | null = null;
    for (const s of this.#sent) {
      if (s.tenant !== this.#tenant || s.uid !== head.uid) continue;
      const there = panels.some(({ panel }) => panel.id === s.id && isSame(panel, s.panel));
      if (!there) continue;
      this.#sent.delete(s);
      if (isSame(s.panel, p)) mine = s.id;
    }
    return mine;
  }

  async add(uid: string, p: NewPanel): Promise<Added> {
    let head: Board;
    try {
      head = await this.#read(uid);
    } catch (e) {
      if (isApiError(e, 'notFound')) return no('gone');
      return no(isApiError(e, 'forbidden') ? 'denied' : 'failed');
    }
    return this.#put(head, p, this.#arrived(head, p));
  }

  /** Puts `p` on the board as it was read, or, with `there`, gives the panel that is there the title of `p`. */
  async #put(first: Board, p: NewPanel, there: string | null): Promise<Added> {
    let head = first;
    let old = there;
    for (let tries = 0; ; tries++) {
      const known = allPanels(head.spec).find((x) => x.panel.id === old)?.panel;
      if (known !== undefined && known.title === p.title)
        return { ok: true, board: head, panel: known.id };
      const made = withPanel(head.spec, p, known?.id);
      if (!made.ok) return made;
      const { spec, panel } = made;
      const { uid, etag } = head;
      const sent: Sent = { tenant: this.#tenant, uid, id: panel, panel: p };
      this.#sent.add(sent);
      // A panel that is there is remembered until it is as it was asked for.
      const forget = () => known === undefined && this.#sent.delete(sent);
      try {
        const { board } = await withTimeout(
          undefined,
          () => this.#api.saveBoard(this.#tenant, uid, etag, spec),
          TIMEOUT_MS,
        );
        this.#sent.delete(sent);
        return { ok: true, board, panel };
      } catch (e) {
        if (e instanceof BoardConflictError) {
          // This one wasn't taken, but an earlier one may have been.
          forget();
          if (tries > 0) return no('changing');
          head = e.current;
          old = this.#arrived(head, p) ?? old;
          continue;
        }
        const said = refusal(e, spec, panel);
        if (said !== null) {
          forget();
          return said;
        }
        return this.#look(uid, sent);
      }
    }
  }

  /** After a save without an answer: whether the panel is there, as it was sent. */
  async #look(uid: string, sent: Sent): Promise<Added> {
    let head: Board;
    try {
      head = await this.#read(uid);
    } catch {
      return no('unknown');
    }
    const { id, panel } = sent;
    const there = allPanels(head.spec).find((x) => x.panel.id === id)?.panel;
    if (there === undefined || !isSame(there, panel) || there.title !== panel.title)
      return no('failed');
    this.#sent.delete(sent);
    return { ok: true, board: head, panel: id };
  }

  /** A new board in `folder` with the panel on it. */
  async create(title: string, folder: string, p: NewPanel): Promise<Added> {
    const made = withPanel({ title, panels: [], sections: [] }, p);
    if (!made.ok) return made;
    const { spec, panel } = made;
    for (const s of this.#sent) {
      if (s.tenant !== this.#tenant || s.uid !== null || !isSame(s.panel, p)) continue;
      const board = await this.#made(s);
      if (board === undefined) return no('maybe');
      if (board === null) continue;
      if (s.title !== title || s.folder !== folder) {
        this.#sent.delete(s);
        return no('made', { text: s.title });
      }
      const r = await this.#put(board, p, s.id);
      if (r.ok) this.#sent.delete(s);
      return r;
    }
    let before: ReadonlySet<string>;
    try {
      before = new Set((await this.#boards()).map((b) => b.uid));
    } catch {
      // Nothing was sent.
      return no('failed');
    }
    const sent: Sent = {
      tenant: this.#tenant,
      uid: null,
      id: panel,
      panel: p,
      title,
      folder,
      before,
    };
    this.#sent.add(sent);
    try {
      const board = await withTimeout(
        undefined,
        () => this.#api.createBoard(this.#tenant, spec, folder),
        TIMEOUT_MS,
      );
      this.#sent.delete(sent);
      return { ok: true, board, panel };
    } catch (e) {
      const said = refusal(e, spec, panel);
      if (said !== null) {
        this.#sent.delete(sent);
        return said;
      }
      const board = await this.#made(sent);
      if (board === undefined || board === null) return no('maybe');
      this.#sent.delete(sent);
      return { ok: true, board, panel };
    }
  }

  async #boards() {
    const { boards } = await withTimeout(
      undefined,
      (signal) => this.#api.getBoardTree(this.#tenant, signal),
      TIMEOUT_MS,
    );
    return boards;
  }

  /** The new board that was sent; null: it isn't there; undefined: nobody can say. */
  async #made(s: Sent & { readonly uid: null }): Promise<Board | null | undefined> {
    try {
      for (const { uid, title } of await this.#boards()) {
        if (title !== s.title || s.before.has(uid)) continue;
        const board = await this.#read(uid);
        const [only, ...more] = allPanels(board.spec);
        if (only === undefined || more.length > 0 || !isSame(only.panel, s.panel)) continue;
        return board;
      }
      return null;
    } catch {
      return undefined;
    }
  }
}
