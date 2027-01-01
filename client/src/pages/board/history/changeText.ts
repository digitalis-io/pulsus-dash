/**
 * What changed in a board, in words (SRF-023): the facts that the server keeps with a version (`BoardChange`) become
 * sentences, each with the part of the board it is about, which gives it its hue and picture. And the facts of
 * several saves become those of all of them together.
 */
import type { BoardChange } from '../../../api/boardHistory';
import { isRefreshInterval } from '../../../state/contextSearch';
import { describeRange, refreshLabel } from '../../../i18n/format';
import { BROWSER_ZONE } from '../../../boards/spec';
import { known, listed, tbh, type HistoryTextId } from './text';

/** What a sentence is about. */
export type Part =
  | 'added'
  | 'removed'
  | 'query'
  | 'kind'
  | 'look'
  | 'thresholds'
  | 'layout'
  | 'section'
  | 'variable'
  | 'time'
  | 'tags'
  | 'settings';

export interface Sentence {
  readonly part: Part;
  readonly text: string;
}

/** What a time range is told by. */
export interface When {
  readonly now: number;
  readonly timeZone: string;
}

const OF_PANEL: Readonly<Record<string, Part>> = {
  title: 'settings',
  query: 'query',
  step: 'query',
  kind: 'kind',
  look: 'look',
  fields: 'look',
  options: 'look',
  thresholds: 'thresholds',
  section: 'layout',
};

const nameOf = (c: BoardChange): string =>
  c.name === undefined || c.name === '' ? tbh('untitled') : c.name;
const has = (c: BoardChange, part: string): boolean =>
  (c.parts as readonly string[] | undefined)?.includes(part) === true;

/** All that is said of one changed panel: its name and its kind are facts of their own, when both changed. */
function panelSentence(facts: readonly BoardChange[]): Sentence {
  const [first] = facts;
  const name = first === undefined ? '' : nameOf(first);
  const title = facts.find((c) => has(c, 'title') && !has(c, 'kind'));
  const kind = facts.find((c) => has(c, 'kind'));
  const all = facts.flatMap((c): readonly string[] => c.parts ?? []);
  const words = [...new Set(all)].flatMap((p) => known('part', p) ?? []);
  const clauses: [HistoryTextId, HistoryTextId, Readonly<Record<string, string>>][] = [];
  if (title !== undefined)
    clauses.push([
      'panel.title',
      'panel.title',
      { from: nameOf({ ...title, name: title.from ?? '' }), to: name },
    ]);
  if (words.length > 0)
    clauses.push(['panel.parts', 'panel.parts.next', { name, parts: listed(words) }]);
  if (kind !== undefined) {
    const of = (k = ''): string => known('kind', k) ?? k;
    clauses.push([
      'panel.kind',
      'panel.kind.next',
      { name, kind: of(kind.to), was: of(kind.from) },
    ]);
  }
  if (all.includes('section')) clauses.push(['panel.section', 'panel.section.next', { name }]);
  if (clauses.length === 0) clauses.push(['panel.other', 'panel.other', { name }]);
  return {
    part: OF_PANEL[all[0] ?? ''] ?? 'settings',
    text: listed(clauses.map(([id, next, values], i) => tbh(i === 0 ? id : next, values))),
  };
}

function range(text: string | undefined, { now, timeZone }: When): string {
  const [from = '', to = ''] = (text ?? '').split(' ');
  if (to === '') return text ?? '';
  try {
    return describeRange({ from, to, refresh: 'off' }, now, timeZone);
  } catch {
    return text ?? '';
  }
}
const refresh = (v = ''): string => (isRefreshInterval(v) ? refreshLabel(v) : v);
const zone = (v = ''): string => (v === BROWSER_ZONE ? tbh('zone.browser') : v);

function sentence(c: BoardChange, when: When): Sentence {
  const { did, n } = c;
  const name = nameOf(c);
  const ends = { from: c.from ?? '', to: c.to ?? '' };
  switch (c.what) {
    case 'title':
      return { part: 'settings', text: tbh('title.changed', ends) };
    case 'section':
      if (did !== 'changed') return { part: did, text: tbh(`section.${did}`, { name }) };
      return {
        part: 'section',
        text: has(c, 'order')
          ? tbh('section.order')
          : has(c, 'title')
            ? tbh('section.title', ends)
            : tbh(has(c, 'open') ? 'section.open' : 'section.other', { name }),
      };
    case 'variable':
      return {
        part: 'variable',
        text: has(c, 'order') ? tbh('variable.order') : tbh(`variable.${did}`, { name }),
      };
    case 'layout':
      return {
        part: 'layout',
        text:
          n === undefined ? tbh('layout.some') : tbh(n === 1 ? 'layout.one' : 'layout.many', { n }),
      };
    case 'time': {
      const values = { from: range(c.from, when), to: range(c.to, when) };
      return { part: 'time', text: tbh(`time.${did}`, values) };
    }
    case 'refresh': {
      const values = { from: refresh(c.from), to: refresh(c.to) };
      return { part: 'time', text: tbh(`refresh.${did}`, values) };
    }
    case 'zone': {
      const values = { from: zone(c.from), to: zone(c.to) };
      return { part: 'time', text: tbh(`zone.${did}`, values) };
    }
    case 'tags':
      return {
        part: 'tags',
        text:
          did === 'changed' || n === undefined
            ? tbh('tags.changed')
            : tbh(n === 1 ? `tags.${did}.one` : `tags.${did}`, { n }),
      };
    case 'panel':
      return panelSentence([c]);
    case 'other':
      return {
        part: 'settings',
        text: tbh(c.name === 'unreadable' ? 'unreadable' : 'other.changed'),
      };
  }
  // A newer server's fact.
  return { part: 'settings', text: tbh('other.changed') };
}

