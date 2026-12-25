/**
 * Where a state timeline row draws its state glyphs (T21-003 as amended; owner decision
 * 2026-11-30): a glyph only where it fits comfortably, never squashed, never partial, never
 * touching another.
 *
 * - A run whose drawn width is at least `GLYPH_FIT` (the glyph and `GLYPH_PAD` each side) keeps its
 *   glyph at its start (`drawRun`); the bar must also be `GLYPH_FIT_H` tall.
 * - Narrower runs get no glyph of their own. Adjacent narrow run marks that share a state make one
 *   span; when that visible span fits, the glyph appears once, centred on it (`centred` below),
 *   knocked out of the shared fill. A reduction is a neutral mark and never carries a glyph: it
 *   ends a span.
 * - Under the "Patterns on charts" preference or forced colours (`ticks`), a narrow alert run
 *   (watch, degraded, failing) left without a glyph gets a thin top-edge tick in its state, one per
 *   device px (the worst state there).
 *
 * On a wide range this leaves clean colour bars; glyphs appear as the view zooms in. The glyph
 * stays in the legend, the tooltip and the Inspector, so the non-colour channel remains.
 */
import type { HealthState } from '../api';
import { font, space } from '../../styles/tokens';
import { NO_DATA_PATTERN } from '../patterns';
import { healthRank, markFrom, markTo, type Mark, type Run } from '../../vis/transforms/stateRuns';

/** The glyph's size, CSS px (the bar font's `xs`). */
export const GLYPH_PX = font.size.xs;
/** The padding a glyph keeps on each side, CSS px. */
export const GLYPH_PAD = space['1'];
/** The narrowest drawn span that holds a glyph comfortably, CSS px. */
export const GLYPH_FIT = GLYPH_PX + 2 * GLYPH_PAD;
/** The lowest bar that holds a glyph comfortably, CSS px (the glyph and `space-0-5` each side). */
export const GLYPH_FIT_H = GLYPH_PX + 2 * space['0-5'];
/** Seams between adjacent runs (1 px) and sub-px rounding still count as adjacent. */
const ADJACENT_PX = 1.5;

/** A centred glyph or a top-edge tick, x in CSS px of the canvas. */
export interface GlyphCue {
  readonly x: number;
  readonly state: HealthState;
}

export interface GlyphPlan {
  /** Glyphs centred on merged narrow spans (wide runs draw their own at their start). */
  readonly centred: readonly GlyphCue[];
  /** Top-edge ticks of narrow alert runs without a glyph (`ticks` mode only). */
  readonly ticks: readonly GlyphCue[];
}

/** Whether a run carries a state glyph at all: a health state's solid fill or the no-data hatch. */
export function glyphState(r: Run): HealthState | null {
  if (r.state === null) return null;
  return r.pattern === 'solid' || r.pattern === NO_DATA_PATTERN ? r.state : null;
}

/** Whether a drawn run of `w` × `h` CSS px holds its own glyph. */
export function runFits(w: number, h: number): boolean {
  return w >= GLYPH_FIT && h >= GLYPH_FIT_H;
}

interface Seg {
  readonly x0: number;
  readonly x1: number;
  readonly state: HealthState | null;
}

/**
 * The centred glyphs and ticks of one row's `marks`, drawn by `x` (ms → CSS px) within
 * [`left`, `right`] at bar height `barH`; `dpr` sets the tick grid. Pure.
 */
export function glyphPlan(
  marks: readonly Mark[],
  x: (ms: number) => number,
  left: number,
  right: number,
  barH: number,
  ticks: boolean,
  dpr = 1,
): GlyphPlan {
  const centred: GlyphCue[] = [];
  const tickOut: GlyphCue[] = [];
  const fitsH = barH >= GLYPH_FIT_H;
  let group: Seg[] = [];
  const tick = (s: Seg): void => {
    if (s.state === null || healthRank(s.state) < 2) return;
    const at = (Math.max(s.x0, left) + Math.min(s.x1, right)) / 2;
    const prev = tickOut[tickOut.length - 1];
    if (prev !== undefined && Math.floor(prev.x * dpr) === Math.floor(at * dpr)) {
      if (healthRank(s.state) > healthRank(prev.state))
        tickOut[tickOut.length - 1] = { x: prev.x, state: s.state };
      return;
    }
    tickOut.push({ x: at, state: s.state });
  };
  const flush = (): void => {
    const first = group[0];
    const last = group[group.length - 1];
    if (first !== undefined && last !== undefined && first.state !== null) {
      if (fitsH && last.x1 - first.x0 >= GLYPH_FIT) {
        centred.push({ x: (first.x0 + last.x1) / 2, state: first.state });
      } else if (ticks) {
        for (const s of group) tick(s);
      }
    }
    group = [];
  };
  const visitTick = (r: Run): void => {
    const x0 = Math.max(left, x(r.fromMs));
    const x1 = Math.min(right, x(r.toMs));
    if (x1 > x0) tick({ x0, x1, state: glyphState(r) });
  };
  // `seam`: the 1 px a run mark leaves before the next one (`drawRun`); none after the last.
  const visit = (m: Extract<Mark, { kind: 'run' }>, seam: number): void => {
    const r = m.run;
    const x0 = Math.max(left, x(markFrom(m)));
    const x1 = Math.min(right, x(markTo(m)));
    if (!(x1 > x0)) return;
    const state = glyphState(r);
    // A wide run of a run mark draws its own glyph (or none, when the bar is too low).
    if (x1 - x0 - seam >= GLYPH_FIT) {
      flush();
      if (!fitsH && ticks && state !== null) tick({ x0, x1, state });
      return;
    }
    const seg: Seg = { x0, x1, state };
    if (state === null) {
      flush();
      return;
    }
    const prev = group[group.length - 1];
    if (prev !== undefined && (prev.state !== state || x0 - prev.x1 > ADJACENT_PX)) flush();
    group.push(seg);
  };
  marks.forEach((m, n) => {
    if (m.kind === 'run') {
      visit(m, n === marks.length - 1 ? 0 : 1);
      return;
    }
    // A reduction claims no state: no glyph on it, and it ends a span; its alert members tick.
    flush();
    if (ticks) for (const r of m.runs) visitTick(r);
  });
  flush();
  return { centred, ticks: tickOut };
}
