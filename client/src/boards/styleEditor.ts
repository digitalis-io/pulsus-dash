/**
 * The panel editor's Style section model for line panels (plan #411 §3.1; T27 §4.4, §6): the Shape
 * presets, the defaults the editor never stores, the keys of each group and the rules between them
 * (a dash only with the dash line style, a gradient only with a fill opacity, a stack group only
 * with a stack), Missing data's choices (always stored, so a stored choice never follows the query),
 * the value axes (every choice stored, so Linear beats the auto log), the tooltip's mode and sort
 * (#583, T27-016: non-defaults only, presets never touch it), the duration grammar and the
 * validator's new errors. For an override's own style (#565): what it stores (`withOwn`: every choice,
 * defaults too) and the value its series share without it (`sharedValue`). Pure: no React.
 */
import type { DataPanelSpec, PanelAxis, VisOptions } from '../api/types';
import type { TooltipMode, TooltipSort } from '../engine/api';
import { checkBoardSpec } from './spec';

type Vis = DataPanelSpec['vis'];
type OptionKey = keyof VisOptions;
type Patch = Partial<Record<OptionKey, unknown>>;

export type PresetId = 'line' | 'area' | 'stacked' | 'percent' | 'bars' | 'points' | 'step';

/** The keys a preset writes; any of these absent from `PRESETS[id]` is removed. */
export const PRESET_KEYS = [
  'drawStyle',
  'fillOpacity',
  'gradientMode',
  'stack',
  'stackGroup',
  'lineInterpolation',
] as const;

export const PRESETS: Readonly<Record<PresetId, Partial<VisOptions>>> = {
  line: {},
  area: { fillOpacity: 35, gradientMode: 'opacity' },
  stacked: { fillOpacity: 60, stack: 'normal' },
  percent: { fillOpacity: 70, stack: 'percent' },
  bars: { drawStyle: 'bars' },
  points: { drawStyle: 'points' },
  step: { lineInterpolation: 'stepAfter' },
};

/** The chips' order. */
export const PRESET_IDS: readonly PresetId[] = [
  'line',
  'area',
  'stacked',
  'percent',
  'bars',
  'points',
  'step',
];

/** T27 §6 defaults, never stored (`nulls` has none here: `withNulls`). */
export const LINE_DEFAULTS = {
  drawStyle: 'line',
  lineInterpolation: 'linear',
  lineStyle: 'solid',
  stack: 'none',
  showPoints: 'auto',
  pointSize: 5,
  transform: 'none',
  barWidth: 0.8,
  barAlignment: 'centre',
  stackGroup: 'A',
  gradientMode: 'none',
  // The `chart-line` token's width.
  lineWidth: 1.5,
} as const satisfies Partial<VisOptions>;

export type GroupId =
  'graph' | 'line' | 'fill' | 'stack' | 'points' | 'missing' | 'axes' | 'tooltip';

/** The groups an override's own style has too (#565), in order; Axes and Tooltip come after them. */
export type OwnGroupId = Exclude<GroupId, 'axes' | 'tooltip'>;
export const OWN_GROUPS: readonly OwnGroupId[] = [
  'graph',
  'line',
  'fill',
  'stack',
  'points',
  'missing',
];

export const GROUP_KEYS: Readonly<Record<Exclude<GroupId, 'axes'>, readonly OptionKey[]>> = {
  graph: ['drawStyle', 'transform', 'barWidth', 'barAlignment'],
  line: ['lineInterpolation', 'lineWidth', 'lineStyle', 'dash'],
  fill: ['fillOpacity', 'gradientMode'],
  stack: ['stack', 'stackGroup'],
  points: ['showPoints', 'pointSize'],
  missing: ['nulls', 'connectBelowMs', 'gapAboveMs'],
  tooltip: ['tooltip'],
};

const isDefault = (k: string, v: unknown): boolean =>
  Object.hasOwn(LINE_DEFAULTS, k) && LINE_DEFAULTS[k as keyof typeof LINE_DEFAULTS] === v;

