/**
 * A name cut to the room of its box: with "…" at the end, or nothing when not two characters fit.
 * The widths of the last 2,000 names in a font are kept, so that moving a picture measures nothing
 * twice.
 */

export interface Cut {
  /** What to write; empty when nothing fits. */
  readonly text: string;
  /** Its width, px. */
  readonly width: number;
  /** Whether it is the name itself. */
  readonly whole: boolean;
}

const KEPT = 2000;
/** No box is wide enough for more of a name. */
const LONGEST = 400;
const LEAST = 2;
const NOTHING: Cut = Object.freeze({ text: '', width: 0, whole: false });

interface Name {
  readonly whole: Cut;
  /** Its characters, once it had to be cut. */
  letters: readonly string[] | null;
  /** By how many characters are left. */
  readonly cuts: (Cut | undefined)[];
}

const names = new Map<string, Name>();

function nameOf(g: CanvasRenderingContext2D, text: string, font: string): Name {
  const key = `${font}\n${text}`;
  let n = names.get(key);
  if (n === undefined) {
    n = { whole: { text, width: g.measureText(text).width, whole: true }, letters: null, cuts: [] };
    const oldest = names.size < KEPT ? undefined : names.keys().next().value;
    if (oldest !== undefined) names.delete(oldest);
  } else names.delete(key);
  // The one used last stands last.
  names.set(key, n);
  return n;
}

function cutAt(g: CanvasRenderingContext2D, n: Name, letters: readonly string[], at: number): Cut {
  const known = n.cuts[at];
  if (known !== undefined) return known;
  const text = `${letters.slice(0, at).join('')}…`;
  const cut = { text, width: g.measureText(text).width, whole: false };
  n.cuts[at] = cut;
  return cut;
}

/** `text` for `room` px in `font`, which stays set on `g`. */
export function boxText(
  g: CanvasRenderingContext2D,
  text: string,
  font: string,
  room: number,
): Cut {
  g.font = font;
  const n = nameOf(g, text, font);
  if (n.whole.width <= room) return n.whole;
  n.letters ??= Array.from(text);
  let lo = LEAST;
  let hi = Math.min(n.letters.length - 1, LONGEST);
  let best = NOTHING;
  while (lo <= hi) {
    const at = (lo + hi) >> 1;
    const cut = cutAt(g, n, n.letters, at);
    if (cut.width <= room) {
      best = cut;
      lo = at + 1;
    } else hi = at - 1;
  }
  return best;
}

/** The widths are of fonts that may have changed. */
export function forgetWidths(): void {
  names.clear();
}
