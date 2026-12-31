/**
 * The queries that ran on a query page, as Undo and Redo go through them (T09 §4.10). It knows at once what it is at, not
 * only when the address has followed, so presses in one go are steps too. The browser's Back and Forward are its own: where
 * they lead to the query before or after, that is a step back or on, any other query a new one.
 */

import type { SavedParam } from '../../state/savedParam';

/** Steps kept of a visit. */
const MOST = 200;

export class Steps {
  #all: string[];
  #at = 0;
  /** Runs of this page that the address hasn't shown yet. */
  #sent: string[] = [];
  readonly #listeners = new Set<() => void>();

  constructor(text: string, _name: SavedParam | null = null) {
    this.#all = [text];
  }

  get name(): SavedParam | null {
    return null;
  }
  give(_name: SavedParam): void {}
  forget(_uid: string): void {}
  became(_uid: string, _sent: string, _got: string): void {}

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };

  /** The query that runs, or is about to. */
  get now(): string {
    return this.#all[this.#at] ?? '';
  }

  get canUndo(): boolean {
    return this.#at > 0;
  }

  /** The step that it is at is another text now, without a new one: no more than how it is drawn has changed. */
  amend(text: string): void {
    this.#all[this.#at] = text;
    this.#sent.push(text);
  }

  /** A new query; false when it is the one that runs already. */
  run(text: string, _name: SavedParam | null = null): boolean {
    if (text === this.now) return false;
    this.#push(text);
    this.#sent.push(text);
    return true;
  }

  /** The query before, or `by` before; null without one. */
  undo(by = 1): string | null {
    return this.#move(-by);
  }

  redo(): string | null {
    return this.#move(1);
  }

  /** The address shows `text` now; true when that came from outside the page, not from its own runs. */
  arrived(text: string, _name: SavedParam | null = null): boolean {
    const own = this.#sent.lastIndexOf(text);
    // Several runs may show as one.
    this.#sent = this.#sent.slice(own + 1);
    if (own >= 0 || text === this.now) return false;
    this.#sent = [];
    this.#follow(text);
    return true;
  }

  /**
   * The browser's Back or Forward has led to an entry with `text`, whether or not that was a run of this page; false when it is
   * the query already. The entry may be drawn later, after more presses: it is no news then.
   */
  went(text: string, _name: SavedParam | null = null): boolean {
    this.#sent = [text];
    if (text === this.now) return false;
    this.#follow(text);
    return true;
  }

  #move(by: number): string | null {
    const text = this.#all[this.#at + by];
    if (text === undefined) return null;
    this.#sent.push(text);
    this.#go(this.#at + by);
    return text;
  }

  #follow(text: string): void {
    if (text === this.#all[this.#at - 1]) this.#go(this.#at - 1);
    else if (text === this.#all[this.#at + 1]) this.#go(this.#at + 1);
    else this.#push(text);
  }

  #push(text: string): void {
    this.#all = [...this.#all.slice(0, this.#at + 1), text].slice(-MOST);
    this.#go(this.#all.length - 1);
  }

  #go(to: number): void {
    this.#at = to;
    for (const l of [...this.#listeners]) l();
  }
}
