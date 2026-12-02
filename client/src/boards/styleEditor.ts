/** The Style section's model (plan #411 §3.1). Stub: implemented in the next commit. */
import type { DataPanelSpec, PanelAxis, VisOptions } from '../api/types';

type Vis = DataPanelSpec['vis'];
export type PresetId = 'line' | 'area' | 'stacked' | 'percent' | 'bars' | 'points' | 'step';
export const PRESET_KEYS = [] as const;
export const PRESETS: Readonly<Record<PresetId, Partial<VisOptions>>> = {
  line: {},
  area: {},
  stacked: {},
  percent: {},
  bars: {},
  points: {},
  step: {},
};
export function applyPreset(o: VisOptions | undefined, _id: PresetId): VisOptions | undefined {
  return o;
}
export function presetOf(_o: VisOptions | undefined): PresetId | null {
  return null;
}
export type GroupId = 'graph' | 'line' | 'fill' | 'stack' | 'points' | 'missing' | 'axes';
export const STYLE_GROUPS: readonly GroupId[] = [];
export function withOptions(
  o: VisOptions | undefined,
  _patch: Partial<Record<keyof VisOptions, unknown>>,
): VisOptions | undefined {
  return o;
}
export type NullsChoice = 'gap' | 'connect' | 'connectBelow' | 'zero';
export function nullsChoice(
  _o: VisOptions | undefined,
  _implicit: 'gap' | 'zero' | null,
): NullsChoice | null {
  return null;
}
export function withNulls(o: VisOptions | undefined, _choice: NullsChoice): VisOptions | undefined {
  return o;
}
export function withAxis(
  vis: Vis,
  _side: 'left' | 'right',
  _patch: Partial<Record<keyof PanelAxis, unknown>>,
): Vis {
  return vis;
}
export function addRightAxis(vis: Vis): Vis {
  return vis;
}
export function removeRightAxis(vis: Vis): Vis {
  return vis;
}
export function groupModified(_g: GroupId, _vis: Vis): boolean {
  return false;
}
export function resetGroup(_g: GroupId, vis: Vis): Vis {
  return vis;
}
export function parseSpan(_text: string): number | null {
  return null;
}
export function formatSpan(_ms: number): string {
  return '';
}
export function newStyleErrors(
  _prev: Vis,
  _next: Vis,
): readonly { suffix: string; messageKey: string }[] {
  return [];
}
