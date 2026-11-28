/**
 * The one zoom origin of every surface a click opens (#282): dialogs, popovers, menus, Select
 * lists, the panel editor, full screen and the Inspector zoom open from the element that was
 * pressed and close back into it (FLIP, transform and opacity only).
 *
 * The trigger sets the origin: a capture-phase listener notes the last press (a pointer down, or
 * Enter or Space) on the nearest origin element (`[data-zoom-origin]` or an interactive role); a
 * press inside `[data-zoom-point]` (a chart's surface) notes the pressed point instead. A trigger
 * may also note an origin itself (`noteZoomOrigin`). The overlay reads it as it opens
 * (`lastZoomOrigin`) and again as it closes (`zoomRect`: null once the origin is gone or off
 * screen, so the close is a plain fade).
 */

/** A viewport rect, in CSS px. */
export interface ZoomRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** What a surface zooms from: an element, or a point on it (a chart mark). */
export interface ZoomOrigin {
  readonly el: Element;
  /** The pressed point, for a `[data-zoom-point]` surface; null: the element's own rect. */
  readonly point: ZoomRect | null;
}

/** The smallest scale a zoom starts from (a point at the origin's centre). */
export const ZOOM_MIN_SCALE = 0.04;
/** A press older than this is no surface's origin (a surface opened later opens from the centre). */
export const ORIGIN_TTL_MS = 2_000;

const ORIGIN_SELECTOR = [
  '[data-zoom-origin]',
  'button',
  'a[href]',
  'summary',
  'input',
  'select',
  'textarea',
  '[role="button"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="row"]',
  '[role="tab"]',
  '[role="link"]',
  '[role="combobox"]',
].join(', ');

let noted: { origin: ZoomOrigin; at: number } | null = null;
const installed = new WeakSet<Document>();

const now = (): number => globalThis.performance.now();

/** Notes `origin` as the next surface's origin (a trigger that opens one without a press). */
export function noteZoomOrigin(origin: ZoomOrigin | null, at: number = now()): void {
  noted = origin === null ? null : { origin, at };
}

/** The origin of a press on `target`, at (`x`, `y`) for a pointer; null off any element. */
export function originOfPress(
  target: EventTarget | null,
  x?: number,
  y?: number,
): ZoomOrigin | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest(ORIGIN_SELECTOR);
  const surface = x === undefined || y === undefined ? null : target.closest('[data-zoom-point]');
  // A control inside the surface (a stat's button) is its own origin.
  if (
    surface !== null &&
    x !== undefined &&
    y !== undefined &&
    !(el !== null && surface.contains(el))
  ) {
    return { el: surface, point: { x, y, w: 0, h: 0 } };
  }
  return { el: el ?? target, point: null };
}

/** Notes every press in `doc` (idempotent per document). */
export function installZoomOriginTracker(doc: Document): void {
  if (installed.has(doc)) return;
  installed.add(doc);
  doc.addEventListener(
    'pointerdown',
    (e) => {
      noteZoomOrigin(originOfPress(e.target, e.clientX, e.clientY));
    },
    true,
  );
  doc.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' || e.key === ' ') noteZoomOrigin(originOfPress(e.target));
    },
    true,
  );
}

if (typeof document !== 'undefined') installZoomOriginTracker(document);

/** The last noted origin, if it is recent and still in the document. */
export function lastZoomOrigin(at: number = now()): ZoomOrigin | null {
  if (noted === null || at - noted.at > ORIGIN_TTL_MS) return null;
  return noted.origin.el.isConnected ? noted.origin : null;
}

/** An element as an origin, or null for none, the body or the root. */
export function elementOrigin(el: Element | null): ZoomOrigin | null {
  if (el === null || el === el.ownerDocument.body || el === el.ownerDocument.documentElement) {
    return null;
  }
  return { el, point: null };
}

/** The origin's rect now; null when it left the document, has no box or is off screen. */
export function zoomRect(o: ZoomOrigin | null): ZoomRect | null {
  if (o === null || !o.el.isConnected) return null;
  const r = o.el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  const vw = globalThis.innerWidth;
  const vh = globalThis.innerHeight;
  if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return null;
  if (o.point !== null) {
    const p = o.point;
    return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom ? p : null;
  }
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/** A surface's layout box in the viewport (transforms ignored, so a running zoom does not skew it). */
export interface LayoutBox {
  readonly left: number;
  readonly top: number;
  readonly w: number;
  readonly h: number;
}

export function layoutBox(el: HTMLElement): LayoutBox {
  let left = el.offsetLeft;
  let top = el.offsetTop;
  let p = el.offsetParent;
  while (p instanceof HTMLElement) {
    left += p.offsetLeft + p.clientLeft;
    top += p.offsetTop + p.clientTop;
    p = p.offsetParent;
  }
  // A chain that reaches the document is in page coordinates.
  if (getComputedStyle(el).position !== 'fixed') {
    left -= globalThis.scrollX;
    top -= globalThis.scrollY;
  }
  return { left, top, w: el.offsetWidth, h: el.offsetHeight };
}

/** A length as a percentage of the surface's own box (what `translate` resolves `%` against). */
const pct = (n: number, of: number): string => `${((n / of) * 100).toFixed(2)}%`;

/**
 * The zoom start (FLIP): the translate from the box's centre to the origin's centre and the scale
 * that fits the box in the origin, at least `ZOOM_MIN_SCALE`; null without an origin or a box.
 */
export function zoomVars(box: LayoutBox, from: ZoomRect | null): Record<string, string> | null {
  if (from === null || box.w === 0 || box.h === 0) return null;
  const dx = from.x + from.w / 2 - (box.left + box.w / 2);
  const dy = from.y + from.h / 2 - (box.top + box.h / 2);
  const scale = Math.min(1, Math.max(ZOOM_MIN_SCALE, Math.min(from.w / box.w, from.h / box.h)));
  return {
    '--zoom-x': pct(dx, box.w),
    '--zoom-y': pct(dy, box.h),
    '--zoom-scale': scale.toFixed(3),
    '--zoom-transform-origin': '50% 50%',
  };
}

const ZOOM_PROPS = ['--zoom-x', '--zoom-y', '--zoom-scale', '--zoom-transform-origin'] as const;

/** Sets the zoom start on `el` from `from`, or clears it (the surface's own fallback). */
export function placeZoom(el: HTMLElement, from: ZoomRect | null): boolean {
  const vars = zoomVars(layoutBox(el), from);
  for (const k of ZOOM_PROPS) {
    if (vars === null) el.style.removeProperty(k);
    else el.style.setProperty(k, vars[k] ?? '');
  }
  return vars !== null;
}
