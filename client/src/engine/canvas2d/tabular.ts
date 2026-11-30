/**
 * Tabular figures on a canvas: a 2D context has no `font-variant-numeric`, so a number whose digits
 * change (a stat counting to its new value on a refresh) would change width with each frame. Each
 * digit is drawn in a cell as wide as the widest digit of the current font, centred in it; every
 * other character (a sign, the separator, the unit) keeps its own width. Drawn left to right from
 * `x` with the context's `textAlign` left.
 */
import type { Ctx2D } from './ctx';

const DIGITS = '0123456789';

const isDigit = (c: string): boolean => c >= '0' && c <= '9';

/** The widest digit of the context's current font, CSS px. */
function digitCell(ctx: Ctx2D): number {
  let w = 0;
  for (const d of DIGITS) w = Math.max(w, ctx.measureText(d).width);
  return w;
}

export function fillTabular(ctx: Ctx2D, text: string, x: number, y: number): void {
  if (!/[0-9]/.test(text)) {
    ctx.fillText(text, x, y);
    return;
  }
  const cell = digitCell(ctx);
  let at = x;
  let run = '';
  const flush = (): void => {
    if (run === '') return;
    ctx.fillText(run, at, y);
    at += ctx.measureText(run).width;
    run = '';
  };
  for (const c of text) {
    if (!isDigit(c)) {
      run += c;
      continue;
    }
    flush();
    ctx.fillText(c, at + (cell - ctx.measureText(c).width) / 2, y);
    at += cell;
  }
  flush();
}

/** The width `fillTabular` draws `text` over in the context's current font, CSS px. */
export function tabularWidth(ctx: Ctx2D, text: string): number {
  if (!/[0-9]/.test(text)) return ctx.measureText(text).width;
  const cell = digitCell(ctx);
  let w = 0;
  let run = '';
  for (const c of text) {
    if (isDigit(c)) {
      if (run !== '') w += ctx.measureText(run).width;
      run = '';
      w += cell;
    } else run += c;
  }
  return run === '' ? w : w + ctx.measureText(run).width;
}
