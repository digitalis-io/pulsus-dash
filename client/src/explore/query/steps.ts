/**
 * The queries that ran on a query page, as Undo and Redo go through them (T09 §4.10). It knows at once what it is at, not
 * only when the address has followed, so presses in one go are steps too. The browser's Back and Forward are its own: where
 * they lead to the query before or after, that is a step back or on, any other query a new one.
 */

/** Steps kept of a visit. */
const MOST = 200;

interface Step {
  readonly text: string;
  /** What the page's address had beside the query, as it was last seen with it. */
  beside?: string;
}

export class Steps {
  #all: Step[];
  #at = 0;
  /** Runs of this page that the address hasn't shown yet. */
  #sent: string[] = [];
  readonly #listeners = new Set<() => void>();

  constructor(text: string) {
    this.#all = [{ text }];
  }

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };

  /** The query that runs, or is about to. */
  get now(): string {
    return this.#all[this.#at]?.text ?? '';
  }

  get canUndo(): boolean {
    return this.#at > 0;
  }

  /** What was noted with the query; undefined when its address was never seen. */
  get beside(): string | undefined {
    return this.#all[this.#at]?.beside;
  }

  note(beside: string): void {
    const step = this.#all[this.#at];
    if (step !== undefined) step.beside = beside;
  }

  /** A new query; false when it is the one that runs already. */
  run(text: string): boolean {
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
  arrived(text: string): boolean {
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
  went(text: string): boolean {
    this.#sent = [text];
    if (text === this.now) return false;
    this.#follow(text);
    return true;
  }

  #move(by: number): string | null {
    const text = this.#all[this.#at + by]?.text;
    if (text === undefined) return null;
    this.#sent.push(text);
    this.#go(this.#at + by);
    return text;
  }

  #follow(text: string): void {
    if (text === this.#all[this.#at - 1]?.text) this.#go(this.#at - 1);
    else if (text === this.#all[this.#at + 1]?.text) this.#go(this.#at + 1);
    else this.#push(text);
  }

  #push(text: string): void {
    this.#all = [...this.#all.slice(0, this.#at + 1), { text }].slice(-MOST);
    this.#go(this.#all.length - 1);
  }

  #go(to: number): void {
    this.#at = to;
    for (const l of [...this.#listeners]) l();
  }
}