/** `o` with each key of `patch` set, or removed for undefined. */
function patched<T extends object>(o: T | undefined, patch: Readonly<Record<string, unknown>>): T {
  const drop = new Set(Object.keys(patch));
  const kept = Object.entries(o ?? {}).filter(([k]) => !drop.has(k));
  const set = Object.entries(patch).filter(([, v]) => v !== undefined);
  return Object.fromEntries([...kept, ...set]) as T;
}

/** `o` without the keys `keep` refuses. */
function filtered<T extends object>(o: T, keep: (k: string, v: unknown) => boolean): T {
  return Object.fromEntries(Object.entries(o).filter(([k, v]) => keep(k, v))) as T;
}

/** `o` without the keys of `drop`; undefined when none is left. */
export function withoutKeys(
  o: VisOptions | undefined,
  drop: readonly string[],
): VisOptions | undefined {
  const kept = filtered(o ?? {}, (k) => !drop.includes(k));
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * Patch (undefined removes), then drop `LINE_DEFAULTS` values, `dash` without lineStyle `dash`,
 * `gradientMode` without `fillOpacity`, `stackGroup` without `stack`. Undefined when empty;
 * `colourBy` and every other key kept.
 */
export function withOptions(o: VisOptions | undefined, patch: Patch): VisOptions | undefined {
  const next = filtered(patched(o, patch), (k, v) => !isDefault(k, v));
  const out = filtered(
    next,
    (k) =>
      !(
        (k === 'dash' && next.lineStyle !== 'dash') ||
        (k === 'gradientMode' && next.fillOpacity === undefined) ||
        (k === 'stackGroup' && next.stack === undefined)
      ),
  );
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * An override's own style (#565) with `patch` (undefined removes): every choice is kept as made, a
 * default too, and only a key without the one it needs beside it goes: `dash` without lineStyle
 * `dash`, `gradientMode` without `fillOpacity`, `connectBelowMs` without nulls `connect`,
 * `stackGroup` beside stack `none`. Undefined when empty.
 */
export function withOwn(o: VisOptions | undefined, patch: Patch): VisOptions | undefined {
  const next = patched(o, patch);
  const drop: OptionKey[] = [];
  if (next.lineStyle !== 'dash') drop.push('dash');
  if (next.fillOpacity === undefined) drop.push('gradientMode');
  if (next.nulls !== 'connect') drop.push('connectBelowMs');
  if (next.stack === 'none') drop.push('stackGroup');
  return withoutKeys(next, drop);
}

/** What several series share: their one value (undefined: each has none), or `mixed`. */
export interface Shared<V> {
  readonly value: V | undefined;
  readonly mixed: boolean;
}

export function sharedValue<V>(
  all: readonly VisOptions[],
  of: (o: VisOptions) => V | null | undefined,
): Shared<V> {
  const values = all.map((o) => of(o) ?? undefined);
  const first = values[0];
  const same = values.every((v) => JSON.stringify(v) === JSON.stringify(first));
  return same ? { value: first, mixed: false } : { value: undefined, mixed: true };
}

/** Whether `o` stores any key of group `g`, a default too (an override's own style). */
export const groupStored = (g: OwnGroupId, o: VisOptions | undefined): boolean =>
  GROUP_KEYS[g].some((k) => o?.[k] !== undefined);

/** Whether the panel's options set group `g` away from its defaults. */
export const ownModified = (g: OwnGroupId, o: VisOptions | undefined): boolean =>
  g === 'missing'
    ? groupStored(g, o)
    : GROUP_KEYS[g].some((k) => o?.[k] !== undefined && !isDefault(k, o[k]));

/** `o` with the preset's keys: every `PRESET_KEYS` key it does not set removed. */
export function applyPreset(o: VisOptions | undefined, id: PresetId): VisOptions | undefined {
  const rest = withoutKeys(o, PRESET_KEYS);
  const next = { ...rest, ...PRESETS[id] };
  return Object.keys(next).length === 0 ? undefined : next;
}

/** The `PRESET_KEYS` projection of `o`, defaults dropped, as sorted JSON. */
function projection(o: Partial<VisOptions> | undefined): string {
  const keys = PRESET_KEYS.filter((k) => o?.[k] !== undefined && !isDefault(k, o[k])).sort();
  return JSON.stringify(keys.map((k) => [k, o?.[k]]));
}

/** The preset whose `PRESET_KEYS` projection equals o's, else null. */
export function presetOf(o: VisOptions | undefined): PresetId | null {
  const p = projection(o);
  return PRESET_IDS.find((id) => projection(PRESETS[id]) === p) ?? null;
}

/** T27-016: the tooltip's defaults, never stored. */
const TOOLTIP_DEFAULTS = { mode: 'all', sort: 'desc' } as const;

/**
 * `o` with `patch` merged into its tooltip (undefined removes a member), then mode `all` and sort
 * `desc` dropped and an empty tooltip removed (#583, T27-016), through `withOptions`.
 */
export function withTooltip(
  o: VisOptions | undefined,
  patch: { mode?: TooltipMode | undefined; sort?: TooltipSort | undefined },
): VisOptions | undefined {
  const merged = patched<Record<string, unknown>>(o?.tooltip, patch);
  const kept = filtered(
    merged,
    (k, v) => !(Object.hasOwn(TOOLTIP_DEFAULTS, k) && TOOLTIP_DEFAULTS[k as 'mode' | 'sort'] === v),
  );
  return withOptions(o, { tooltip: Object.keys(kept).length === 0 ? undefined : kept });
}

/** `vis` with `options` (absent when undefined). */
export function withVisOptions(vis: Vis, options: VisOptions | undefined): Vis {
  return patched(vis, { options });
}

export type NullsChoice = 'gap' | 'connect' | 'connectBelow' | 'zero';

/**
 * The selected Missing values choice: `connectBelowMs` stored → `connectBelow`; else the stored
 * `nulls`; else `implicit`, the query's own default from the preview's answer (null before one).
 */
export function nullsChoice(
  o: VisOptions | undefined,
  implicit: 'gap' | 'zero' | null,
): NullsChoice | null {
  if (o?.connectBelowMs !== undefined) return 'connectBelow';
  return o?.nulls ?? implicit;
}

/** The connect span a first Connect below stores: 5 minutes. */
export const DEFAULT_CONNECT_BELOW_MS = 300_000;

/**
 * Always explicit: gap → {nulls:'gap'}, zero → {nulls:'zero'}, connect → {nulls:'connect'} (each
 * removes connectBelowMs); connectBelow → {nulls:'connect', connectBelowMs: stored ?? `firstSpan`}.
 * Only `resetGroup('missing')` removes `nulls` (back to the query's default).
 */
export function withNulls(
  o: VisOptions | undefined,
  choice: NullsChoice,
  firstSpan: number = DEFAULT_CONNECT_BELOW_MS,
): VisOptions {
  const rest = withoutKeys(o, ['nulls', 'connectBelowMs']);
  if (choice === 'connectBelow') {
    return {
      ...rest,
      nulls: 'connect',
      connectBelowMs: o?.connectBelowMs ?? firstSpan,
    };
  }
  return { ...rest, nulls: choice };
}

/** `vis` with `axes`, removed when it has no side. */
function withAxes(vis: Vis, axes: NonNullable<Vis['axes']> | undefined): Vis {
  const empty = axes === undefined || Object.keys(axes).length === 0;
  return patched(vis, { axes: empty ? undefined : axes });
}

/**
 * Every chosen member is stored as given (scale linear and placement `auto` included); a member
 * passed as undefined (a cleared text field) is removed. A left side left empty is removed (back to
 * auto); a right side stays (even `{}`) until `removeRightAxis`. Empty axes remove `axes`.
 */
export function withAxis(
  vis: Vis,
  side: 'left' | 'right',
  patch: Partial<Record<keyof PanelAxis, unknown>>,
): Vis {
  const axis = patched<PanelAxis>(vis.axes?.[side], patch);
  const drop = side === 'left' && Object.keys(axis).length === 0;
  return withAxes(vis, patched(vis.axes, { [side]: drop ? undefined : axis }));
}

/** `axes.right = {}` (kept if present). */
export function addRightAxis(vis: Vis): Vis {
  return withAxes(vis, { ...vis.axes, right: vis.axes?.right ?? {} });
}

/** `axes.right` removed; `axes` removed when empty. */
export function removeRightAxis(vis: Vis): Vis {
  return withAxes(vis, patched(vis.axes, { right: undefined }));
}

/**
 * Any key of the group stored (`axes`: `vis.axes` present; `missing`: nulls, connectBelowMs or
 * gapAboveMs present; `tooltip`: `options.tooltip` present; others: a `GROUP_KEYS` key that is not
 * its `LINE_DEFAULTS` value).
 */
export function groupModified(g: GroupId, vis: Vis): boolean {
  if (g === 'axes') return vis.axes !== undefined;
  if (g === 'tooltip') return vis.options?.tooltip !== undefined;
  return ownModified(g, vis.options);
}

/** The group's keys removed: `axes` removes `vis.axes`; `missing` its three keys; `tooltip` it. */
export function resetGroup(g: GroupId, vis: Vis): Vis {
  if (g === 'axes') return withAxes(vis, undefined);
  return withVisOptions(vis, withoutKeys(vis.options, GROUP_KEYS[g]));
}

const SPAN = /^(?:\d+(?:ms|s|m|h|d))+$/;
const SPAN_PART = /(\d+)(ms|s|m|h|d)/g;
const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** Durations: one or more `<int><unit>`, unit ms|s|m|h|d, no spaces; total integer ≥ 1. */
export function parseSpan(text: string): number | null {
  if (!SPAN.test(text)) return null;
  let total = 0;
  for (const m of text.matchAll(SPAN_PART)) {
    total += Number(m[1]) * (UNIT_MS[m[2] ?? ''] ?? 0);
  }
  return Number.isSafeInteger(total) && total >= 1 ? total : null;
}

/** Largest units first, zero parts omitted: 5 400 000 → '1h30m', 1500 → '1s500ms'. */
export function formatSpan(ms: number): string {
  let rest = Math.floor(ms);
  let out = '';
  for (const u of ['d', 'h', 'm', 's', 'ms'] as const) {
    const size = UNIT_MS[u] ?? 1;
    const n = Math.floor(rest / size);
    if (n > 0) out += `${String(n)}${u}`;
    rest -= n * size;
  }
  return out === '' ? '0ms' : out;
}

const PROBE_PANEL = '/panels/0';

/** Every error of `vis` on a one-panel probe board, by its pointer under the panel. */
export function visErrors(vis: Vis): { suffix: string; messageKey: string }[] {
  const panel = {
    id: 'p-1',
    title: '',
    grid: { x: 0, y: 0, w: 1, h: 1 },
    query: { lang: 'promql', text: 'up' },
    vis,
  };
  return checkBoardSpec({ title: 'B', panels: [panel], sections: [] }).map((f) => ({
    suffix: f.pointer.slice(PROBE_PANEL.length),
    messageKey: f.messageKey,
  }));
}

/** The `/vis/options` and `/vis/axes` errors of `vis`. */
function styleErrors(vis: Vis): { suffix: string; messageKey: string }[] {
  return visErrors(vis).filter(
    ({ suffix: s }) =>
      s === '/vis/options' ||
      s.startsWith('/vis/options/') ||
      s === '/vis/axes' ||
      s.startsWith('/vis/axes/'),
  );
}

/**
 * Errors under /vis/options or /vis/axes that `next` has and `prev` has not: `checkBoardSpec` on a
 * probe board with one panel {id:'p-1', title:'', grid 1×1, query promql 'up', vis} (as
 * `optionValueValid`).
 */
export function newStyleErrors(
  prev: Vis,
  next: Vis,
): readonly { suffix: string; messageKey: string }[] {
  const key = (e: { suffix: string; messageKey: string }): string =>
    `${e.suffix}\u0000${e.messageKey}`;
  const before = new Set(styleErrors(prev).map(key));
  return styleErrors(next).filter((e) => !before.has(key(e)));
}
