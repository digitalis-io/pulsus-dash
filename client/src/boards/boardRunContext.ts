/**
 * The board run context (plan #64 §3.4, A.14): what every panel of one board shares. Its default,
 * outside a board, has no variables, keeps no widths, sees every panel and is time-ready. This
 * module has no run-time imports, so the hooks that read it and the provider that fills it do not
 * import each other.
 */
import { createContext } from 'react';
import type { VarValue } from '../api/types';
import type { WidthStore } from './panelWidths';
import type { Selection } from './resolveVariables';
import type { PatternProblem } from './textValue';
import type { VisibilityTracker } from './visibility';

/** What a panel reads of a variable's state (`VarState`): what blocks it, and what a title shows. */
export interface ShownState {
  readonly kind: string;
  readonly selection?: Selection;
  /** The variable it waits for. */
  readonly on?: string;
  /** All of `on` is too long a list for its query. */
  readonly tooLong?: true;
  /** Its kind is one that only a newer version of the page knows. */
  readonly newer?: true;
  readonly value?: VarValue;
  /** All is too long to send: its value may be used only where that is checked (#888 A3f). */
  readonly wide?: number;
  /** A text variable's text is matched as written, or is a regular expression (spec v46). */
  readonly text?: 'plain' | 'pattern';
  /** Its text isn't a regular expression of its own, so it is not sent. */
  readonly pattern?: PatternProblem;
}

export interface BoardRun {
  /** Each variable's value as a panel sends it (plan #289 §4.4): ready variables only. */
  readonly vars: ReadonlyMap<string, VarValue>;
  /** Each variable's state (`resolveVariables`): what blocks a panel that references it. */
  readonly states: ReadonlyMap<string, ShownState>;
  /** Each variable's chip text (the value, `first +N` or "All"): a Markdown text's values. */
  readonly displayVars: ReadonlyMap<string, string>;
  /** Each defined variable's label ('' falls back to the name). */
  readonly labels: ReadonlyMap<string, string>;
  readonly widths: WidthStore;
  readonly visibility: VisibilityTracker;
  /** §4.6: false until the board's time is initialised. */
  readonly timeReady: boolean;
  /** Which panels have a request in flight (`heldTime.ts`, refresh churn). */
  readonly busy: BusyPanels;
}

/** Which panels have a request in flight, as an external store per panel id. */
export interface BusyPanels {
  busy(id: string): boolean;
  subscribe(id: string, cb: () => void): () => void;
  /** A request outside TanStack (a log stream page) of `owner` in panel `id` is in flight or not. */
  report(id: string, owner: string, inFlight: boolean): void;
}

/** Outside a board: no panel is busy, so a panel's time is always the board's. */
export const NEVER_BUSY: BusyPanels = Object.freeze({
  busy: () => false,
  subscribe: () => () => undefined,
  report: () => undefined,
});

/** Every target visible at once: no IntersectionObserver. */
export const ALWAYS_VISIBLE_TRACKER: VisibilityTracker = Object.freeze({
  observe(_el: Element, cb: (visible: boolean) => void) {
    cb(true);
    return () => undefined;
  },
  disconnect: () => undefined,
});

/** Keeps nothing: outside a board no panel shares its width. */
const NO_WIDTHS: WidthStore = Object.freeze({
  get: () => null,
  set: () => undefined,
  retain: () => undefined,
  subscribe: () => () => undefined,
});

export const BoardRunContext = createContext<BoardRun>({
  vars: new Map(),
  states: new Map(),
  displayVars: new Map(),
  labels: new Map(),
  widths: NO_WIDTHS,
  visibility: ALWAYS_VISIBLE_TRACKER,
  timeReady: true,
  busy: NEVER_BUSY,
});
