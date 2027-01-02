/**
 * Where the mouse is, for a chart that is drawn under it while it doesn't move: until then the chart's loading cover
 * has the pointer's events, and after a reload there are none at all before the mouse moves. So the page follows the
 * mouse from its start, and takes its place along over a reload. The next event puts right what changed meanwhile.
 */
import type { Point } from './controller/stage';

const KEY = 'pulsus-dash.pointer';

/** In the window; null: outside, a finger, or not known. */
let last: Point | null = null;
/** The charts that took the mouse's place from here, until the browser tells them of it or something else has it. */
const resting = new Map<HTMLCanvasElement, () => void>();

const isCoverOf = (el: Element | null, canvas: HTMLCanvasElement): boolean =>
  el?.closest('[data-chart-pending]')?.parentElement?.contains(canvas) === true;

/** The mouse is over `target`; null: over nothing of the page. */
function tell(target: Element | null): void {
  for (const [canvas, gone] of resting) {
    if (isCoverOf(target, canvas)) continue;
    resting.delete(canvas);
    if (target !== canvas) gone();
  }
}

function stored(s: () => Storage): Point | null {
  try {
    const text = s().getItem(KEY);
    s().removeItem(KEY);
    const v = JSON.parse(text ?? 'null') as Partial<Record<'x' | 'y', unknown>> | null;
    return typeof v?.x === 'number' && typeof v.y === 'number' ? { x: v.x, y: v.y } : null;
  } catch {
    return null;
  }
}

/** Once, as the page starts. Returns the end of it. */
export function followPointer(
  isReload = (performance.getEntriesByType('navigation')[0] as { type?: string } | undefined)
    ?.type === 'reload',
  storage: () => Storage = () => sessionStorage,
): () => void {
  const kept = stored(storage);
  last = isReload ? kept : null;
  const ac = new AbortController();
  const on = (type: string, f: (e: PointerEvent) => void): void => {
    addEventListener(type, f as EventListener, { capture: true, passive: true, signal: ac.signal });
  };
  const at = (e: PointerEvent): void => {
    last = e.pointerType === 'touch' ? null : { x: e.clientX, y: e.clientY };
    tell(e.target instanceof Element ? e.target : null);
  };
  on('pointerover', at);
  on('pointermove', at);
  on('pointerout', (e) => {
    if (e.relatedTarget !== null) return;
    last = null;
    tell(null);
  });
  on('pagehide', () => {
    try {
      if (last !== null) storage().setItem(KEY, JSON.stringify(last));
    } catch {
      // Blocked: the chart waits for the mouse to move.
    }
  });
  return () => {
    ac.abort();
    last = null;
    resting.clear();
  };
}

/**
 * The point of the canvas under the mouse, if nothing but the chart's own loading cover lies over it there. A canvas that the
 * browser never told of the mouse doesn't hear it leave either: then `gone` is called.
 */
export function pointerOn(canvas: HTMLCanvasElement, gone: () => void): Point | null {
  if (last === null) return null;
  const top = document.elementFromPoint(last.x, last.y);
  if (top !== canvas && !isCoverOf(top, canvas)) return null;
  resting.set(canvas, gone);
  const r = canvas.getBoundingClientRect();
  return { x: last.x - r.left, y: last.y - r.top };
}
