/** The time a double-click may take (the platforms' default), and how far its clicks may lie apart. */
const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_PX = 8;

/**
 * The click that opens or expands the sheet may be the first of a double-click on the chart, and the
 * sheet then lies under the pointer: until the double-click's time is over or the pointer has left
 * `press`, `el` takes no pointer (`data-opening`), so the second click reaches the chart, which
 * zooms out (INT §4.1; #847). Returns its early end; `onEnd` hears of every other.
 */
export function passDoubleClick(
  el: HTMLElement,
  press: { x: number; y: number } | null,
  onEnd?: () => void,
): () => void {
  let at = press;
  const onMove = (e: PointerEvent): void => {
    at ??= { x: e.clientX, y: e.clientY };
    if (Math.hypot(e.clientX - at.x, e.clientY - at.y) > DOUBLE_CLICK_PX) end();
  };
  const id = setTimeout(() => {
    end();
  }, DOUBLE_CLICK_MS);
  const stop = (): void => {
    clearTimeout(id);
    document.removeEventListener('pointermove', onMove, true);
    el.removeAttribute('data-opening');
  };
  const end = (): void => {
    stop();
    onEnd?.();
  };
  el.setAttribute('data-opening', '');
  document.addEventListener('pointermove', onMove, true);
  return stop;
}
