/** Changes of a text as an editor takes them (T09 §4.9, §4.10): what is replaced where, and what of the new text is new. */

/** A stretch of a text: [from, to). */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/** `insert` in place of [from, to) of the text before. */
export interface Splice extends Span {
  readonly insert: string;
}

/** A piece of the new text: a stretch of the old one, or new. */
type Piece = Span | { readonly text: string };

/** Splices applied one after another, told as splices of the first text. */
export class Changes {
  readonly #before: string;
  #pieces: readonly Piece[];
  text: string;

  constructor(before: string) {
    this.#before = before;
    this.text = before;
    this.#pieces = [{ from: 0, to: before.length }];
  }

  /** `splices` of the present text; none may overlap another. */
  apply(splices: readonly Splice[]): void {
    const sorted = splices.toSorted((a, b) => a.from - b.from || a.to - b.to);
    if (sorted.length === 0) return;
    const out: Piece[] = [];
    let text = '';
    let k = 0;
    let start = 0; // of the piece k in the present text
    let at = 0;
    const length = (p: Piece) => ('text' in p ? p.text.length : p.to - p.from);
    const cut = (p: Piece, from: number, to: number): Piece =>
      'text' in p ? { text: p.text.slice(from, to) } : { from: p.from + from, to: p.from + to };
    // The pieces of [at, to), kept or passed over.
    const until = (to: number, keep: boolean) => {
      while (at < to) {
        const p = this.#pieces[k];
        if (p === undefined) return;
        const end = Math.min(to, start + length(p));
        if (keep) out.push(cut(p, at - start, end - start));
        at = end;
        if (end === start + length(p)) {
          k++;
          start = end;
        }
      }
    };
    for (const s of sorted) {
      text += this.text.slice(at, s.from) + s.insert;
      until(s.from, true);
      until(s.to, false);
      if (s.insert !== '') out.push({ text: s.insert });
    }
    text += this.text.slice(at);
    until(this.text.length, true);
    this.#pieces = out;
    this.text = text;
  }

  /** The changes as splices of the first text, and the stretch of each in the new one: empty where text only went. */
  result(): { splices: Splice[]; stretches: Span[] } {
    const splices: Splice[] = [];
    const stretches: Span[] = [];
    let old = 0;
    let now = 0;
    let insert = '';
    const flush = (to: number) => {
      if (insert !== '' || to > old) {
        splices.push({ from: old, to, insert });
        stretches.push({ from: now, to: now + insert.length });
        now += insert.length;
      }
      insert = '';
    };
    for (const p of this.#pieces) {
      if ('text' in p) insert += p.text;
      else if (p.to > p.from) {
        flush(p.from);
        now += p.to - p.from;
        old = p.to;
      }
    }
    flush(this.#before.length);
    return { splices, stretches };
  }
}
