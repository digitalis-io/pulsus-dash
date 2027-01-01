/**
 * One scene of boxes on the page (ADR-0100), without React: gets the engine, makes the canvas, turns
 * the scene between the caller's 2D picture and standing, and moves it by hand. The flat picture
 * goes only once the engine's own, which is the same, is on the canvas, and comes back before that
 * one goes. Nothing is sent while nothing moves.
 *
 * | Trouble | Then |
 * |---|---|
 * | No engine, or it fails | `off` with the reason; the flat picture stays |
 * | The engine begins again, or WebGL2 takes over from WebGPU | the flat picture until a new canvas has the same scene in the same pose |
 */
import {
  type BoxEngine,
  type BoxEngineFrame,
  type BoxesSpec,
  type BoxFrame,
  type BoxPlaces,
  type BoxPose,
} from '../engine/boxes';
import type { ThemeName } from '../engine/api';
import { smooth } from '../engine/controller/morph';
import { reducedMotion } from '../theme/motion';
import { between, homeOf, moved, nearer, turned } from './boxCamera';
import { onFrame } from './useBoxCanvas';

/** From the plan to standing or back, ms. */
export const TURN_MS = 480;
/** Back to the pose it stood up in, ms. */
const HOME_MS = 300;
/** A press whose hand goes no further from where it came down is one on a box, px. */
const PRESS_PX = 4;
/** How much of the distance is left for 100 units of the wheel, and for a key. */
const WHEEL = 0.88;
const KEY = 0.8;
/** A line of the wheel (`deltaMode` 1), px. */
const LINE_PX = 16;
/** A step of the arrows, of the canvas's height. */
const STEP = 0.05;
/** How long the engine's picture is kept behind the flat one, for another turn, ms. */
const KEEP_MS = 15_000;

/** `flat`: the caller's picture; `shown`: the engine's, turning or standing. */
export type BoxState = 'flat' | 'waiting' | 'shown' | 'off';

export interface BoxRunHost {
  /** Where the canvas goes. */
  readonly stage: HTMLElement;
  readonly className: string;
  readonly id: string;
  readonly engine: () => Promise<BoxEngine | string>;
  readonly onState: (s: BoxState, reason: string | null) => void;
  /** Where the names go; `t`: how far it stands. */
  readonly onPlaces: (at: BoxPlaces, t: number) => void;
  readonly onHover: (id: number | null, at: { readonly x: number; readonly y: number }) => void;
  readonly onPress: (id: number | null) => void;
  readonly onDrawn: () => void;
}

export interface BoxContent {
  readonly spec: BoxesSpec;
  readonly frame: BoxFrame;
  readonly theme: ThemeName;
  /** Dashes may run: it is in sight and motion isn't reduced. */
  readonly runs: boolean;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** A pointer that is down: where it came down, and where it is. */
interface Hand {
  readonly from: Point;
  readonly at: Point;
}

export class BoxRun {
  private frame: BoxEngineFrame | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private state: BoxState = 'flat';
  private content: BoxContent | null = null;
  /** What the engine has. */
  private sent: BoxContent | null = null;
  private runs = false;
  private t = 0;
  private pose: BoxPose | null = null;
  private size: readonly [w: number, h: number, dots: number] = [0, 0, 1];
  private stopMotion: (() => void) | null = null;
  private places: BoxPlaces = [];
  private readonly hands = new Map<number, Hand>();
  /** A hand went further than a press. */
  private dragging = false;
  private at: Point = { x: 0, y: 0 };
  /** The page was told of a box under the pointer. */
  private told = false;
  private rest: ReturnType<typeof setTimeout> | undefined;
  private over: Point | null = null;
  private ended = false;
  private readonly offs: (() => void)[] = [];

  constructor(private readonly host: BoxRunHost) {
    this.listen();
  }

  /** What the page has now; its `pose` is where the scene goes. */
  update(c: BoxContent): void {
    const before = this.content;
    this.content = c;
    if (this.state === 'off') return;
    this.send();
    if (before?.spec.pose !== c.spec.pose) this.head();
  }

