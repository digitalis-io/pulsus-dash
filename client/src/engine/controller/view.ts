/**
 * The view controller (#69 Part 1, plan §3.6; ADR-0041): the 2D ↔ 3D state machine of an engine
 * frame, on the main thread (ADR-0030).
 */
import type { Pose, Stage3d } from './view3dMath';

export interface ViewRecord {
  readonly mode: 'flat' | 'morph' | 'orbit';
  readonly t: number;
  readonly p: number;
  readonly pose: Pose;
}

export interface ViewClock {
  now(): number;
  frame(cb: (t: number) => void): number;
  cancel(id: number): void;
}

export interface ViewHost {
  send(r: ViewRecord): void;
  emit(s: { readonly view: '2d' | '3d'; readonly p: number }): void;
  stage(): Stage3d | null;
  lanes(): number;
}

export interface ViewOptions {
  readonly clock: ViewClock;
  readonly reducedMotion: () => boolean;
}

export class ViewController {
  constructor(
    private readonly host: ViewHost,
    private readonly o: ViewOptions,
  ) {}

  state(): { view: '2d' | '3d'; p: number } {
    return { view: '2d', p: 0 };
  }

  toggle(): void {}

  set(view: '2d' | '3d', motion: 'morph' | 'cut'): void {
    void view;
    void motion;
  }

  hold(apply: () => void): boolean {
    void apply;
    return false;
  }

  orbit(dx: number, dy: number): void {
    void dx;
    void dy;
  }

  wheel(x: number, y: number, deltaY: number): void {
    void x;
    void y;
    void deltaY;
  }

  reset(): void {}

  dispose(): void {
    void this.host;
    void this.o;
  }
}
