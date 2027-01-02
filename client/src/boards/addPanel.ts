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
import { allPanels } from './allPanels';
import { boardReducer, initialState, panelPointer } from './editorState';
import { isNewerBoard } from './newer';
import { canonicalJson, checkBoardSpec } from './spec';

/** With one `query`, or several `queries`. */
export type NewPanel = Pick<DataPanelSpec, 'title' | 'query' | 'queries' | 'vis'>;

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

/** A panel that was sent, and not seen to arrive. */
interface Sent {
  readonly tenant: string;
  /** The board; null: a new one. */
  readonly uid: string | null;
  /** The query and how it is drawn. */
  readonly what: string;
  /** The panel's own, which no other has: by it alone it is known again. Each try has the same. */
  readonly id: string;
  /** Every title it was sent with. */
  readonly titles: Set<string>;
  /** Every name a new board was sent with. */
  readonly names: Set<string>;
}
/** Outlives the dialog: whoever closes it after a lost answer and opens it again doesn't add twice. */
export type SentMemory = Set<Sent>;
export const sentMemory = (): SentMemory => new Set();

/** Not the number after the last one, as on the board's own page: that is what somebody else's panel gets too. */
const ownId = (): string =>
  `q-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')}`;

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

const panelOn = (spec: BoardSpec, id: string): PanelSpec | undefined =>
  allPanels(spec).find((x) => x.panel.id === id)?.panel;

/** `spec` with `p` as its panel `id` in the first free place, or, if it has that, with the title of `p` on it; no request. */
export function withPanel(spec: BoardSpec, p: NewPanel, id = ownId()): WithPanel {
  if (isNewerBoard(spec)) return no('newer');
  const head = { uid: '', title: '', version: 0, updatedAt: '', updatedBy: '', etag: '', spec };
  let state = initialState(head);
  if (panelOn(spec, id) === undefined) {
    state = boardReducer(state, { type: 'addPanel' });
    const { selected, draft: d } = state;
    if (selected === null) return no('full', { text: state.announce });
    const panels = d.panels.map((x) => (x.id === selected ? { ...x, id } : x));
    state = boardReducer(
      { ...state, draft: { ...d, panels } },
      { type: 'updatePanel', id, patch: { query: undefined, ...p } },
    );
  } else state = boardReducer(state, { type: 'updatePanel', id, patch: { title: p.title } });
  const { draft } = state;
  const errors = checkBoardSpec(draft);
  return errors.length > 0 ? invalid(draft, id, errors) : { ok: true, spec: draft, panel: id };
}

/** What the server has said no to; null: it hasn't said, so it may have done it. */
function refusal(e: unknown, spec: BoardSpec, panel: string): NotAdded | null {
  if (isApiError(e, 'notFound')) return no('gone');
  if (isApiError(e, 'forbidden')) return no('denied');
  if (isApiError(e, 'invalid')) return invalid(spec, panel, e.fields);
  return null;
}

type Boards = Pick<Api, 'getBoard' | 'saveBoard' | 'createBoard' | 'getBoardTree'>;

/**
 * Adds a panel, and says what is so: when the answer to a save is lost it looks whether the panel is there. What it sends it
 * remembers (`SentMemory`) until it is known to be there, and looks for it before it sends the same again.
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

  /** The earlier tries of the same, whatever its title was, or a new one. */
  #triesOf(uid: string | null, p: NewPanel): Sent {
    const what = canonicalJson([p.query ?? p.queries, p.vis]);
    for (const s of this.#sent)
      if (s.tenant === this.#tenant && s.uid === uid && s.what === what) return s;
    const id = ownId();
    const s = {
      tenant: this.#tenant,
      uid,
      what,
      id,
      titles: new Set<string>(),
      names: new Set<string>(),
    };
    this.#sent.add(s);
    return s;
  }

  /** After a save nothing that was sent to the board before can arrive any more: its etag is old. */
  #saved(uid: string): void {
    for (const s of this.#sent)
      if (s.tenant === this.#tenant && s.uid === uid) this.#sent.delete(s);
  }

  async add(uid: string, p: NewPanel): Promise<Added> {
    let head: Board;
    try {
      head = await this.#read(uid);
    } catch (e) {
      if (isApiError(e, 'notFound')) return no('gone');
      return no(isApiError(e, 'forbidden') ? 'denied' : 'failed');
    }
    return this.#put(head, p, this.#triesOf(uid, p));
  }

  /** The panel is on the board, with the title of `p` or one that somebody gave it there. */
  #arrived(board: Board, p: NewPanel, sent: Sent): Added | null {
    const there = panelOn(board.spec, sent.id);
    if (there === undefined || (there.title !== p.title && sent.titles.has(there.title)))
      return null;
    this.#sent.delete(sent);
    return { ok: true, board, panel: sent.id };
  }

  /** Puts `p` on the board as it was read, or gives the panel of an earlier try its title. */
  async #put(first: Board, p: NewPanel, sent: Sent): Promise<Added> {
    let head = first;
    for (let tries = 0; ; tries++) {
      const arrived = this.#arrived(head, p, sent);
      if (arrived !== null) return arrived;
      const made = withPanel(head.spec, p, sent.id);
      if (!made.ok) return made;
      const { spec, panel } = made;
      const { uid, etag } = head;
      sent.titles.add(p.title);
      try {
        const { board } = await withTimeout(
          undefined,
          () => this.#api.saveBoard(this.#tenant, uid, etag, spec),
          TIMEOUT_MS,
        );
        this.#sent.delete(sent);
        this.#saved(uid);
        return { ok: true, board, panel };
      } catch (e) {
        if (e instanceof BoardConflictError) {
          if (tries > 0) return no('changing');
          head = e.current;
          continue;
        }
        return refusal(e, spec, panel) ?? this.#look(uid, p, sent);
      }
    }
  }

  /** After a save without an answer: whether the panel is there. */
  async #look(uid: string, p: NewPanel, sent: Sent): Promise<Added> {
    try {
      return this.#arrived(await this.#read(uid), p, sent) ?? no('failed');
    } catch {
      return no('unknown');
    }
  }

  /** A new board in `folder` with the panel on it. */
  async create(title: string, folder: string, p: NewPanel): Promise<Added> {
    const sent = this.#triesOf(null, p);
    const made = withPanel({ title, panels: [], sections: [] }, p, sent.id);
    if (!made.ok) return made;
    const { spec, panel } = made;
    const isFirst = sent.names.size === 0;
    const before = isFirst ? null : await this.#made(title, folder, p, sent);
    if (before !== null) return before;
    sent.titles.add(p.title);
    sent.names.add(title);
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
      if (said === null) return (await this.#made(title, folder, p, sent)) ?? no('maybe');
      if (isFirst) this.#sent.delete(sent);
      return said;
    }
  }

  /** What became of the new board that was sent; null: it isn't there. */
  async #made(title: string, folder: string, p: NewPanel, sent: Sent): Promise<Added | null> {
    let board: Board | undefined;
    let at = '';
    try {
      const { boards } = await withTimeout(
        undefined,
        (signal) => this.#api.getBoardTree(this.#tenant, signal),
        TIMEOUT_MS,
      );
      for (const b of boards) {
        if (!sent.names.has(b.title)) continue;
        const read = await this.#read(b.uid);
        if (panelOn(read.spec, sent.id) === undefined) continue;
        board = read;
        at = b.folder;
        break;
      }
    } catch {
      return no('maybe');
    }
    if (board === undefined) return null;
    if (board.title === title && at === folder) return this.#put(board, p, sent);
    this.#sent.delete(sent);
    return no('made', { text: board.title });
  }
}
