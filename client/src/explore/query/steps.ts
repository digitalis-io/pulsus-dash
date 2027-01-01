/**
 * The queries that ran on a query page, as Undo and Redo go through them (T09 §4.10). It knows at once what it is at, not
 * only when the address has followed, so presses in one go are steps too. The browser's Back and Forward are its own: where
 * they lead to the query before or after, that is a step back or on, any other query a new one.
 *
 * Each step also has the name of the saved query that it is of (T09-022): else *Save changes* after an Undo would write one
 * query over another.
 */
import type { SavedParam } from '../../state/savedParam';
import { States } from '../saved/states';

/** Steps kept of a visit. */
const MOST = 200;

/** `name`: with the state of the saved query that the text came from. Null: it is of none. */
interface Step {
  readonly text: string;
  readonly name: SavedParam | null;
  /** The page filled it in by itself, and nobody has touched it since. */
  readonly isFilled?: boolean;
}

const isSame = (a: Step | undefined, b: Step): boolean =>
  a !== undefined && a.text === b.text && a.name?.uid === b.name?.uid;

export class Steps {
  #all: Step[];
  #at = 0;
  /** Runs of this page that the address hasn't shown yet, as they were written into it. */
  #sent: Step[] = [];
  /** What one's own changes have made of a state, also those of a visit before. */
  readonly #states: States;
  readonly #listeners = new Set<() => void>();
  #turns = 0;

  constructor(text: string, name: SavedParam | null = null, states = new States()) {
    this.#states = states;
    this.#all = [{ text, name }];
  }

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };

  get #here(): Step {
    return this.#all[this.#at] ?? { text: '', name: null };
  }

  /** The query that runs, or is about to. */
  get now(): string {
    return this.#here.text;
  }

  /**
   * The saved query that it is of, with the state that a change of it must be sent with: that which was opened, or what
   * one's own changes have made of that. Never one that was only read later, which may be somebody else's.
   */
  get name(): SavedParam | null {
    const { name } = this.#here;
    if (name?.etag == null) return name;
    return { uid: name.uid, etag: this.#states.latest(name.uid, name.etag) };
  }

  /** Which of them it is at, for as long as none is new. */
  get at(): number {
    return this.#at;
  }

  get isFilled(): boolean {
    return this.#here.isFilled === true;
  }

  /** How often another query came than one that goes on from the one before: from outside the page, or as the page says by `turn`. */
  get turns(): number {
    return this.#turns;
  }

  turn(): void {
    this.#turns++;
  }

  get canUndo(): boolean {
    return this.#at > 0;
  }

  /** The step that it is at is another text now, without a new one: no more than how it is drawn has changed. */
  amend(text: string, isFilled = false): void {
    this.#put({ text, name: this.#here.name, ...(isFilled ? { isFilled } : {}) });
  }

  /** The step that it is at is of `name` now, without a new one. */
  give(name: SavedParam): void {
    this.#put({ text: this.now, name });
  }

  /** No step is of `uid` any more; true when the one that it is at was. */
  forget(uid: string): boolean {
    const was = this.#here;
    this.#all = this.#all.map((s) => (s.name?.uid === uid ? { ...s, name: null } : s));
    if (this.#here === was) return false;
    this.#send();
    return true;
  }

  /** A change of `uid` that was sent with the state `sent` has made `got` of it. */
  became(uid: string, sent: string, got: string): void {
    this.#states.became(uid, sent, got);
  }

  /** A new query, of the saved one before unless told otherwise; false when it is the one that runs already. */
  run(text: string, name: SavedParam | null = this.#here.name): boolean {
    const step = { text, name };
    if (isSame(this.#here, step)) return false;
    this.#push(step);
    this.#send();
    return true;
  }

  /** The query before, or `by` before; null without one. */
  undo(by = 1): string | null {
    return this.#move(-by);
  }

  redo(): string | null {
    return this.#move(1);
  }

  /** The address shows `text` of `name` now; true when another text came from outside the page, not from its own runs. */
  arrived(text: string, name: SavedParam | null = null): boolean {
    const step = { text, name };
    const own = this.#sent.findLastIndex(
      (s) => isSame(s, step) && s.name?.etag === step.name?.etag,
    );
    // Several runs may show as one.
    this.#sent = this.#sent.slice(own + 1);
    if (own >= 0) return false;
    const was = this.now;
    if (text !== was) this.#turns++;
    if (isSame(this.#here, step)) this.#all[this.#at] = { ...this.#here, ...step };
    else {
      this.#sent = [];
      if (!this.#beside(step)) this.#push(step);
    }
    return text !== was;
  }

  /**
   * The browser's Back or Forward has led to an entry with `text` of `name`, whether or not that was a run of this page; false
   * when it is the text already. The entry may be drawn later, after more presses: it is no news then.
   */
  went(text: string, name: SavedParam | null = null): boolean {
    const step = { text, name };
    this.#sent = [step];
    const was = this.now;
    if (text !== was) this.#turns++;
    // What the address says of the name goes: the step may have got another one since, or lost it.
    if (isSame(this.#here, step)) this.#all[this.#at] = { ...this.#here, ...step };
    else if (!this.#beside(step)) {
      if (text === was) this.#all[this.#at] = step;
      else if (text === this.#all[this.#at - 1]?.text) this.#go(this.#at - 1, step);
      else if (text === this.#all[this.#at + 1]?.text) this.#go(this.#at + 1, step);
      else this.#push(step);
    }
    return text !== was;
  }

  #put(step: Step): void {
    this.#all[this.#at] = step;
    this.#send();
  }

  /** The step that it is at goes into the address. */
  #send(): void {
    this.#sent.push({ text: this.now, name: this.name });
  }

  #move(by: number): string | null {
    const step = this.#all[this.#at + by];
    if (step === undefined) return null;
    this.#go(this.#at + by, step);
    this.#send();
    return step.text;
  }

  /** Goes to `step` when it is the one before or after. */
  #beside(step: Step): boolean {
    const by = [-1, 1].find((x) => isSame(this.#all[this.#at + x], step));
    if (by === undefined) return false;
    this.#go(this.#at + by, { ...this.#all[this.#at + by], ...step });
    return true;
  }

  #push(step: Step): void {
    this.#all = [...this.#all.slice(0, this.#at + 1), step].slice(-MOST);
    this.#go(this.#all.length - 1, step);
  }

  #go(to: number, step: Step): void {
    this.#at = to;
    this.#all[to] = step;
    for (const l of [...this.#listeners]) l();
  }
}
