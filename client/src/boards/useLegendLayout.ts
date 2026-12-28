/**
 * A board panel legend's layout (plan #64 Part B §3.9, §4.5; #888): `legendLayout` of the observed content box of
 * the panel's frame stack. One `ResizeObserver` per attached stack (content box), as `useElementWidth`; the stack
 * fills the panel body, so the legend's own layout does not change it. The width is kept only for a legend that may
 * stand beside the chart: a panel whose legend is below is not drawn again as its width changes.
 *
 * The stack is also measured once when it attaches, in the commit, so the layout is final before
 * the panel's chart mounts: `measured` turns true then, and the chart that waits for it is sized
 * once and draws in its first frame (#90, ADR-0019).
 */
import { useCallback, useState, type RefCallback } from 'react';
import { legendLayout, type LegendBox, type LegendLayout, type PanelLegend } from './legend';

interface Measure extends LegendBox {
  readonly attached: boolean;
}

const DETACHED: Measure = { attached: false, width: null, height: null, phone: false };

/** The page's own limit for a phone (`max-width: 480px` in the styles of the board). */
const PHONE = 480;
export const onPhone = (): boolean => window.innerWidth <= PHONE;

export function useLegendLayout(
  legend: PanelLegend,
): [RefCallback<HTMLElement>, LegendLayout, boolean] {
  const [m, setM] = useState<Measure>(DETACHED);
  const right = legend.mode !== 'hidden' && legend.placement === 'right';
  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (el === null) return;
      const set = (w: number, h: number): void => {
        const height = h > 0 ? h : null;
        // In whole px, as the width that the editor reads.
        const width = right && w > 0 ? Math.round(w) : null;
        const phone = right && onPhone();
        setM((prev) =>
          prev.attached && prev.height === height && prev.width === width && prev.phone === phone
            ? prev
            : { attached: true, width, height, phone },
        );
      };
      // The stack has no padding or border: its box is its content box. A dialog that zooms open scales what is
      // drawn: then the layout's own size, or the legend would jump beside the chart in the next frame.
      const box = el.getBoundingClientRect();
      if (el.offsetWidth > 0 && Math.abs(el.offsetWidth - box.width) > 1)
        set(el.offsetWidth, el.offsetHeight);
      else set(box.width, box.height);
      const ro = new ResizeObserver((entries) => {
        const r = entries[0]?.contentRect;
        set(r?.width ?? 0, r?.height ?? 0);
      });
      ro.observe(el);
      return () => {
        ro.disconnect();
        setM(DETACHED);
      };
    },
    [right],
  );
  return [ref, legendLayout(m, legend), m.attached];
}