/** The facts in words, in their order: the added panels in one sentence, the removed ones too, and one for each changed panel. */
export function sentences(changes: readonly BoardChange[], when: When): readonly Sentence[] {
  const out: Sentence[] = [];
  const said = new Set<string>();
  const isPanel = (c: BoardChange): boolean => c.what === 'panel';
  for (const c of changes) {
    if (!isPanel(c)) {
      out.push(sentence(c, when));
      continue;
    }
    const key = c.did === 'changed' ? `changed ${c.id ?? ''}` : c.did;
    if (said.has(key)) continue;
    said.add(key);
    const alike = changes.filter((x) => isPanel(x) && x.did === c.did);
    if (c.did === 'changed') out.push(panelSentence(alike.filter((x) => x.id === c.id)));
    else
      out.push({
        part: c.did,
        text:
          alike.length === 1
            ? tbh(`panel.${c.did}`, { name: nameOf(c) })
            : tbh(`panels.${c.did}`, { n: alike.length, names: alike.map(nameOf).join(', ') }),
      });
  }
  return out;
}

/* ---- Several saves as one ---- */

/** What has come of one thing so far. Null: nothing is left of it. */
type Merged = BoardChange | null;

const keyOf = (c: BoardChange): string => {
  if (has(c, 'order')) return `${c.what} order`;
  // A panel's new name and its new kind each have a `from` and a `to`, so they stay apart.
  if (c.what === 'panel') return `panel ${c.id ?? ''} ${has(c, 'kind') ? 'kind' : ''}`;
  if (c.what === 'section') return `section ${c.id ?? ''}`;
  return c.what === 'variable' ? `variable ${c.name ?? ''}` : c.what;
};

const SETTINGS = ['title', 'time', 'refresh', 'zone'];

/** `a`, then `b` of the same thing. */
function both(a: BoardChange, b: BoardChange): Merged {
  if (SETTINGS.includes(a.what)) {
    const { from } = a;
    const { to } = b;
    if (from === to) return null;
    const did = from === undefined ? 'added' : to === undefined ? 'removed' : 'changed';
    return {
      what: a.what,
      did,
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    };
  }
  // Numbers of different saves don't add up: the same panel may have moved twice.
  if (a.what === 'layout' || a.what === 'tags') return { what: a.what, did: 'changed' };
  if (a.did === 'added') return b.did === 'removed' ? null : { ...a, name: b.name ?? a.name ?? '' };
  if (b.did === 'removed') return b;
  // Taken away and made again.
  if (a.did === 'removed') return null;
  const parts = [...new Set([...(a.parts ?? []), ...(b.parts ?? [])])];
  const from = a.from ?? b.from;
  const to = b.to ?? a.to;
  // Its name or its kind is what it was: nothing of that is left.
  const isBack = from !== undefined && from === to;
  const left = isBack ? parts.filter((p) => p !== 'title' && p !== 'kind') : parts;
  if (parts.length > 0 && left.length === 0) return null;
  return {
    what: b.what,
    did: b.did,
    ...(b.id === undefined ? {} : { id: b.id }),
    ...(b.name === undefined ? {} : { name: b.name }),
    ...(left.length === 0 ? {} : { parts: left }),
    ...(isBack || from === undefined || to === undefined ? {} : { from, to }),
  };
}

/**
 * The facts of several saves, the oldest first, as those of one: each thing once, and nothing of what one save added
 * and a later one removed. What has an id is followed through a change of it (`was`).
 */
export function together(saves: readonly (readonly BoardChange[])[]): readonly BoardChange[] {
  let all: BoardChange[] = [];
  /** What each panel and section is called by now. */
  const names = new Map<string, string>();
  const idOf = (c: BoardChange): string => `${c.what} ${c.id ?? ''}`;
  for (const c of saves.flat()) {
    if (c.was !== undefined)
      all = all.map((x) => (x.what === c.what && x.id === c.was ? { ...x, id: c.id ?? '' } : x));
    const isWhole = (c.what === 'panel' || c.what === 'section') && c.id !== undefined;
    if (isWhole) names.set(idOf(c), c.name ?? '');
    const isSame = (x: BoardChange): boolean => isWhole && idOf(x) === idOf(c);
    // That it came or went says all there is about it.
    const came = all.find((x) => isSame(x) && x.did !== 'changed');
    if (isWhole && c.did === 'removed') {
      all = all.filter((x) => !isSame(x));
      if (came === undefined) all.push(c);
      continue;
    }
    const before = came ?? all.find((x) => keyOf(x) === keyOf(c));
    if (before === undefined) {
      all.push(c);
      continue;
    }
    const now = both(before, c);
    all = all.flatMap((x) => (x === before ? (now ?? []) : x));
  }
  return all.map((c) => {
    const name = names.get(idOf(c));
    return name === undefined || c.did === 'removed' ? c : { ...c, name };
  });
}
