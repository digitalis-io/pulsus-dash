/**
 * Boxes that stand up (ADR-0100): the part of the chart seam that has a 3D form only. The caller
 * draws its own 2D picture; the engine starts in exactly that picture (`plan`) and turns it into a
 * scene (`stand`). `charts/BoxScene.tsx` is the component around it.
 *
 * The world: x to the right, z down the page, y up. Plan and standing have the same unit; every
 * place may differ between the two, and the engine mixes them, so a turn sends no geometry.
 *
 * Two things the caller sees to. A scene is some tens of units wide: a floor is 0.05 thick and lies
 * just under its height, and a ribbon lies 0.02 over what it ends on. And standing, no two boxes
 * overlap with their tops at one height: they would flicker into each other, and a press might take
 * the other one.
 */

export type Point3 = readonly [x: number, y: number, z: number];

/** No box: never picked, never dimmed. */
export const NO_BOX = 0xffffffff;

export const MAX_BOXES = 10_000;
export const MAX_RIBBONS = 2_000;
export const MAX_BOX_LABELS = 500;
export const MAX_FLOORS = 16;

export interface BoxLabel {
  /** The box it names, `NO_BOX` for one beside the scene (an axis). */
  readonly id: number;
  readonly text: string;
  readonly sub?: string;
  readonly at: Point3;
  /** Where it goes standing; absent: `at`. */
  readonly stand?: Point3;
  /** Always shown, and on a chip over its box once the scene stands. */
  readonly keep: boolean;
  /** Which side of the text its place is on; absent: the middle. */
  readonly align?: 'start' | 'end';
}

export interface BoxesSpec {
  readonly kind: 'boxes';
  readonly title: string;
  /** Where the scene goes: BoxScene turns it there. */
  readonly pose: 'plan' | 'stand';
  /** What height means; it stands beside the picture. Blank: the page says it. */
  readonly heightOf: string;
  readonly labels: readonly BoxLabel[];
  readonly floors?: readonly { readonly y: number; readonly name: string }[];
  /** Ribbons with a speed run. */
  readonly moving: boolean;
  /** The ids that keep their colour while the others step back; null: all do. */
  readonly focus: readonly number[] | null;
  /** The box with the outline when none is under the pointer. */
  readonly selected?: number | null;
  /** What the canvas's edges are in the plan. */
  readonly span: {
    readonly x0: number;
    readonly z0: number;
    readonly x1: number;
    readonly z1: number;
  };
  /** The radius of the boxes' corners in the 2D picture, CSS px. */
  readonly corner?: number;
  /** Whether the 2D picture has the ribbons under the boxes; absent: over them. */
  readonly ribbonsUnder?: boolean;
  /** From where the scene is seen when it stands up, radians. */
  readonly home?: { readonly yaw: number; readonly pitch: number };
}

export interface BoxFrame {
  /** x, z, w, d, y, h of each box. */
  readonly box: Float32Array;
  /** The same standing; absent: the same places. */
  readonly stand?: Float32Array;
  /** Red in the lowest byte, alpha in the highest. */
  readonly colour: Uint32Array;
  readonly id: Uint32Array;
  /** 1 for boxes that don't fade with distance. */
  readonly bright?: Uint8Array;
  /** Four points (x, y, z) of a cubic for each ribbon. */
  readonly ribbon: Float32Array;
  readonly ribbonStand?: Float32Array;
  /** The ids it goes from and to. */
  readonly ribbonOf: Uint32Array;
  readonly ribbonPx: Float32Array;
  readonly ribbonColour: Uint32Array;
  /** Dashes a second along it; 0: a plain line. */
  readonly ribbonSpeed: Float32Array;
}

/** How a standing scene is looked at. */
export interface BoxPose {
  readonly yaw: number;
  readonly pitch: number;
  /** In distances at which all fits. */
  readonly distance: number;
  /** From the scene's middle, in the same measure. */
  readonly target: Point3;
}

export const BOX_HOME: BoxPose = { yaw: -0.5, pitch: 0.42, distance: 1, target: [0, 0, 0] };
/** The lens, radians. */
export const BOX_FOV = (34 * Math.PI) / 180;

/** One frame's names: x, y (CSS px) and whether in sight, in the order of the labels, then the floors. */
export type BoxPlaces = readonly (readonly [x: number, y: number, seen: 0 | 1])[];

/** What the engine tells of a scene. */
export interface BoxEvents {
  places: BoxPlaces;
  /** The box under the pointer changed, or (`click`) one was pressed; null: none. */
  box: { readonly id: number | null; readonly click: boolean };
}

