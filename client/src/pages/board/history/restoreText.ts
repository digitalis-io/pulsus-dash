/**
 * What a restore will change, in words (SRF-023): the facts from the live board to the version, as sentences about what the
 * board becomes again. `changeText.ts` has those about what was done.
 */
import type { BoardChange } from '../../../api/boardHistory';
import { BROWSER_ZONE } from '../../../boards/spec';
import {
  has,
  isUnsure,
  OF_PANEL,
  range,
  refresh,
  zone,
  type Sentence,
  type When,
} from '../../shared/history/changeText';
import { known, listed, tbh } from '../../shared/history/text';

const named = (name: string | undefined): string =>
  name === undefined || name === '' ? tbh('back.untitled') : name;
/** Inside a sentence. */
const inside = (name: string | undefined): string =>
  name === undefined || name === '' ? tbh('untitled') : name;
const title = (c: BoardChange): string =>
  isUnsure(c)
    ? tbh('back.title.some')
    : (c.to ?? '') === ''
      ? tbh('back.title.none')
      : tbh('back.title', { to: inside(c.to) });
/** What it is called now: of a new name the end that is empty is left out, and `name` is the one that it gets. */
const nameNow = (c: BoardChange | undefined): string | undefined =>
  c !== undefined && has(c, 'title') && !has(c, 'kind') && !isUnsure(c) ? c.from : c?.name;
const thing = (name: string, what: string): string => tbh('back.panel', { name, what });

/** All facts of one panel, under the name that it has now. */
function panelSentence(facts: readonly BoardChange[]): Sentence {
  const parts = [...new Set(facts.flatMap((c): readonly string[] => c.parts ?? []))];
  const renamed = facts.find((c) => has(c, 'title') && !has(c, 'kind'));
  const kind = facts.find((c) => has(c, 'kind'))?.to;
  const words = parts.flatMap((p) => known('part', p) ?? []);
  const what = [
    ...(kind === undefined ? [] : [tbh('back.kind', { kind: known('kind', kind) ?? kind })]),
    ...(words.length === 0 ? [] : [tbh('back.parts', { parts: listed(words) })]),
    ...(renamed === undefined ? [] : [title(renamed)]),
    ...(parts.includes('section') ? [tbh('back.place')] : []),
  ];
  const name = named(nameNow(renamed ?? facts[0]));
  return {
    part: OF_PANEL[parts[0] ?? ''] ?? 'settings',
    text: thing(name, what.length === 0 ? tbh('back.other') : listed(what)),
  };
}

function thingSentence(c: BoardChange, of: 'section' | 'variable'): Sentence {
  if (has(c, 'order')) return { part: of, text: tbh(`back.${of}.order`) };
  const now = nameNow(c) ?? '';
  const name =
    of === 'section' && now === ''
      ? tbh('back.section.untitled')
      : tbh(`back.${of}`, { name: now });
  if (c.did !== 'changed')
    return { part: of === 'section' ? c.did : of, text: tbh(`back.thing.${c.did}`, { name }) };
  const what = [
    ...(has(c, 'title') ? [title(c)] : []),
    ...(has(c, 'open') ? [tbh('back.open')] : []),
  ];
  return { part: of, text: thing(name, what.length === 0 ? tbh('back.other') : listed(what)) };
}

function sentence(c: BoardChange, when: When): Sentence {
  const isOff = c.did === 'removed';
  switch (c.what) {
    case 'title':
      return { part: 'settings', text: thing(tbh('back.board'), title(c)) };
    case 'section':
    case 'variable':
      return thingSentence(c, c.what);
    case 'layout': {
      const { n } = c;
      const id = n === undefined ? 'some' : n === 1 ? 'one' : 'many';
      return { part: 'layout', text: tbh(`back.layout.${id}`, { n: n ?? 0 }) };
    }
    case 'time':
      return {
        part: 'time',
        text: isOff ? tbh('back.time.removed') : tbh('back.time', { to: range(c.to, when) }),
      };
    case 'refresh':
      return {
        part: 'time',
        text: isOff ? tbh('back.refresh.removed') : tbh('back.refresh', { to: refresh(c.to) }),
      };
    case 'zone':
      if (c.to === BROWSER_ZONE) return { part: 'time', text: tbh('back.zone.browser') };
      return {
        part: 'time',
        text: isOff ? tbh('back.zone.removed') : tbh('back.zone', { to: zone(c.to) }),
      };
    case 'tags':
      return { part: 'tags', text: tbh('back.tags') };
    default:
      // Also a newer server's fact.
      return { part: 'settings', text: tbh('back.settings') };
  }
}

/** The panels that go or come back in one sentence each, and one for every other panel and setting, in the order of the facts. */
export function restoreSentences(changes: readonly BoardChange[], when: When): readonly Sentence[] {
  const out: Sentence[] = [];
  const said = new Set<string>();
  // Another id alone is nothing to read.
  const facts = changes.filter((c) => c.was === undefined || c.parts !== undefined);
  for (const c of facts) {
    if (c.what !== 'panel') {
      out.push(sentence(c, when));
      continue;
    }
    const isAlike = (x: BoardChange): boolean =>
      x.what === 'panel' && x.did === c.did && (c.did !== 'changed' || x.id === c.id);
    const key = c.did === 'changed' ? `changed ${c.id ?? ''}` : c.did;
    if (said.has(key)) continue;
    said.add(key);
    const alike = facts.filter(isAlike);
    if (c.did === 'changed') out.push(panelSentence(alike));
    else if (alike.length === 1)
      out.push({ part: c.did, text: tbh(`back.panel.${c.did}`, { name: named(c.name) }) });
    else {
      const names = listed(alike.map((x, i) => (i === 0 ? named(x.name) : inside(x.name))));
      out.push({ part: c.did, text: tbh(`back.panels.${c.did}`, { names }) });
    }
  }
  return out;
}
