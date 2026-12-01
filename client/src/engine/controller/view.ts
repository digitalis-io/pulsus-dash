/**
 * The view controller (#69 Part 1, plan §3.6; ADR-0044, ADR-0030): the 2D ↔ 3D state machine of an
 * engine frame, on the main thread. It sends the engine one View record per animation frame while
 * the view moves: `flat`, the `morph` (eased progress t, linear p, toward the default pose) or the
 * `orbit` (a pose). The worker draws the same instances under the new view (plan §3.1).
 *
 * | State | Input | Next |
 * |---|---|---|
 * | 2D | `T`, the button | morph in over `motion.morph-3d` (300 ms, `easing-smooth`); reduced motion: 3D next frame |
 * | morphing | `T`, Esc | reverse from the current p |
 * | morphing | new data | held, then applied at the morph's end (T27-012) |
 * | 3D | `T`, the button, Esc | morph out (reduced motion: 2D next frame) |
 * | 3D | drag / right or middle drag | orbit (pitch −10°…89°) / pan the target |
 * | 3D | wheel | dolly along the pointer's ray, its z = 0 point kept under it (T02-021) |
 * | 3D | double-click | the default pose (VIZ-078) |
 *
 * The Waterfall look's camera is fixed to the oblique pose (owner decision 2026-11-30, T27 §4.3):
 * there drag, wheel (and pinch) and the double-click do nothing; the Perspective look moves.
 */
import { motion } from '../../styles/tokens';
import { bezier } from './morph';
import {
  PITCH_MAX,
  PITCH_MIN,
  basis,
  floorPose,
  obliquePose,
  dollyAbout,
  rayToPlane,
  type Pose,
  type Stage3d,
} from './view3dMath';

export const MORPH_3D_MS: number = motion['morph-3d'];
const ease = bezier(motion['easing-smooth']);

export interface ViewRecord {
  readonly mode: 'flat' | 'morph' | 'orbit';
  /** The eased progress (the camera's). */
  readonly t: number;
  /** The linear progress (the lane and plane fades). */
  readonly p: number;
  readonly pose: Pose;
}

export interface ViewClock {
  now(): number;
  frame(cb: (t: number) => void): number;
  cancel(id: number): void;
}

export interface ViewHost {
  /** The record to the engine frame. */
  send(r: ViewRecord): void;
  /** The `view3d` event. */
  emit(s: { readonly view: '2d' | '3d'; readonly p: number; readonly style: View3dStyle }): void;
  /** The frame's plot on its canvas, and its 3D box's depth; null before the first draw. */
  stage(): (Stage3d & { readonly depth?: number }) | null;
  /** Lanes of the frame's 3D form (its box's depth when the stage has none). */
  lanes(): number;
}

/**
 * The 3D view's look (owner decision 2026-11-30; T27 §4.3): the oblique waterfall (the default)
 * or the perspective view on a level floor.
 */
export type View3dStyle = 'waterfall' | 'perspective';

/** The default pose of `style` for the stage and box depth. */
export function stylePose(style: View3dStyle, s: Stage3d, depth: number): Pose {
  return style === 'waterfall' ? obliquePose(s, depth) : floorPose(s, depth);
}

export interface ViewOptions {
  readonly clock: ViewClock;
  readonly reducedMotion: () => boolean;
}

/** The world box's depth of `lanes` lanes (dash-scene `box_depth`). */
export function boxDepth(lanes: number): number {
  if (lanes <= 1) return 0.25;
  return Math.min(1.6, Math.max(0.5, 0.18 * lanes)) + 0.4 * Math.log(Math.max(lanes / 9, 1));
}

const FALLBACK_STAGE: Stage3d = {
  css: { w: 1000, h: 600 },
  plot: { x: 0, y: 0, width: 1000, height: 600 },
};

/** Radians of orbit per CSS px of drag. */
const ORBIT_PER_PX = Math.PI / 600;
/** The dolly per wheel notch (100 px of deltaY). */
const DOLLY_PER_100 = 0.88;

