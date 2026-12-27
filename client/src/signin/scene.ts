/**
 * The scene behind the sign-in card (#60): ridges of an invented signal in perspective, drifting one
 * ridge nearer in six seconds. The dark theme is a night lit by the signal itself, the light one a pale
 * morning in blue ink. A 2D canvas, so nothing of the chart engine loads here. At most 30 frames a
 * second, none while the page is hidden; still under reduced motion and once somebody types.
 */
import { reducedMotion, subscribeMotion } from '../theme/motion';

type Rgba = readonly [number, number, number, number];

const DRIFT_MS = 6000;
const FRAME_MS = 1000 / 30;
/** The nearest ridges whose crests catch the light. */
const LIT = 10;

/** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`: a build writes the short form where it can. */
export function parse(hex: string): Rgba {
  const long = hex.length < 6 ? hex.replace(/[^#]/g, '$&$&') : hex;
  const n = (i: number): number => parseInt(long.slice(i, i + 2), 16);
  return [n(1), n(3), n(5), long.length > 7 ? n(7) / 255 : 1];
}

const css = ([r, g, b, a]: Rgba, alpha = 1): string =>
  `#${[r, g, b, a * alpha * 255].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const mix = (a: Rgba, b: Rgba, t: number): Rgba => [
  lerp(a[0], b[0], t),
  lerp(a[1], b[1], t),
  lerp(a[2], b[2], t),
  lerp(a[3], b[3], t),
];

/** A fixed random number in 0..1 for a lattice point. */
function lattice(x: number, y: number): number {
  let n = Math.imul(x, 374761393) ^ Math.imul(y, 668265263);
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function noise(x: number, y: number): number {
  const [i, j] = [Math.floor(x), Math.floor(y)];
  const ease = (t: number): number => t * t * (3 - 2 * t);
  const [u, v] = [ease(x - i), ease(y - j)];
  return lerp(
    lerp(lattice(i, j), lattice(i + 1, j), u),
    lerp(lattice(i, j + 1), lattice(i + 1, j + 1), u),
    v,
  );
}

/** The signal of ridge `k` at `x`, 0..1: slow swells, and bursts that last for some ridges. */
function signal(x: number, k: number): number {
  const swell = noise(x * 1.1 + 7, k * 0.09);
  const burst = noise(x * 2.3 + 31, k * 0.13) ** 3;
  const grain = noise(x * 13, k * 0.7) * 0.6 + noise(x * 29, k * 1.3) * 0.4;
  return Math.min(1, 0.26 * swell ** 2 + 1.2 * burst * (0.72 + 0.28 * grain) + 0.05 * grain);
}

interface Look {
  readonly dark: boolean;
  readonly sky: readonly [Rgba, Rgba];
  readonly fill: readonly [Rgba, Rgba];
  readonly line: readonly [Rgba, Rgba];
  readonly crest: Rgba;
  readonly shade: Rgba;
  readonly page: Rgba;
}

function look(phone: boolean): Look {
  const root = getComputedStyle(document.documentElement);
  const v = (name: string): Rgba => parse(root.getPropertyValue(name).trim());
  const dark = document.documentElement.dataset['theme'] !== 'light';
  const thin = (c: Rgba, a: number): Rgba => [c[0], c[1], c[2], a];
  return {
    dark,
    sky: dark ? [v('--canvas'), v('--scene-top')] : [v('--scene-floor'), v('--scene-top')],
    fill: [v('--scene-top'), v('--ramp-2')],
    line: [thin(v('--ramp-3'), dark ? 0.35 : 0.5), v(dark ? '--ramp-7' : '--ramp-6')],
    crest: v('--ramp-9'),
    shade: v('--scene-vignette'),
    page: v(phone ? '--surface-1' : '--canvas'),
  };
}

function draw(c: CanvasRenderingContext2D, w: number, hgt: number, at: number, l: Look): void {
  const band = hgt < 240;
  const horizon = band ? Math.min(60, hgt * 0.42) : hgt * 0.46;
  const ridges = band ? 18 : 40;
  const size = band ? 0.62 : 1;
  const sky = c.createLinearGradient(0, 0, 0, horizon);
  sky.addColorStop(0, css(l.sky[0]));
  sky.addColorStop(1, css(l.sky[1]));
  c.fillStyle = sky;
  c.fillRect(0, 0, w, hgt);

  const [step, part] = [Math.floor(at), at - Math.floor(at)];
  const points = Math.max(80, Math.ceil(w / 5));
  let y = horizon;
  for (let i = -1; i < ridges; i++) {
    const f = Math.max(0, (i + part) / (ridges - 1));
    // The ridge at the back comes out of the haze.
    const shown = i < 0 ? part : 1;
    const apart = lerp(5, 36, f * f) * size;
    y += i < 0 ? apart * part : apart;
    const tall = lerp(12, 130, f ** 1.1) * size;
    const wide = lerp(3.4, 1.15, f);
    const xs = (p: number): number => (p / points) * w;
    const ys: number[] = [];
    for (let p = 0; p <= points; p++) {
      const x = ((p / points - 0.5) * w) / 620;
      ys.push(y - tall * signal(x * wide + 40, i - step));
    }
    const trace = (dy: number): void => {
      c.beginPath();
      ys.forEach((v, p) => {
        if (p === 0) c.moveTo(0, v + dy);
        else c.lineTo(xs(p), v + dy);
      });
    };
    trace(0);
    c.lineTo(w, hgt);
    c.lineTo(0, hgt);
    c.closePath();
    const fill = mix(l.fill[0], l.fill[1], f * (l.dark ? 0.55 : 0.8));
    const body = c.createLinearGradient(0, y - tall, 0, y + 120 * size);
    body.addColorStop(0, css(fill, shown));
    body.addColorStop(1, css(l.fill[0], shown));
    c.fillStyle = body;
    c.fill();
    if (!l.dark) {
      trace(3);
      c.lineWidth = 5;
      c.strokeStyle = css(l.shade, 0.7 * f * shown);
      c.stroke();
    }
    trace(0);
    c.lineWidth = lerp(0.75, 1.5, f);
    c.lineJoin = 'round';
    c.strokeStyle = css(mix(l.line[0], l.line[1], f ** 0.8), shown);
    c.stroke();
    if (l.dark && i >= ridges - LIT) {
      // Only where the signal is high for a stretch: the light lies on the crests, not on the grain.
      c.beginPath();
      let from = -1;
      for (let p = 0; p <= points + 1; p++) {
        const high = p <= points && y - (ys[p] ?? y) > tall * 0.42;
        if (high && from < 0) from = p;
        if (high || from < 0) continue;
        if (p - from >= 10) {
          c.moveTo(xs(from), (ys[from] ?? y) - 1);
          for (let q = from + 1; q < p; q++) c.lineTo(xs(q), (ys[q] ?? y) - 1);
        }
        from = -1;
      }
      c.strokeStyle = css(l.crest, 0.6);
      c.stroke();
      // And glows a little.
      c.lineWidth = 5;
      c.strokeStyle = css(l.crest, 0.07);
      c.stroke();
    }
  }

  // Into the page at the edges.
  const fade = (x0: number, y0: number, x1: number, y1: number, a: number): void => {
    const g = c.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, css(l.page, a));
    g.addColorStop(1, css(l.page, 0));
    c.fillStyle = g;
    c.fillRect(0, 0, w, hgt);
  };
  const side = Math.min(w * 0.22, 320);
  fade(0, 0, side, 0, 0.92);
  fade(w, 0, w - side, 0, 0.92);
  fade(0, hgt, 0, hgt - Math.min(hgt * 0.3, 200), 1);
}

export interface Scene {
  /** It stands still from now on. */
  hold(): void;
  destroy(): void;
}

export function startScene(canvas: HTMLCanvasElement): Scene {
  const c = canvas.getContext('2d');
  if (c === null || matchMedia('(forced-colors: active)').matches) {
    canvas.remove();
    return { hold: () => undefined, destroy: () => undefined };
  }
  // As `signin.module.css`: the band at the top of a phone ends in the card's own surface.
  const phone = matchMedia('(max-width: 479px)');
  let colours = look(phone.matches);
  const recolour = (): void => {
    colours = look(phone.matches);
  };
  phone.addEventListener('change', recolour);
  let held = false;
  let frame = 0;
  let last = 0;
  /** In ridges. */
  let at = 0;
  const paint = (): void => {
    const scale = Math.min(devicePixelRatio, 2);
    const { clientWidth: w, clientHeight: hgt } = canvas;
    if (w === 0 || hgt === 0) return;
    const [pw, ph] = [Math.round(w * scale), Math.round(hgt * scale)];
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    c.setTransform(scale, 0, 0, scale, 0, 0);
    draw(c, w, hgt, at, colours);
  };
  const tick = (now: number): void => {
    frame = requestAnimationFrame(tick);
    if (now - last < FRAME_MS - 2) return;
    // After a pause it goes on from where it was.
    if (last !== 0) at += Math.min(now - last, 100) / DRIFT_MS;
    last = now;
    paint();
  };
  const run = (): void => {
    cancelAnimationFrame(frame);
    last = 0;
    if (!held && !reducedMotion()) frame = requestAnimationFrame(tick);
  };
  const resized = new ResizeObserver(paint);
  resized.observe(canvas);
  const off = subscribeMotion(run);
  paint();
  run();
  return {
    hold() {
      held = true;
      run();
    },
    destroy() {
      cancelAnimationFrame(frame);
      resized.disconnect();
      phone.removeEventListener('change', recolour);
      off();
    },
  };
}
