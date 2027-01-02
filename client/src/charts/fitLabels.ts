/**
 * How many labels the card of one series (`SeriesDetailCard`) shows in the room there is, by their drawn heights: a long
 * value takes several rows, and none loses its end, which may be all that tells it from another. What is left out is counted under them. It works on the page itself, between the card's drawing and
 * its placing (`useReadout`), where a second rendering would come too late.
 */
import { t } from '../i18n/t';

/** The room each card was last fitted to: one drawn again in place keeps it. */
const rooms = new WeakMap<Element, number>();

/** Hides the last labels of the card in `tip` until it is no higher than `room` CSS px. */
export function fitLabels(tip: HTMLElement, room = rooms.get(tip) ?? Infinity): void {
  const box = tip.querySelector<HTMLElement>('[data-labels]');
  const more = tip.querySelector<HTMLElement>('[data-labels-more]');
  rooms.set(tip, room);
  if (box === null || more === null) return;
  const rows = [...box.querySelectorAll<HTMLElement>('[data-label-row]')];
  for (const r of rows) r.hidden = false;
  const first = rows[0]?.lastElementChild as HTMLElement | null | undefined;
  first?.style.removeProperty('--lines');
  const total = Number(box.dataset['labels']);
  const count = (shown: number): void => {
    more.textContent = shown < total ? t('chart.tooltip.labelsMore', { count: total - shown }) : '';
  };
  count(rows.length);
  const over = tip.offsetHeight - room;
  if (!(over > 0)) return;
  const bottoms = rows.map((r) =>
    Math.max(0, ...Array.from(r.children, (c) => c.getBoundingClientRect().bottom)),
  );
  const last = bottoms.at(-1) ?? 0;
  let shown = rows.length;
  while (shown > 0 && last - (bottoms[shown - 1] ?? 0) < over) shown--;
  rows.forEach((r, i) => {
    r.hidden = i >= shown;
  });
  if (shown === 0 && first != null) {
    // A card without any label says nothing of its line: the first one in as many rows as there are.
    const lines = Math.floor(
      (room - tip.offsetHeight) / parseFloat(getComputedStyle(first).lineHeight),
    );
    if (lines >= 1) {
      first.style.setProperty('--lines', String(lines));
      rows[0]?.removeAttribute('hidden');
      shown = 1;
    }
  }
  count(shown);
}

/** Forgets the room of a card that closes. */
export const unfit = (tip: HTMLElement): boolean => rooms.delete(tip);