export class ViewController {
  /** The linear progress: 0 in 2D, 1 in 3D. */
  private p = 0;
  /** Where the morph is heading: 1 (in) or 0 (out); null: at rest. */
  private dir: 0 | 1 | null = null;
  private last = 0;
  private raf: number | null = null;
  /** The orbit's pose once in 3D, and the default it was fitted to. */
  private pose: Pose | null = null;
  private home: Pose | null = null;
  /**
   * The 3D end of the running morph, fixed when it starts: the default pose for a morph in, the
   * pose on screen for a morph out; a reversal keeps it, so the picture never jumps.
   */
  private target: Pose | null = null;
  private dirty = false;
  private readonly held: (() => void)[] = [];
  private disposed = false;
  private look: View3dStyle = 'waterfall';

  constructor(
    private readonly host: ViewHost,
    private readonly o: ViewOptions,
  ) {}

  state(): { view: '2d' | '3d'; p: number; style: View3dStyle } {
    return { view: this.view(), p: this.p, style: this.look };
  }

  /**
   * The Waterfall / Perspective toggle: the look's default pose becomes the reset pose, and the
   * view moves there at once in 3D (from 2D the next morph heads there).
   */
  setStyle(style: View3dStyle): void {
    if (this.disposed || style === this.look) return;
    this.look = style;
    const s = this.host.stage();
    const depth = s?.depth ?? boxDepth(this.host.lanes());
    this.home = stylePose(style, s ?? FALLBACK_STAGE, depth);
    if (this.dir === null) {
      this.pose = this.home;
    } else if (this.dir === 1) {
      this.target = this.home;
      this.pose = this.home;
    }
    this.changed();
  }

  /** 3D while in 3D or heading there. */
  private view(): '2d' | '3d' {
    if (this.dir !== null) return this.dir === 1 ? '3d' : '2d';
    return this.p >= 1 ? '3d' : '2d';
  }

  /** `T` or the button: to the other view. */
  toggle(): void {
    this.set(this.view() === '3d' ? '2d' : '3d', 'morph');
  }

  /** Esc: back to 2D (a no-op in 2D at rest). */
  escape(): boolean {
    if (this.view() === '2d' && this.dir === null) return false;
    this.set('2d', 'morph');
    return true;
  }

  set(view: '2d' | '3d', how: 'morph' | 'cut'): void {
    if (this.disposed) return;
    const to: 0 | 1 = view === '3d' ? 1 : 0;
    if (to === 1 && this.pose === null) this.fit();
    if (this.dir === null && this.p === to) return;
    const cut = how === 'cut' || this.o.reducedMotion();
    // Already heading there: the running morph keeps its clock (asked again on every re-render of
    // a host, a restart would stall it; owner bug 2026-12-01).
    if (!cut && this.dir === to) return;
    // A morph starting from rest fixes its 3D end; a reversal keeps the running one's.
    if (this.dir === null) this.target = to === 1 && this.p === 0 ? this.home : this.pose;
    if (cut) {
      this.dir = null;
      this.p = to;
      this.settle();
      this.dirty = true;
      this.request();
      return;
    }
    this.dir = to;
    this.last = this.o.clock.now();
    this.request();
  }

  /** The pose on screen at rest in 3D (null otherwise): the lane pick's. */
  restingPose(): Pose | null {
    return this.dir === null && this.p >= 1 ? this.pose : null;
  }

  /** Data during a morph: held to its end (T27-012); true when held. */
  hold(apply: () => void): boolean {
    if (this.dir === null) return false;
    this.held.push(apply);
    return true;
  }

  /** The camera does not move: the Waterfall look (owner decision 2026-11-30). */
  cameraFixed(): boolean {
    return this.look === 'waterfall';
  }

