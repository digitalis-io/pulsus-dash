/** The name of PromQL: apart from `name.ts`, since it reads the text and the log page has no use for the reader. */
import { MAX_TITLE } from '../../boards/spec';
import type { PromReading } from '../../editor/lang/promql/read';
import { tb } from '../../i18n/messages.addToBoard';
import { groupsOf, reading } from '../prom/asked';
import { nameOf } from '../prom/several';
import { beginningOf, oneLine } from './name';

/** "a_total / b_total by route", those of several queries one after the other. */
export function titleOf(all: readonly PromReading[]): string {
  const titles = all.map((r) => {
    const what = nameOf(r.text);
    const groups = r.selectors.some((x) => x.metric !== null) ? groupsOf(r.root) : [];
    return r.selectors.every((x) => x.metric === null) && all.length === 1
      ? ''
      : groups.length === 0
        ? what
        : tb('title.by', { what, by: groups.join(', ') });
  });
  const title = Array.from([...new Set(titles)].join(', '));
  return title.length <= MAX_TITLE ? title.join('') : `${title.slice(0, MAX_TITLE - 1).join('')}…`;
}

/** The title that a panel with these queries gets; without a metric how the text begins. Blank ones are left out. */
export function promName(texts: readonly string[]): string {
  const asked = texts.filter((x) => oneLine(x) !== '');
  return oneLine(titleOf(asked.map(reading))) || beginningOf(asked[0] ?? '') || 'PromQL';
}
