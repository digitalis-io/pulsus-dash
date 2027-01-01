/** Stub: the map standing up. */
import type { BoxesSpec, BoxFrame } from '../../../engine/boxes';
import type { Column } from './layout';

type Point = readonly [number, number, number];
const NONE = new Float32Array();
const IDS = new Uint32Array();

export const hanging = (..._: unknown[]): Point[] => [];
export const spotsOf = (_: readonly Column[]): ReadonlyMap<string, { x: number; y: number; z: number }> =>
  new Map();
export const standingOf = (..._: unknown[]) => ({
  keys: [] as string[],
  floors: [] as { name: string; y: number }[],
  frame: {
    box: NONE,
    colour: IDS,
    id: IDS,
    ribbon: NONE,
    ribbonOf: IDS,
    ribbonPx: NONE,
    ribbonColour: IDS,
    ribbonSpeed: NONE,
  } satisfies BoxFrame,
});
export const specOf = (..._: unknown[]): BoxesSpec => ({
  kind: 'boxes',
  title: '',
  pose: 'plan',
  heightOf: '',
  labels: [],
  moving: false,
  focus: null,
  span: { x0: 0, z0: 0, x1: 0, z1: 0 },
});