  /** A left drag: yaw and pitch (pitch kept in −10°…89°). */
  orbit(dx: number, dy: number): void {
    const p = this.pose;
    if (p === null || this.p < 1 || this.cameraFixed()) return;
    const pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, p.pitch - dy * ORBIT_PER_PX));
    this.pose = { ...p, yaw: p.yaw + dx * ORBIT_PER_PX, pitch };
    this.changed();
  }

  /** A right or middle drag: the target moves in the view plane, with the pointer. */
  pan(dx: number, dy: number): void {
    const p = this.pose;
    const s = this.stage();
    if (p === null || this.p < 1 || this.cameraFixed()) return;
    const { r, u } = basis(p);
    const k =
      (2 *
        (p.projection.kind === 'perspective' || p.projection.kind === 'upright'
          ? p.distance * Math.tan(p.projection.fovY / 2)
          : p.projection.halfHeight)) /
      s.plot.height;
    const t = p.target;
    this.pose = {
      ...p,
      target: [
        t[0] - (r[0] * dx - u[0] * dy) * k,
        t[1] - (r[1] * dx - u[1] * dy) * k,
        t[2] - (r[2] * dx - u[2] * dy) * k,
      ],
    };
    this.changed();
  }

  /** A wheel: dolly along the pointer's ray, its z = 0 point staying under the pointer. */
  wheel(x: number, y: number, deltaY: number): void {
    const p = this.pose;
    if (p === null || this.p < 1 || this.cameraFixed()) return;
    const s = this.stage();
    const h = rayToPlane(p, s, { x, y });
    const factor = DOLLY_PER_100 ** (-deltaY / 100);
    const next =
      h === null
        ? dollyAbout(p, [p.target[0], p.target[1], p.target[2]], factor)
        : dollyAbout(p, h, factor);
    if (
      (next.projection.kind === 'perspective' || next.projection.kind === 'upright') &&
      next.distance < 0.05
    )
      return;
    this.pose = next;
    this.changed();
  }

  /** A double-click: the default pose. */
  reset(): void {
    if (this.home === null || this.p < 1 || this.cameraFixed()) return;
    this.pose = this.home;
    this.changed();
  }

  dispose(): void {
    this.disposed = true;
    if (this.raf !== null) this.o.clock.cancel(this.raf);
    this.raf = null;
    this.held.length = 0;
  }

  private stage(): Stage3d {
    return this.host.stage() ?? FALLBACK_STAGE;
  }

  /** The default pose for the frame's box (its depth from the stage, else from its lanes). */
  private fit(): void {
    const s = this.host.stage();
    const depth = s?.depth ?? boxDepth(this.host.lanes());
    this.home = stylePose(this.look, s ?? FALLBACK_STAGE, depth);
    this.pose = this.home;
  }

  private changed(): void {
    this.dirty = true;
    this.request();
  }

  private request(): void {
    if (this.raf !== null || this.disposed) return;
    this.raf = this.o.clock.frame((now) => {
      this.raf = null;
      this.tick(now);
    });
  }

  private tick(now: number): void {
    if (this.disposed) return;
    if (this.dir !== null) {
      // Never backwards: a frame's time can be behind the clock a reversal read.
      const step = Math.max(0, now - this.last) / MORPH_3D_MS;
      this.last = Math.max(this.last, now);
      this.p = this.dir === 1 ? Math.min(1, this.p + step) : Math.max(0, this.p - step);
      if (this.p === this.dir) this.dir = null;
      this.send();
      if (this.dir !== null) {
        this.request();
        return;
      }
      this.settle();
      this.release();
      return;
    }
    if (this.dirty || this.p === 0 || this.p === 1) {
      this.dirty = false;
      this.send();
    }
    // A cut (or a morph ended by one) leaves nothing held.
    this.release();
  }

  /** At rest: in 3D the orbit continues from the morph's end; back in 2D the next 3D is the default. */
  private settle(): void {
    if (this.p >= 1) this.pose = this.target ?? this.pose;
    else if (this.p <= 0) this.pose = this.home;
    this.target = null;
  }

  private send(): void {
    const pose = this.pose ?? stylePose(this.look, this.stage(), boxDepth(this.host.lanes()));
    const p = this.p;
    const mode = p <= 0 ? 'flat' : p >= 1 ? 'orbit' : 'morph';
    const t = mode === 'morph' ? ease(p) : p;
    // A morph runs between 2D and its fixed 3D end (the default pose in, the pose on screen out).
    const target = mode === 'morph' ? (this.target ?? pose) : pose;
    this.host.send({ mode, t, p, pose: target });
    this.host.emit({ view: this.view(), p, style: this.look });
  }

  private release(): void {
    for (const apply of this.held.splice(0)) apply();
  }
}
