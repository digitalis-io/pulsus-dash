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
} from '../api/types';
import { withTimeout } from '../data/requestTimeout';
import { allPanels, boardReducer, initialState, panelPointer } from './editorState';
import { isNewerBoard } from './newer';
import { canonicalJson, checkBoardSpec } from './spec';

export type NewPanel = Pick<DataPanelSpec, 'title' | 'query' | 'vis'>;

/**
 * `newer`: only a newer version of the page may write the board. `changing`: others saved it twice meanwhile. `invalid`: the
 * panel, or a new board's name. `broken`: something else on the board isn't accepted. `failed`: no answer, or an unknown one.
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

export type SentMemory = Set<string>;
export const sentMemory = (): SentMemory => new Set();

export interface NotAdded {
  readonly ok: false;
  readonly reason: AddRefusal;
  /** What is wrong with the panel, by its place in it. */
  readonly fields: readonly FieldError[];
  /** What is wrong with the rest of the board. */
  readonly own: readonly FieldError[];
  /** `full`: which limit, in the board page's words. */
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
  const isKnown = fields.length > 0 || own.some((f) => f.pointer === '/title');
  return no(isKnown ? 'invalid' : 'broken', { fields, own });
}

/** `spec` with `p` in the first free place; no request. */
export function withPanel(spec: BoardSpec, p: NewPanel): WithPanel {
  if (isNewerBoard(spec)) return no('newer');
  const head = { uid: '', title: '', version: 0, updatedAt: '', updatedBy: '', etag: '', spec };
  const placed = boardReducer(initialState(head), { type: 'addPanel' });
  const panel = placed.selected;
  if (panel === null) return no('full', { text: placed.announce });
  const { draft } = boardReducer(placed, { type: 'updatePanel', id: panel, patch: p });
  const errors = checkBoardSpec(draft);
  return errors.length > 0 ? invalid(draft, panel, errors) : { ok: true, spec: draft, panel };
}

function refusal(e: unknown, spec: BoardSpec, panel: string): NotAdded {
  if (isApiError(e, 'notFound')) return no('gone');
  if (isApiError(e, 'forbidden')) return no('denied');
  if (isApiError(e, 'invalid')) return invalid(spec, panel, e.fields);
  return no('failed');
}

/** For one dialog: it knows what it has sent, so that sending again after a lost answer adds nothing twice. */
export class BoardAdder {
  readonly #api: Pick<Api, 'getBoard' | 'saveBoard' | 'createBoard'>;
  readonly #tenant: string;
  /** The panels sent, by board and id. */
  readonly #sent = new Set<string>();

  constructor(
    api: Pick<Api, 'getBoard' | 'saveBoard' | 'createBoard'>,
    tenant: string,
    readonly sent: SentMemory = sentMemory(),
  ) {
    this.#api = api;
    this.#tenant = tenant;
  }

  async add(uid: string, p: NewPanel): Promise<Added> {
    let head: Board;
    try {
      head = await withTimeout(
        undefined,
        (signal) => this.#api.getBoard(this.#tenant, uid, signal),
        TIMEOUT_MS,
      );
    } catch (e) {
      return isApiError(e, 'notFound') ? no('gone') : no('failed');
    }
    for (let tries = 0; ; tries++) {
      const there = allPanels(head.spec).find((x) => this.#sent.has(keyOf(uid, x.panel)));
      if (there !== undefined) return { ok: true, board: head, panel: there.panel.id };
      const made = withPanel(head.spec, p);
      if (!made.ok) return made;
      const { spec, panel } = made;
      const mine = allPanels(spec).find((x) => x.panel.id === panel);
      if (mine !== undefined) this.#sent.add(keyOf(uid, mine.panel));
      const { etag } = head;
      try {
        const { board } = await withTimeout(
          undefined,
          () => this.#api.saveBoard(this.#tenant, uid, etag, spec),
          TIMEOUT_MS,
        );
        return { ok: true, board, panel };
      } catch (e) {
        if (!(e instanceof BoardConflictError)) return refusal(e, spec, panel);
        if (tries > 0) return no('changing');
        head = e.current;
      }
    }
  }

  /** A new board in `folder` with the panel on it. */
  async create(title: string, folder: string, p: NewPanel): Promise<Added> {
    const made = withPanel({ title, panels: [], sections: [] }, p);
    if (!made.ok) return made;
    const { spec, panel } = made;
    try {
      const board = await withTimeout(
        undefined,
        () => this.#api.createBoard(this.#tenant, spec, folder),
        TIMEOUT_MS,
      );
      return { ok: true, board, panel };
    } catch (e) {
      return refusal(e, spec, panel);
    }
  }
}

const keyOf = (uid: string, panel: unknown): string => `${uid} ${canonicalJson(panel)}`;