/** The engine's end of one scene. Its canvas is the engine's from the start. */
export interface BoxEngineFrame {
  /** `f` null: the content is as it was, only the spec is another. */
  setBoxes(s: BoxesSpec, f: BoxFrame | null): void;
  /** `t`: 0 the plan, 1 standing; the caller moves it. */
  setBoxView(t: number, pose: BoxPose): void;
  /** The pointer, CSS px of the canvas; null: it isn't there. */
  point(at: { readonly x: number; readonly y: number } | null): void;
  /** Answered with `box`. */
  press(x: number, y: number): void;
  setTheme(t: 'dark' | 'light'): void;
  resize(cssWidth: number, cssHeight: number, dpr: number): void;
  onBox<E extends keyof BoxEvents>(e: E, cb: (ev: BoxEvents[E]) => void): () => void;
  /** Each picture that is on the canvas at the size asked for last. */
  onDrawn(cb: () => void): () => void;
  dispose(): void;
}

export interface BoxEngine {
  /** The `data-engine` value of its canvases. */
  readonly name: string;
  /** `restart`: the engine began again, make another frame on a new canvas; else no more 3D. */
  createBoxes(
    canvas: HTMLCanvasElement,
    id: string,
    onFail: (reason: string) => void,
  ): BoxEngineFrame;
}

/** Why a scene is refused: more than the engine takes (`what`: of what), content that it can't
 * draw (`what`: in words), or a plan without an extent. */
export type BoxRefusal =
  { readonly why: 'many' | 'wrong'; readonly what: string } | { readonly why: 'empty' };

const WRONG: BoxRefusal = { why: 'wrong', what: 'a number is missing or wrong' };

const finite = (a: ArrayLike<number> | undefined): boolean =>
  a === undefined || Array.prototype.every.call(a, Number.isFinite);

/** Places are numbers, sizes not below 0. */
function boxesOk(a: Float32Array | undefined): boolean {
  if (a === undefined) return true;
  // x, z, w, d, y, h.
  return a.every((v, i) => Number.isFinite(v) && (v >= 0 || i % 6 < 2 || i % 6 === 4));
}

const idOk = (id: number): boolean => Number.isInteger(id) && id >= 0 && id <= NO_BOX;

function specOk(s: BoxesSpec): boolean {
  const { span, home, corner = 0, selected, floors = [] } = s;
  return (
    finite([span.x0, span.z0, span.x1, span.z1, corner]) &&
    corner >= 0 &&
    (home === undefined || finite([home.yaw, home.pitch])) &&
    floors.every((f) => Number.isFinite(f.y)) &&
    s.labels.every((l) => idOk(l.id) && finite(l.at) && finite(l.stand)) &&
    (s.focus === null || s.focus.every(idOk)) &&
    (selected === undefined || selected === null || idOk(selected))
  );
}

/** Why a scene is refused; null: it isn't. The engine refuses the same (`dash-scene` `boxes.rs`) but
 * can't say so to the page: what it checks is checked here. */
export function boxesRefused(s: BoxesSpec, f: BoxFrame): BoxRefusal | null {
  const n = f.id.length;
  const m = f.ribbonPx.length;
  const many = (most: number, what: string): BoxRefusal => ({
    why: 'many',
    what: `${String(most)} ${what}`,
  });
  if (n > MAX_BOXES) return many(MAX_BOXES, 'boxes');
  if (m > MAX_RIBBONS) return many(MAX_RIBBONS, 'ribbons');
  if (s.labels.length > MAX_BOX_LABELS) return many(MAX_BOX_LABELS, 'labels');
  if ((s.floors?.length ?? 0) > MAX_FLOORS) return many(MAX_FLOORS, 'floors');
  const same =
    f.box.length === 6 * n &&
    (f.stand === undefined || f.stand.length === 6 * n) &&
    f.colour.length === n &&
    (f.bright === undefined || f.bright.length === n) &&
    f.ribbon.length === 12 * m &&
    (f.ribbonStand === undefined || f.ribbonStand.length === 12 * m) &&
    f.ribbonOf.length === 2 * m &&
    f.ribbonColour.length === m &&
    f.ribbonSpeed.length === m;
  if (!same) return { why: 'wrong', what: 'its parts don’t fit together' };
  const numbers =
    boxesOk(f.box) &&
    boxesOk(f.stand) &&
    [f.ribbon, f.ribbonStand, f.ribbonPx, f.ribbonSpeed].every(finite);
  if (!numbers || !specOk(s)) return WRONG;
  return s.span.x1 > s.span.x0 && s.span.z1 > s.span.z0 ? null : { why: 'empty' };
}

/** What of the spec the engine reads (`dash-scene` `BoxSpec`): places, not words. */
export function boxWire(s: BoxesSpec): unknown {
  return {
    span: [s.span.x0, s.span.z0, s.span.x1, s.span.z1],
    corner: s.corner ?? 0,
    under: s.ribbonsUnder === true,
    moving: s.moving,
    focus: s.focus,
    selected: s.selected ?? null,
    labels: s.labels.map(({ id, at, stand }) => ({ id, at, stand: stand ?? null })),
    floors: (s.floors ?? []).map(({ y }) => ({ y })),
    home: [s.home?.yaw ?? BOX_HOME.yaw, s.home?.pitch ?? BOX_HOME.pitch],
  };
}
