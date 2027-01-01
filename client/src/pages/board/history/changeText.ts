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

export const OF_PANEL: Readonly<Record<string, Part>> = {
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

type Ends = Readonly<Record<'from' | 'to', string>>;

/** A fact of one save, or what has come of several. */
export type Folded = BoardChange & {
  /** It was removed, and made again under its name. `was` is the id of the one that was removed. */
  readonly again?: true;
  /** It went to another section more than once. */
  readonly between?: true;
};

const nameOf = (c: BoardChange): string =>
  c.name === undefined || c.name === '' ? tbh('untitled') : c.name;
export const has = (c: BoardChange, part: string): boolean =>
  (c.parts as readonly string[] | undefined)?.includes(part) === true;

/** Renamed more than once, by names too long to tell whether the last is the first. */
export const isUnsure = (c: BoardChange): boolean => c.from === undefined && c.to === undefined;

/** All that is said of one changed panel: its name and its kind are facts of their own, when both changed. */
function panelSentence(facts: readonly Folded[]): Sentence {
  const [first] = facts;
  const name = first === undefined ? '' : nameOf(first);
  const title = facts.find((c) => has(c, 'title') && !has(c, 'kind'));
  const kind = facts.find((c) => has(c, 'kind'));
  const all = facts.flatMap((c): readonly string[] => c.parts ?? []);
  const words = [...new Set(all)].flatMap((p) => known('part', p) ?? []);
  const clauses: [HistoryTextId, HistoryTextId, Readonly<Record<string, string>>][] = [];
  if (title !== undefined && isUnsure(title))
    clauses.push(['panel.title.some', 'panel.title.some', { name }]);
  else if (title !== undefined)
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
  if (all.includes('section'))
    clauses.push(
      facts.some((c) => c.between)
        ? ['panel.between', 'panel.between.next', { name }]
        : ['panel.section', 'panel.section.next', { name }],
    );
  if (clauses.length === 0) clauses.push(['panel.other', 'panel.other', { name }]);
  return {
    part: OF_PANEL[all[0] ?? ''] ?? 'settings',
    text: listed(clauses.map(([id, next, values], i) => tbh(i === 0 ? id : next, values))),
  };
}

export function range(text: string | undefined, { now, timeZone }: When): string {
  const [from = '', to = ''] = (text ?? '').split(' ');
  if (to === '') return text ?? '';
  try {
    return describeRange({ from, to, refresh: 'off' }, now, timeZone);
  } catch {
    return text ?? '';
  }
}
export const refresh = (v = ''): string => (isRefreshInterval(v) ? refreshLabel(v) : v);
export const zone = (v = ''): string => (v === BROWSER_ZONE ? tbh('zone.browser') : v);

function sectionText(c: BoardChange, name: string, titles: Ends): string {
  if (has(c, 'order')) return tbh('section.order');
  const isOpen = has(c, 'open');
  if (!has(c, 'title')) return tbh(isOpen ? 'section.open' : 'section.other', { name });
  const renamed = isUnsure(c) ? tbh('section.title.some', { name }) : tbh('section.title', titles);
  return isOpen ? listed([renamed, tbh('section.open.next')]) : renamed;
}

function sentence(c: Folded, when: When): Sentence {
  const { did, n } = c;
  const name = nameOf(c);
  const titles = { from: c.from ?? '', to: c.to ?? '' };
  switch (c.what) {
    case 'title':
      return {
        part: 'settings',
        text: isUnsure(c) ? tbh('title.some') : tbh('title.changed', titles),
      };
    case 'section':
      if (c.again) return { part: 'section', text: tbh('section.again', { name }) };
      if (did !== 'changed') return { part: did, text: tbh(`section.${did}`, { name }) };
      return { part: 'section', text: sectionText(c, name, titles) };
    case 'variable':
      return {
        part: 'variable',
        text: has(c, 'order')
          ? tbh('variable.order')
          : tbh(`variable.${c.again ? 'again' : did}`, { name }),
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
      const isBrowser = did === 'added' && c.to === BROWSER_ZONE;
      return { part: 'time', text: tbh(isBrowser ? 'zone.added.browser' : `zone.${did}`, values) };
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
export function sentences(changes: readonly Folded[], when: When): readonly Sentence[] {
  const out: Sentence[] = [];
  const said = new Set<string>();
  const isPanel = (c: Folded): boolean => c.what === 'panel' && !c.again;
  for (const c of changes) {
    // Another id alone is nothing to read.
    if (c.was !== undefined && c.parts === undefined && !c.again) continue;
    if (c.what === 'panel' && c.again) {
      out.push({ part: 'added', text: tbh('panel.again', { name: nameOf(c) }) });
      continue;
    }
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

type Parts = NonNullable<BoardChange['parts']>;

/** A panel, a section or a variable that the saves say something of, followed through its changes of id. */
interface Thing {
  readonly what: BoardChange['what'];
  id: string;
  /** What it is called by now. */
  name: string;
  /** What it was called before the first save that says something of it. */
  readonly first: string;
  /** The name that it was added under; null: the first board has it. */
  bornAs: string | null;
  isGone: boolean;
  /** What changed of it, in the order it is first told; a part that is told again is there again. */
  readonly parts: Parts[number][];
  title: Ends | null;
  kind: Ends | null;
  /** Something changed, and no more is told. */
  isOther: boolean;
  /** The last save that says something of it. */
  seen: number;
}
/** A fact about the board itself, by its first time and its last. */
interface Setting {
  readonly first: BoardChange;
  last: BoardChange;
  times: number;
}

const THINGS: readonly string[] = ['panel', 'section', 'variable'];
const isThing = (c: BoardChange): boolean => THINGS.includes(c.what) && !has(c, 'order');
const SETTINGS: readonly string[] = ['title', 'time', 'refresh', 'zone'];
const KNOWN: readonly string[] = [...THINGS, ...SETTINGS, 'layout', 'tags'];

const settingKey = (c: BoardChange): string => {
  if (!KNOWN.includes(c.what)) return `other ${c.name ?? ''}`;
  return has(c, 'order') ? `${c.what} order` : c.what;
};
/** A text that was cut doesn't tell whether it is the same as another. */
const isCut = (text: string): boolean => text.endsWith('…');
const ends = (from = '', to = ''): Partial<Ends> => ({
  ...(from === '' ? {} : { from }),
  ...(to === '' ? {} : { to }),
});
/** From the first value to the last: null if it is the same again, and no ends if nobody can tell. */
const across = (from = '', to = ''): Partial<Ends> | null =>
  from !== to ? ends(from, to) : isCut(from) ? {} : null;
const follow = (old: Ends | null, { from = '', to = '' }: BoardChange): Ends => ({
  from: old?.from ?? from,
  to,
});

function settingFact({ first, last, times }: Setting): readonly Folded[] {
  const { what } = first;
  if (SETTINGS.includes(what)) {
    const values = across(first.from, last.to);
    if (values === null) return [];
    const did =
      what === 'title' || (first.from !== undefined && last.to !== undefined)
        ? 'changed'
        : first.from === undefined
          ? 'added'
          : 'removed';
    return [{ what, did, ...values }];
  }
  // Numbers of different saves don't add up: the same panel may have moved twice.
  const isNumber = what === 'layout' || what === 'tags';
  return [isNumber && times > 1 ? { what, did: 'changed' } : first];
}

const named = ({ what, id, name }: Pick<Thing, 'what' | 'id' | 'name'>) => ({
  what,
  id,
  ...(name === '' ? {} : { name }),
});

/** The name that it has in the first board. The facts don't tell what label a variable had: it goes by its last. */
const firstName = (x: Thing): string => (x.what === 'variable' ? x.name : x.first);

function changedFacts(x: Thing, isWhole: boolean): readonly Folded[] {
  const title = x.title && across(x.title.from, x.title.to);
  const kind = x.kind && across(x.kind.from, x.kind.to);
  const times = (part: string): number => x.parts.filter((p) => p === part).length;
  const parts = [...new Set(x.parts)].filter((p) => {
    if (p === 'title') return title !== null;
    if (p === 'kind') return kind !== null;
    // Open or not: twice is as before, if no save is left out.
    return p !== 'open' || !isWhole || times(p) % 2 === 1;
  });
  const fact = { ...named(x), did: 'changed' } as const;
  if (parts.length === 0) return x.isOther ? [fact] : [];
  // A panel's new name and its new kind each have a `from` and a `to`.
  const isTwo = title !== null && kind !== null;
  return [
    ...(isTwo ? [{ ...fact, parts: ['title' as const], ...title }] : []),
    {
      ...fact,
      parts: isTwo ? parts.filter((p) => p !== 'title') : parts,
      ...(kind ?? title ?? {}),
      // Once to another section and then to one more may be back.
      ...(times('section') > 1 ? { between: true as const } : {}),
    },
  ];
}

/**
 * The facts of several saves, the oldest first, as those of one: what the last board has that the first hasn't, and the other
 * way round. Null is a save, or the rest of one, that nothing is known of. An id says what a thing is only as long as the
 * thing is there: of what was removed it is free for the next one.
 */
export function together(saves: readonly (readonly BoardChange[] | null)[]): readonly Folded[] {
  const said = new Set<Thing | Setting>();
  const settings = new Map<string, Setting>();
  const living = new Map<string, Thing>();
  /** The ids that nothing has any more, by the save that set them free. */
  const free = new Map<string, number>();
  /** The last save that nothing is known of. */
  let dark = -1;
  const key = (c: BoardChange, id = c.id ?? c.name ?? ''): string => `${c.what} ${id}`;
  const thing = (c: BoardChange, bornAs: string | null, title = c): Thing => ({
    what: c.what,
    id: c.id ?? c.name ?? '',
    name: c.name ?? '',
    first: (has(title, 'title') && !isUnsure(title) ? title.from : c.name) ?? '',
    bornAs,
    isGone: false,
    parts: [],
    title: null,
    kind: null,
    isOther: false,
    seen: -1,
  });

  for (const [at, facts] of saves.entries()) {
    if (facts === null) {
      dark = at;
      continue;
    }
    // First which fact is about what: all ids of a save change at once, and what was removed had its id before what was added.
    const about = new Map<BoardChange, Thing>();
    const changed = facts.filter((c) => isThing(c) && c.did === 'changed');
    const before = new Map<string, Thing>();
    for (const c of facts.filter((f) => isThing(f) && f.did !== 'added')) {
      const old = key(c, c.was);
      const x =
        before.get(old) ??
        living.get(old) ??
        thing(
          c,
          null,
          facts.find((f) => isThing(f) && has(f, 'title') && key(f, f.was) === old),
        );
      // Its id was free: it was added in a save that nothing is known of.
      if (!living.has(old) && dark > (free.get(old) ?? Infinity)) x.bornAs ??= c.from ?? x.name;
      before.set(old, x);
      about.set(c, x);
    }
    for (const old of before.keys()) {
      living.delete(old);
      free.set(old, at);
    }
    for (const c of changed) {
      const x = about.get(c);
      if (x === undefined) continue;
      living.set(key(c), x);
      free.delete(key(c));
    }
    for (const c of facts.filter((f) => isThing(f) && f.did === 'added')) {
      const old = living.get(key(c));
      // Removed in a save that nothing is known of.
      if (old !== undefined && dark > old.seen) old.isGone = true;
      const x = thing(c, c.name ?? '');
      about.set(c, x);
      living.set(key(c), x);
      free.delete(key(c));
    }
    // Then what they say, in their order.
    for (const c of facts) {
      const x = about.get(c);
      if (x === undefined) {
        const s = settings.get(settingKey(c)) ?? { first: c, last: c, times: 0 };
        s.last = c;
        s.times += 1;
        settings.set(settingKey(c), s);
        said.add(s);
        continue;
      }
      x.seen = at;
      x.id = c.id ?? x.id;
      x.name = c.name ?? '';
      if (c.did === 'removed') x.isGone = true;
      if (c.did === 'changed') {
        x.parts.push(...(c.parts ?? []));
        if (has(c, 'kind')) x.kind = follow(x.kind, c);
        else if (has(c, 'title')) x.title = follow(x.title, c);
        // It only got another id.
        if (c.parts === undefined && c.was !== undefined) continue;
        if (c.parts === undefined) x.isOther = true;
      }
      said.add(x);
    }
  }

  const all = [...said];
  const isNew = (x: Thing): boolean => x.bornAs !== null && !x.isGone;
  /** What was removed, by what came again under its name. */
  const back = new Map<Thing, Thing>();
  for (const x of all) {
    if (!('bornAs' in x) || x.bornAs !== null || !x.isGone) continue;
    const name = firstName(x);
    if (name === '' || isCut(name)) continue;
    const y = all.find(
      (z): z is Thing =>
        'bornAs' in z &&
        isNew(z) &&
        !back.has(z) &&
        z.what === x.what &&
        z.bornAs === name &&
        z.name === name,
    );
    if (y !== undefined) back.set(y, x);
  }
  const replaced = new Set(back.values());
  return all.flatMap((x): readonly Folded[] => {
    if (!('bornAs' in x)) return settingFact(x);
    if (isNew(x)) {
      const old = back.get(x);
      return [
        old === undefined
          ? { ...named(x), did: 'added' }
          : { ...named(x), did: 'changed', again: true, was: old.id },
      ];
    }
    if (x.bornAs !== null || replaced.has(x)) return [];
    if (!x.isGone) return changedFacts(x, dark < 0);
    return [{ ...named({ ...x, name: firstName(x) }), did: 'removed' }];
  });
}
