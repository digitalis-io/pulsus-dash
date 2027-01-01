/** A plain text in a line: beside the matcher of patterns, as only log lines need it and boards load the other. */
import { plain, type Budget, type Finder } from './matcher';

/** A plain text, of any length: no letter of it stands for another. It goes through a line once (Knuth, Morris and Pratt). */
class Text implements Finder {
  readonly #of: readonly number[];
  /** How much of the text has begun anew within its first letters, for each number of them. */
  readonly #again: readonly number[];
  readonly #length: number;
  readonly #as: (c: number) => number;

  constructor(source: string, anyCase: boolean) {
    this.#as = anyCase ? (c) => (c >= 97 && c <= 122 ? c : plain(c)) : (c) => c;
    this.#of = Array.from(source, (x) => this.#as(x.codePointAt(0) ?? 0));
    this.#length = source.length;
    const again = [0, 0];
    for (let i = 1, k = 0; i < this.#of.length; i++) {
      while (k > 0 && this.#of[i] !== this.#of[k]) k = again[k] ?? 0;
      if (this.#of[i] === this.#of[k]) k++;
      again.push(k);
    }
    this.#again = again;
  }

  places(
    text: string,
    upTo: number,
    most: number,
    budget: Budget,
  ): readonly (readonly [number, number])[] {
    const out: (readonly [number, number])[] = [];
    const to = Math.min(upTo, text.length);
    for (let at = 0, k = 0; at < to && out.length < most && budget.left >= 0;) {
      const unit = text.codePointAt(at) ?? 0;
      const c = this.#as(unit);
      at += unit > 0xffff ? 2 : 1;
      budget.left--;
      while (k > 0 && c !== this.#of[k]) {
        k = this.#again[k] ?? 0;
        budget.left--;
      }
      if (c === this.#of[k]) k++;
      if (k < this.#of.length) continue;
      k = 0;
      // As for a pattern: what ends at the cut isn't told. All cases of a letter are of one length.
      if (at < to || to === text.length) out.push([at - this.#length, at]);
    }
    return out;
  }
}
export const textOf = (source: string, anyCase = false): Finder => new Text(source, anyCase);
