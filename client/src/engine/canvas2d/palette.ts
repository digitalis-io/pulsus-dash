/**
 * Chart colours from the generated tokens only (T01-010, T02-004). A series' colour is a function
 * of its own labels and key (VL-002, T02-005 as amended by #58): the Table 8-1a level colour for a
 * log-level series, else `key_hash mod 8`. State colours are never used for series (VL-003): they
 * reach the marks only through `StateColours` (threshold lines and labels, T02-004).
 */
import { colour, opacity, sequentialRamp, seriesPalette } from '../../styles/tokens';
import { StateColours, type State } from '../../theme/stateColours';
import type { ThemeName } from '../api';
import { valueRampLut } from '../../vis/colourBy';

// The series colour index lives in a module without the token CSS, so the e2e specs import it too
// (#173 Part 3b).
export { LEVEL_COLOUR, LEVEL_LABELS, seriesColourIndex, seriesColourOf } from './seriesColour';

export interface ThemeColours {
  background: string;
  /** Value guides (`chart-grid`, #282 Part 2b). */
  grid: string;
  /** The line plot's bottom baseline (`chart-axis`). */
  axis: string;
  axisText: string;
  crosshair: string;
  brush: string;
  /** Behind a value label drawn inside the plot under a band hold (#93): the tooltip surface. */
  chip: string;
  /** A raised surface (`surface-hover`): a gauge's OK band ring (T22-032). */
  raised: string;
  /** A value without a state, where a mark must have a colour (`border-field`, 3:1): a cell of a stat's wall. */
  neutral: string;
  text: string;
  /** Text on a state or series fill (`text-on-tint`): a pie's wedge labels. */
  textOnTint: string;
  /** A card's 1 px ring (`hairline`): a gauge grid's tile cards. */
  hairline: string;
  /** A card's 1 px top light (`card-highlight`): a gauge grid's tile cards. */
  cardHighlight: string;
  /** The failing state's halo (`failing-glow`, VL-004): a failing gauge's value arc. */
  failingGlow: string;
  /** Event lines (ADR-0023): `text-muted`, never a state colour (T02-004). */
  event: string;
  /** The bar chart's baseline ghost (ADR-0028): `text-muted`. */
  ghost: string;
  /** The selection underlay and rings (ADR-0025, T25-006). */
  focus: string;
  /** The selection band: `accent` at 16 % (T25-006). */
  selection: string;
  /** The alpha of unselected marks while a selection is relevant (T25-006). */
  dimmed: number;
  series: readonly string[];
  ramp: readonly string[];
  /** State marks (threshold lines, bars, geomap marks): `StateColours[s].colour[t]` (T02-004, VL-003). */
  state: Readonly<Record<State, string>>;
  /** State-coloured text (threshold labels, glyphs): `StateColours[s].textColour[t]` (#284). */
  stateText: Readonly<Record<State, string>>;
  /** The geomap's basemap (T24-091): water, land, the 1 px coast and the 0.5 px borders. */
  map: {
    readonly water: string;
    readonly land: string;
    readonly coast: string;
    readonly border: string;
  };
  /** Pattern strokes over a geomap mark's fill (T24-090). */
  patternInk: string;
  /** The aggregate "other (n)" fill (T21-003, T22-004). */
  categoryOther: string;
  /** The state timeline's neutral reduction mark (T21-003). */
  reduced: string;
  /** The value ramp's 256 texels (T30-002, `valueRampLut`). */
  valueRamp: Uint8Array;
}

export function themeColours(t: ThemeName): ThemeColours {
  const c = colour[t];
  return {
    background: c['surface-1'],
    grid: c['chart-grid'],
    axis: c['chart-axis'],
    axisText: c['text-muted'],
    crosshair: c['text-muted'],
    brush: c.brush,
    chip: c['surface-2'],
    raised: c['surface-hover'],
    neutral: c['border-field'],
    text: c.text,
    textOnTint: c['text-on-tint'],
    hairline: c.hairline,
    cardHighlight: c['card-highlight'],
    failingGlow: c['failing-glow'],
    event: c['text-muted'],
    ghost: c['text-muted'],
    focus: c.focus,
    selection: c.selection,
    dimmed: opacity.dimmed,
    // The last is `OTHER_COLOUR`.
    series: [...seriesPalette[t], c['category-other']],
    ramp: sequentialRamp[t],
    state: {
      ok: StateColours.ok.colour[t],
      watch: StateColours.watch.colour[t],
      degraded: StateColours.degraded.colour[t],
      failing: StateColours.failing.colour[t],
      unknown: StateColours.unknown.colour[t],
    },
    stateText: {
      ok: StateColours.ok.textColour[t],
      watch: StateColours.watch.textColour[t],
      degraded: StateColours.degraded.textColour[t],
      failing: StateColours.failing.textColour[t],
      unknown: StateColours.unknown.textColour[t],
    },
    map: {
      water: c['map-water'],
      land: c['map-land'],
      coast: c['map-coast'],
      border: c['map-border'],
    },
    patternInk: c['pattern-ink'],
    categoryOther: c['category-other'],
    reduced: c.reduced,
    valueRamp: valueRampLut(t),
  };
}

/** The decades of counts a heatmap's ramp spans below its largest. */
const RAMP_DECADES = 3;

/**
 * The ramp step of a heatmap count: none for 0, else 0 to 8 on a log scale over the `RAMP_DECADES`
 * below the largest count (smaller ones take step 0). One bucket often holds most of the counts, as
 * latencies do; on a linear scale every other bucket would share the lowest step.
 */
export function rampIndex(count: number, maxCount: number): number | null {
  if (!(count > 0) || !(maxCount > 0)) return null;
  const share = 1 + Math.log10(count / maxCount) / RAMP_DECADES;
  return Math.min(8, Math.max(0, Math.floor(9 * share)));
}

/** '#RRGGBB' + alpha → '#RRGGBBAA' (alpha clamped to 0..1, rounded to a byte, uppercase). */
export function withAlpha(hex: string, alpha: number): string {
  const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255);
  return `${hex.slice(0, 7)}${a.toString(16).padStart(2, '0')}`.toUpperCase();
}
