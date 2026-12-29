/**
 * The Inspector's context accent (owner decision 2026-12-01, T25 §4.4): the colour that carries the
 * target's meaning into the sheet's header band, tint and glow, its chip and its section icons. A
 * log line takes its level's colour; a crossed threshold or a state its state's; a series point,
 * value or bar its series colour (the colour the chart drew it in); anything else the accent. The
 * colour is never the only channel: the level and state chips keep their glyph and name.
 */
import type { LogLevel } from '../data/logFrame';
import { rampedBar, seriesColourIndex } from '../engine/canvas2d/seriesColour';
import type { State } from '../theme/stateColours';
import type { InspectOrigin, InspectorTarget } from './types';

export type InspectorAccent =
  | { readonly kind: 'level'; readonly level: LogLevel }
  | { readonly kind: 'state'; readonly state: State }
  /** 0..7: the `series-N` token index the chart drew the series in. */
  | { readonly kind: 'series'; readonly index: number }
  | { readonly kind: 'none' };

export const NO_ACCENT: InspectorAccent = Object.freeze({ kind: 'none' });

const series = (
  key: string,
  labels: Readonly<Record<string, string>>,
  given?: number,
): InspectorAccent => ({
  kind: 'series',
  index: given ?? seriesColourIndex({ key, labels }),
});

/**
 * The accent of `target`; `primaryState` is the model's crossed-threshold state, which wins over a
 * series colour (the value is drawn in it); `colours` the ones given to its panel's series (T28-004).
 */
export function accentOf(
  target: InspectorTarget,
  primaryState: State | null,
  colours: InspectOrigin['colours'] = {},
): InspectorAccent {
  if (target.type === 'logLine') {
    // An unknown level has no meaning to carry: the neutral accent.
    return target.level === 'unknown' ? NO_ACCENT : { kind: 'level', level: target.level };
  }
  if (primaryState !== null) return { kind: 'state', state: primaryState };
  switch (target.type) {
    case 'point':
      return series(target.key, target.labels, colours[target.key]);
    case 'value':
      return target.key === null
        ? NO_ACCENT
        : series(target.key, target.labels, colours[target.key]);
    case 'mark': {
      // Drawn in its state's colour when it has one, else its series colour, or the one its pie gave
      // it (T22-004).
      const m = target.target.mark;
      if (m.state !== null) return { kind: 'state', state: m.state };
      // A bar by its value has no colour that says which it is (T28-004).
      return rampedBar(m) ? NO_ACCENT : series(m.key, m.labels, m.colourIndex);
    }
    case 'stateRun': {
      const s = target.target.selected.state ?? target.target.run.state;
      return s === null ? NO_ACCENT : { kind: 'state', state: s };
    }
    case 'bucket':
    case 'geo':
    case 'tableRow':
    case 'bin':
      return NO_ACCENT;
  }
}

/** The well-known label keys and their icon names (owner decision 2026-12-01). */
export type LabelKind =
  'namespace' | 'pod' | 'service' | 'cluster' | 'instance' | 'job' | 'container';

const KINDS: readonly (readonly [RegExp, LabelKind])[] = [
  [/(?:^|_)namespace(?:_name)?$/, 'namespace'],
  [/(?:^|_)pod(?:_name)?$/, 'pod'],
  [/(?:^|_)(?:service|svc)(?:_name)?$/, 'service'],
  [/(?:^|_)cluster(?:_name)?$/, 'cluster'],
  [/(?:^|_)(?:instance|node|host)(?:_name)?$/, 'instance'],
  [/(?:^|_)job(?:_name)?$/, 'job'],
  [/(?:^|_)container(?:_name)?$/, 'container'],
];

/** A label key's well-known kind (`k8s_pod_name` is a pod), else null. */
export function labelKind(key: string): LabelKind | null {
  const k = key.toLowerCase();
  for (const [re, kind] of KINDS) if (re.test(k)) return kind;
  return null;
}

/**
 * A label key's hue: 0..7, a `series-N` index from an FNV-1a hash of the key, so one key has one
 * hue wherever it shows (its dot, its icon and its Label filter chip).
 */
export function labelHue(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 8;
}