  resize(w: number, h: number): void {
    const dots = globalThis.devicePixelRatio || 1;
    if (w === this.size[0] && h === this.size[1] && dots === this.size[2]) return;
    this.size = [w, h, dots];
    this.frame?.resize(w, h, dots);
  }

  /** The page's content can't be shown: the flat picture, at once. */
  refuse(): void {
    this.stopMotion?.();
    this.unmake();
    this.t = 0;
    this.pose = null;
    this.content = null;
    if (this.state !== 'off') this.setState('flat');
  }

  /** A key of the standing scene; whether it was one. Bare arrows count only when `own`: the scene
   * itself has the focus, not something in it with arrows of its own. */
  key(key: string, shift: boolean, own: boolean): boolean {
    if (!this.stands() || this.pose === null) return false;
    const [w, h] = this.size;
    const step = STEP * h;
    const arrows: Partial<Record<string, readonly [number, number]>> = {
      ArrowLeft: [step, 0],
      ArrowRight: [-step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    const by = arrows[key];
    if (by !== undefined && shift) this.look(moved(this.pose, by[0], by[1], h));
    else if (by !== undefined && own) this.look(turned(this.pose, by[0], by[1]));
    else if (key === '+' || key === '=') this.look(nearer(this.pose, KEY, 0, 0, h));
    else if (key === '-') this.look(nearer(this.pose, 1 / KEY, 0, 0, h));
    else if (key === 'Home' && w > 0) this.goHome();
    else return false;
    return true;
  }

  dispose(): void {
    this.ended = true;
    clearTimeout(this.rest);
    this.stopMotion?.();
    for (const off of this.offs.splice(0)) off();
    this.unmake();
  }

  private stands(): boolean {
    return this.state === 'shown' && this.t === 1;
  }

  private setState(s: BoxState, reason: string | null = null): void {
    if (s === this.state) return;
    this.state = s;
    if (this.canvas !== null) this.canvas.style.visibility = s === 'shown' ? '' : 'hidden';
    // Nothing runs behind the flat picture, and after a while the engine's memory is given back.
    this.send();
    clearTimeout(this.rest);
    if (s === 'flat' && this.frame !== null) {
      this.rest = setTimeout(() => {
        this.unmake();
      }, KEEP_MS);
    }
    this.host.onState(s, reason);
  }

  /** Towards the pose that the page asks for. */
  private head(): void {
    const up = this.content?.spec.pose === 'stand';
    if (up && this.state === 'flat') {
      this.setState('waiting');
      void this.get();
    } else if (!up && this.state === 'waiting') {
      // It may have stood before its engine began again: the next turn starts from the 2D picture.
      this.t = 0;
      this.pose = null;
      this.setState('flat');
    } else if (this.state === 'shown') this.turn(up ? 1 : 0);
  }

  /** The frame for a scene that waits. The engine is asked for each time: it may have died since. */
  private async get(): Promise<void> {
    if (this.frame !== null) {
      this.sendView();
      return;
    }
    let got: BoxEngine | string;
    try {
      got = await this.host.engine();
    } catch {
      got = 'error';
    }
    if (!this.wantsFrame()) return;
    if (typeof got === 'string') this.setState('off', got);
    else this.make(got);
  }

  /** Not when the page turned back meanwhile, or turned twice and has its frame. */
  private wantsFrame(): boolean {
    return !this.ended && this.state === 'waiting' && this.frame === null;
  }

  private make(engine: BoxEngine): void {
    const canvas = document.createElement('canvas');
    canvas.className = this.host.className;
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.visibility = 'hidden';
    this.host.stage.prepend(canvas);
    this.canvas = canvas;
    canvas.dataset['engine'] = engine.name;
    let frame: BoxEngineFrame;
    try {
      frame = engine.createBoxes(canvas, this.host.id, (reason) => {
        if (this.frame === frame) this.failed(reason);
      });
    } catch {
      this.unmake();
      this.setState('off', 'surface');
      return;
    }
    this.frame = frame;
    this.sent = null;
    frame.onDrawn(() => {
      this.drawn();
    });
    frame.onBox('places', (at) => {
      this.places = at;
      this.host.onPlaces(at, this.t);
    });
    frame.onBox('box', ({ id, click }) => {
      if (click) this.host.onPress(id);
      else this.hover(id);
    });
    this.send();
    this.sendView();
    if (this.size[0] > 0) frame.resize(...this.size);
  }

  private unmake(): void {
    const { frame, canvas } = this;
    this.frame = null;
    this.canvas = null;
    frame?.dispose();
    canvas?.remove();
    this.letGo();
    this.over = null;
    if (this.told) this.hover(null);
  }

  private hover(id: number | null): void {
    this.told = id !== null;
    this.host.onHover(id, this.at);
  }

  private letGo(): void {
    this.hands.clear();
    this.dragging = false;
    delete this.host.stage.dataset['dragging'];
  }

  private failed(reason: string): void {
    this.unmake();
    this.stopMotion?.();
    if (reason !== 'restart' && reason !== 'tier') {
      this.setState('off', reason);
    } else if (this.state !== 'flat') {
      if (this.content?.spec.pose === 'stand') {
        this.setState('waiting');
        void this.get();
      } else {
        this.t = 0;
        this.pose = null;
        this.setState('flat');
      }
    }
  }

  private drawn(): void {
    if (this.state === 'waiting') {
      this.setState('shown');
      this.host.onPlaces(this.places, this.t);
      this.turn(1);
    } else if (this.state === 'shown' && this.t === 0 && this.content?.spec.pose === 'plan') {
      this.setState('flat');
    }
    this.host.onDrawn();
  }

  private send(): void {
    const { frame, content: c, sent } = this;
    if (frame === null || c === null) return;
    const runs = c.spec.moving && c.runs && this.state !== 'flat';
    if (c.theme !== sent?.theme) frame.setTheme(c.theme);
    if (c.spec !== sent?.spec || c.frame !== sent.frame || runs !== this.runs) {
      frame.setBoxes({ ...c.spec, moving: runs }, c.frame === sent?.frame ? null : c.frame);
    }
    this.sent = c;
    this.runs = runs;
  }

  private sendView(): void {
    if (this.content === null) return;
    this.pose ??= homeOf(this.content.spec);
    this.frame?.setBoxView(this.t, this.pose);
  }

  private look(p: BoxPose): void {
    this.stopMotion?.();
    this.pose = p;
    this.sendView();
  }

  /** Runs `step` from 0 to 1 in `ms`; at once without motion. */
  private move(ms: number, step: (k: number) => void): void {
    this.stopMotion?.();
    if (reducedMotion()) {
      step(1);
      return;
    }
    let from = NaN;
    const run = (now: number): void => {
      if (Number.isNaN(from)) from = now;
      const k = Math.min(1, (now - from) / ms);
      this.stopMotion = k < 1 ? onFrame(run) : null;
      step(smooth(k));
    };
    const cancel = onFrame(run);
    this.stopMotion = () => {
      cancel();
      this.stopMotion = null;
    };
  }

  private turn(to: 0 | 1): void {
    const from = this.t;
    if (from === to) {
      // Already there, but the flat picture waits for a draw.
      this.sendView();
      return;
    }
    this.point(null);
    this.letGo();
    // It stands up where the page has it now, not where it did last time.
    if (from === 0) this.pose = null;
    // Half a turn takes half the time.
    this.move(TURN_MS * Math.abs(to - from), (k) => {
      this.t = k === 1 ? to : from + (to - from) * k;
      if (this.t === 0) this.pose = null;
      this.sendView();
    });
  }

  private goHome(): void {
    const c = this.content;
    const from = this.pose;
    if (c === null || from === null) return;
    const home = homeOf(c.spec);
    this.move(HOME_MS, (k) => {
      this.pose = between(from, home, k);
      this.sendView();
    });
  }

  private point(at: Point | null): void {
    if (at === null && this.over === null) return;
    this.over = at;
    this.frame?.point(at);
  }

  private listen(): void {
    const el = this.host.stage;
    const on = <K extends keyof HTMLElementEventMap>(
      name: K,
      cb: (e: HTMLElementEventMap[K]) => void,
      o?: AddEventListenerOptions,
    ): void => {
      el.addEventListener(name, cb, o);
      this.offs.push(() => {
        el.removeEventListener(name, cb, o);
      });
    };
    // Another zoom or screen may leave the size as it is.
    const dots = (): void => {
      this.resize(el.clientWidth, el.clientHeight);
    };
    window.addEventListener('resize', dots);
    this.offs.push(() => {
      window.removeEventListener('resize', dots);
    });
    const place = (e: MouseEvent): Point => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    on('pointerdown', (e) => {
      if (!this.stands()) return;
      if (this.hands.size === 0) this.dragging = false;
      const p = place(e);
      this.hands.set(e.pointerId, { from: p, at: p });
      el.setPointerCapture(e.pointerId);
      if (e.button === 1) e.preventDefault();
    });
    on('pointermove', (e) => {
      const p = place(e);
      this.at = p;
      const was = this.hands.get(e.pointerId);
      if (was === undefined) {
        if (this.stands() && e.pointerType !== 'touch') this.point(p);
        return;
      }
      if (!this.dragging && Math.hypot(p.x - was.from.x, p.y - was.from.y) < PRESS_PX) return;
      this.dragging = true;
      this.drag(e, was.at, p);
    });
    const up = (e: PointerEvent): void => {
      if (!this.hands.delete(e.pointerId) || this.hands.size > 0) return;
      delete el.dataset['dragging'];
      if (this.dragging || e.type !== 'pointerup' || e.button !== 0) return;
      const p = place(e);
      this.frame?.press(p.x, p.y);
    };
    on('pointerup', up);
    on('pointercancel', up);
    on('pointerleave', () => {
      this.point(null);
    });
    on('contextmenu', (e) => {
      if (this.state === 'shown') e.preventDefault();
    });
    on('dblclick', () => {
      if (this.stands()) this.goHome();
    });
    on(
      'wheel',
      (e) => {
        if (!this.stands() || this.pose === null) return;
        e.preventDefault();
        const by = e.deltaY * (e.deltaMode === 1 ? LINE_PX : 1);
        this.near(WHEEL ** (-by / 100), place(e));
      },
      { passive: false },
    );
  }

  private near(factor: number, p: Point): void {
    if (this.pose === null) return;
    const [w, h] = this.size;
    this.look(nearer(this.pose, factor, p.x - w / 2, p.y - h / 2, h));
  }

  /** One hand turns, or moves with Shift or another button; two move and bring near. */
  private drag(e: PointerEvent, was: Point, p: Point): void {
    if (this.pose === null) return;
    const [dx, dy] = [p.x - was.x, p.y - was.y];
    this.host.stage.dataset['dragging'] = '';
    this.point(null);
    const other = [...this.hands].find(([id]) => id !== e.pointerId)?.[1].at;
    this.hands.set(e.pointerId, { from: was, at: p });
    const h = this.size[1];
    if (other !== undefined) {
      const [a, b] = [
        Math.hypot(was.x - other.x, was.y - other.y),
        Math.hypot(p.x - other.x, p.y - other.y),
      ];
      this.pose = moved(this.pose, dx / 2, dy / 2, h);
      this.near(b > 0 ? a / b : 1, { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 });
    } else if (e.shiftKey || (e.buttons & 6) !== 0) this.look(moved(this.pose, dx, dy, h));
    else this.look(turned(this.pose, dx, dy));
  }
}
