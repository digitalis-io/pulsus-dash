/**
 * `unit:change-text-random` (SRF-023): random runs of saves on a small board, whose ids are used again as the editor does. What the
 * page says of all saves together is compared with a plain comparison of the first board and the last: nothing that
 * differs is missing, and nothing is said that isn't so.
 */
import { describe, expect, it } from 'vitest';
import type { BoardChange } from '../../../api/boardHistory';
import { sentences, together } from './changeText';

/** Who a thing is, whatever its id, and the facts of the saves say of it. `key` is for the test alone. */
interface Thing {
  key: number;
  id: string;
  title: string;
}
interface Panel extends Thing {
  kind: string;
  query: number;
  section: string;
  x: number;
}
interface Section extends Thing {
  open: boolean;
}
interface Variable extends Thing {
  values: number;
}
interface Model {
  title: string;
  refresh: string;
  panels: Panel[];
  sections: Section[];
  variables: Variable[];
}
type What = 'panel' | 'section' | 'variable';
type Draft = { -readonly [K in keyof BoardChange]: BoardChange[K] };

const LONG =
  'A title that goes on and on, far longer than what a fact keeps of it, so that its end is cut: ';
const cut = (s: string): string => (s.length <= 80 ? s : `${s.slice(0, 79)}…`);

let seed = 1;
const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
const pick = <T>(all: readonly T[]): T => all[next(all.length)] as T;
let keys = 0;

/** As `nextId`: one more than the largest that is in use, so what was removed last gives its id away. */
const freeId = (prefix: string, all: readonly Thing[]): string =>
  `${prefix}-${String(Math.max(0, ...all.map((x) => Number(x.id.slice(2)))) + 1)}`;
const name = (): string =>
  pick(['CPU', 'CPU', 'Load', 'Errors', 'Hosts', '', `${LONG}1`, `${LONG}2`]);

function change(b: Model): void {
  const { panels, sections, variables } = b;
  const drop = <T>(all: T[]): T | undefined => all.splice(next(all.length + 1), 1)[0];
  const place = (): string => pick(['', ...sections.map((s) => s.id)]);
  const panel = panels.length === 0 ? undefined : pick(panels);
  const section = sections.length === 0 ? undefined : pick(sections);
  const variable = variables.length === 0 ? undefined : pick(variables);
  switch (next(17)) {
    case 0:
    case 1:
      panels.push({
        key: 0,
        id: freeId('p', panels),
        title: name(),
        kind: pick(['line', 'table']),
        query: 0,
        section: place(),
        x: 0,
      });
      break;
    case 2:
    case 3:
      // The newest one goes more often: then its id comes again.
      if (next(2) === 0) panels.pop();
      else drop(panels);
      break;
    case 4:
      if (panel) panel.title = name();
      break;
    case 5:
      if (panel) panel.kind = pick(['line', 'table', 'stat']);
      break;
    case 6:
      if (panel) panel.query = next(3);
      break;
    case 7:
      if (panel) panel.section = place();
      break;
    case 8:
      if (panel) panel.x = next(4);
      break;
    case 9:
      sections.push({ key: 0, id: freeId('s', sections), title: name(), open: true });
      break;
    case 10: {
      const gone = next(2) === 0 ? sections.pop() : drop(sections);
      if (gone === undefined) break;
      if (next(2) === 0) b.panels = panels.filter((p) => p.section !== gone.id);
      else for (const p of panels) if (p.section === gone.id) p.section = '';
      break;
    }
    case 11:
      if (section) {
        if (next(2) === 0) section.title = name();
        if (next(2) === 0) section.open = !section.open;
      }
      break;
    case 12:
      if (next(2) === 0) sections.reverse();
      else variables.reverse();
      break;
    case 13: {
      const id = pick(['region', 'host', 'zone']);
      if (!variables.some((v) => v.id === id))
        variables.push({ key: 0, id, title: pick([id, 'Where']), values: next(3) });
      break;
    }
    case 14:
      drop(variables);
      break;
    case 15:
      if (variable) variable.values = next(3);
      if (variable && next(2) === 0) variable.title = pick([variable.id, 'Where']);
      break;
    default:
      if (next(2) === 0) b.title = name();
      else b.refresh = pick(['', '10s', '1m']);
  }
}

/** As the server pairs: by the first key, then what is left by the next, each time only what one thing of each board has. */
function pairs<T extends Thing>(
  a: readonly T[],
  b: readonly T[],
  by: readonly ((x: T) => string)[],
) {
  const both = new Map<T, T>();
  for (const key of by) {
    const left = a.filter((x) => ![...both.values()].includes(x));
    const came = b.filter((x) => !both.has(x));
    const only = (all: readonly T[], k: string): T | undefined => {
      const same = all.filter((x) => key(x) === k);
      return same.length === 1 ? same[0] : undefined;
    };
    for (const y of came) {
      const x = only(left, key(y));
      if (x !== undefined && only(came, key(y)) === y) both.set(y, x);
    }
  }
  return both;
}

const ends = (from: string, to: string): Partial<Draft> => ({
  ...(from === '' ? {} : { from: cut(from) }),
  ...(to === '' ? {} : { to: cut(to) }),
});
const was = (x: Thing, y: Thing): Partial<Draft> => (x.id === y.id ? {} : { was: x.id });

/** The facts from one board to the next, as the server gives them; each thing of `b` gets the key of what it was. */
function facts(a: Model, b: Model): BoardChange[] {
  const out: BoardChange[] = [];
  if (a.title !== b.title) out.push({ what: 'title', did: 'changed', ...ends(a.title, b.title) });
  const known = <T extends Thing>(
    what: What,
    xs: readonly T[],
    ys: readonly T[],
    by: readonly ((x: T) => string)[],
    parts: (x: T, y: T) => BoardChange[],
  ): void => {
    const both = pairs(xs, ys, by);
    const stays = new Set(both.values());
    const fact = (x: Thing) => ({
      what,
      id: x.id,
      ...(x.title === '' ? {} : { name: cut(x.title) }),
    });
    for (const x of xs) if (!stays.has(x)) out.push({ ...fact(x), did: 'removed' });
    for (const y of ys) {
      const x = both.get(y);
      y.key = x === undefined ? ++keys : x.key;
      if (x === undefined) out.push({ ...fact(y), did: 'added' });
    }
    for (const [y, x] of both)
      for (const c of parts(x, y)) out.push({ ...fact(y), ...was(x, y), ...c });
    // What only got another id comes last.
    const order = ys.flatMap((y) => xs.indexOf(both.get(y) as T)).filter((i) => i >= 0);
    if (what !== 'panel' && order.some((i, at) => at > 0 && i < (order[at - 1] ?? 0)))
      out.push({ what, did: 'changed', parts: ['order'] });
  };
  const base = { what: 'section', did: 'changed' } as const;
  known(
    'section',
    a.sections,
    b.sections,
    [(s) => `${s.id} ${s.title}`, (s) => s.title, (s) => s.id],
    (x, y) => {
      const parts = [
        ...(x.title === y.title ? [] : (['title'] as const)),
        ...(x.open === y.open ? [] : (['open'] as const)),
      ];
      if (parts.length === 0) return x.id === y.id ? [] : [base];
      return [{ ...base, parts, ...(x.title === y.title ? {} : ends(x.title, y.title)) }];
    },
  );
  const keyOf = (m: Model, id: string): number => m.sections.find((s) => s.id === id)?.key ?? 0;
  let moved = 0;
  known('panel', a.panels, b.panels, [(p) => p.id, (p) => `${p.kind} ${p.title}`], (x, y) => {
    const c = { what: 'panel', did: 'changed' } as const;
    const isMoved = keyOf(a, x.section) !== keyOf(b, y.section);
    if (!isMoved && x.x !== y.x) moved += 1;
    const title = x.title !== y.title;
    const kind = x.kind !== y.kind;
    const rest: NonNullable<BoardChange['parts']> = [
      ...(x.query === y.query ? [] : (['query'] as const)),
      ...(kind ? (['kind'] as const) : []),
      ...(isMoved ? (['section'] as const) : []),
    ];
    const titles = ends(x.title, y.title);
    if (kind)
      return [
        ...(title ? [{ ...c, parts: ['title' as const], ...titles }] : []),
        { ...c, parts: rest, from: x.kind, to: y.kind },
      ];
    if (title) return [{ ...c, parts: ['title', ...rest], ...titles }];
    if (rest.length > 0) return [{ ...c, parts: rest }];
    return x.id === y.id ? [] : [c];
  });
  known('variable', a.variables, b.variables, [(v) => v.id], (x, y) =>
    x.title === y.title && x.values === y.values ? [] : [{ what: 'variable', did: 'changed' }],
  );
  if (a.refresh !== b.refresh) {
    const did = a.refresh === '' ? 'added' : b.refresh === '' ? 'removed' : 'changed';
    out.push({ what: 'refresh', did, ...ends(a.refresh, b.refresh) });
  }
  if (moved > 0) out.push({ what: 'layout', did: 'changed', n: moved });
  return out;
}

interface Save {
  readonly facts: readonly BoardChange[];
  readonly board: Model;
  /** What the thing with that id is, before the save and after it. */
  readonly keyOf: (c: BoardChange) => number;
}
interface Run {
  readonly first: Model;
  readonly saves: readonly Save[];
}

function run(): Run {
  const first: Model = { title: 'Shop', refresh: '', panels: [], sections: [], variables: [] };
  for (let i = 0; i < 12; i++) change(first);
  facts({ title: '', refresh: '', panels: [], sections: [], variables: [] }, first);
  const saves: Save[] = [];
  let last = first;
  for (let n = 2 + next(5); n > 0; n--) {
    const board = structuredClone(last);
    for (let k = 1 + next(3); k > 0; k--) change(board);
    const before = last;
    const keyOf = (c: BoardChange): number => {
      const m = c.did === 'removed' ? before : board;
      const all = { panel: m.panels, section: m.sections, variable: m.variables };
      return all[c.what as What].find((x) => x.id === c.id)?.key ?? 0;
    };
    saves.push({ facts: facts(last, board), board, keyOf });
    last = board;
  }
  return { first, saves };
}

const isThing = (c: BoardChange): boolean =>
  ['panel', 'section', 'variable'].includes(c.what) && c.id !== undefined;
type Said = ReturnType<typeof together>[number];

/** What there is to say, by a comparison of the two boards; of what has no value, by whether any save changed it. */
function plainly({ first, saves }: Run, whole = true): Said[] {
  const last = saves.at(-1)?.board ?? first;
  const out: Said[] = [];
  const each = saves.flatMap((s) => s.facts.map((c) => ({ c, key: isThing(c) ? s.keyOf(c) : -1 })));
  const of = (key: number, part: string): number =>
    each.filter(
      (x) => x.key === key && (x.c.parts as readonly string[] | undefined)?.includes(part),
    ).length;
  /** From one text to another: null when it is the same, and no ends when the cut hides whether it is. */
  const between = (a: string, b: string, times: number): Partial<Draft> | null => {
    if (cut(a) !== cut(b)) return ends(a, b);
    return cut(a).endsWith('…') && times > 0 ? {} : null;
  };
  const times = each.filter((x) => x.c.what === 'title').length;
  const title = between(first.title, last.title, times);
  if (title !== null) out.push({ what: 'title', did: 'changed', ...title });
  const lists = [
    ['section', first.sections, last.sections],
    ['panel', first.panels, last.panels],
    ['variable', first.variables, last.variables],
  ] as const;
  for (const [what, a, b] of lists) {
    const fact = (x: Thing) => ({
      what,
      id: x.id,
      ...(x.title === '' ? {} : { name: cut(x.title) }),
    });
    const gone = a.filter((x) => !b.some((y) => y.key === x.key));
    const idAtEnd = (x: Thing): string =>
      each.find((e) => e.key === x.key && e.c.did === 'removed')?.c.id ?? x.id;
    const added = b.filter((y) => !a.some((x) => x.key === y.key));
    for (const old of gone) {
      // The facts don't tell what label a variable had: it goes by its last.
      const removed = each.find((e) => e.key === old.key && e.c.did === 'removed')?.c;
      const x = what === 'variable' ? { ...old, title: removed?.name ?? '' } : old;
      const bornAs = (y: Thing): string | undefined =>
        each.find((e) => e.key === y.key && e.c.did === 'added')?.c.name;
      const i = added.findIndex((y) => y.title === x.title && bornAs(y) === x.title);
      const back = x.title === '' || x.title.length > 80 ? undefined : added[i];
      if (back === undefined) out.push({ ...fact(x), did: 'removed', id: idAtEnd(x) });
      else {
        added.splice(i, 1);
        out.push({ ...fact(back), did: 'changed', again: true, was: idAtEnd(x) });
      }
    }
    for (const y of added) out.push({ ...fact(y), did: 'added' });
    for (const y of b as readonly (Panel | Section | Variable)[]) {
      const x = (a as readonly (Panel | Section | Variable)[]).find((z) => z.key === y.key);
      if (x === undefined) continue;
      const base = { ...fact(y), did: 'changed' } as const;
      if (what === 'variable') {
        if (each.some((e) => e.key === y.key)) out.push(base);
        continue;
      }
      const titles = between(x.title, y.title, of(y.key, 'title'));
      if (what === 'section') {
        const opens = of(y.key, 'open');
        const isOpen = whole ? opens % 2 === 1 : opens > 0;
        if (titles === null && !isOpen) continue;
        const parts = [
          ...(titles === null ? [] : ['title' as const]),
          ...(isOpen ? ['open' as const] : []),
        ];
        out.push({ ...base, parts, ...titles });
        continue;
      }
      const [p, q] = [x as Panel, y as Panel];
      const moves = of(y.key, 'section');
      const rest: NonNullable<BoardChange['parts']> = [
        ...(of(y.key, 'query') > 0 ? (['query'] as const) : []),
        ...(p.kind === q.kind ? [] : (['kind'] as const)),
        ...(moves > 0 ? (['section'] as const) : []),
      ];
      const isBetween = moves > 1 ? { between: true as const } : {};
      const both = titles !== null && p.kind !== q.kind;
      if (both) out.push({ ...base, parts: ['title'], ...titles });
      const parts = [...(titles === null || both ? [] : ['title' as const]), ...rest];
      if (parts.length === 0) continue;
      const kinds = p.kind === q.kind ? (titles ?? {}) : { from: p.kind, to: q.kind };
      out.push({ ...base, parts, ...kinds, ...isBetween });
    }
    if (each.some((e) => e.c.what === what && e.c.parts?.includes('order') === true))
      out.push({ what, did: 'changed', parts: ['order'] });
  }
  if (first.refresh !== last.refresh)
    out.push(
      ...facts({ ...last, refresh: first.refresh }, last).filter((c) => c.what === 'refresh'),
    );
  const moves = each.filter((x) => x.c.what === 'layout').map((x) => x.c);
  if (moves[0] !== undefined)
    out.push(moves.length === 1 ? moves[0] : { what: 'layout', did: 'changed' });
  return out;
}

/** In an order that has nothing to do with that of the saves. */
function sorted(all: readonly Said[]): Said[] {
  const ORDER = ['title', 'query', 'kind', 'section', 'open', 'order'];
  return all
    .map((c) => {
      const of = Object.fromEntries(
        Object.entries(c).filter(([, v]) => v !== ''),
      ) as unknown as Said;
      if (c.parts === undefined) return of;
      return { ...of, parts: [...c.parts].sort((x, y) => ORDER.indexOf(x) - ORDER.indexOf(y)) };
    })
    .sort((x, y) => {
      const text = (c: Said): string => JSON.stringify(Object.entries(c).sort());
      return text(x) < text(y) ? -1 : 1;
    });
}
const words = (all: readonly Said[]): string[] =>
  sentences(sorted(all), { now: 0, timeZone: 'UTC' })
    .map((s) => s.text)
    .sort();

const RUNS = 4000;

describe('unit:change-text-random', () => {
  it('says of several saves what a comparison of the first board and the last does', () => {
    seed = 20270101;
    for (let i = 0; i < RUNS; i++) {
      const r = run();
      const said = words(together(r.saves.map((s) => s.facts)));
      expect(said, `run ${String(i)}: ${JSON.stringify(r.saves.map((s) => s.facts))}`).toEqual(
        words(plainly(r)),
      );
    }
  });

  it('says the same of everything that a save without facts didn’t touch', () => {
    seed = 990;
    for (let i = 0; i < RUNS; i++) {
      const r = run();
      const dark = next(r.saves.length);
      // Whatever shares an id with what it touched, at any time, is left out on both sides.
      const named = r.saves.flatMap((s) =>
        s.facts.filter(isThing).map((c) => ({ c, key: s.keyOf(c) })),
      );
      const ids = new Set(
        (r.saves[dark]?.facts ?? []).flatMap((c) => [
          `${c.what} ${String(c.id)}`,
          `${c.what} ${String(c.was)}`,
        ]),
      );
      for (let size = -1; size !== ids.size;) {
        size = ids.size;
        const at = (c: BoardChange): string[] =>
          [c.id, c.was].flatMap((x) => (x === undefined ? [] : [`${c.what} ${x}`]));
        const hit = new Set(
          named.filter(({ c }) => at(c).some((x) => ids.has(x))).map((x) => x.key),
        );
        for (const { c, key } of named) if (hit.has(key)) at(c).forEach((x) => ids.add(x));
      }
      const left = (all: readonly Said[]): Said[] =>
        all
          .filter(isThing)
          .flatMap(({ again, was: old, ...c }): Said[] =>
            again === true
              ? [
                  { ...c, did: 'added' },
                  { ...c, did: 'removed', id: old ?? '' },
                ]
              : [c],
          )
          .filter((c) => !ids.has(`${c.what} ${String(c.id)}`));
      const said = together(r.saves.map((s, at) => (at === dark ? null : s.facts)));
      expect(
        sorted(left(said)),
        `run ${String(i)}, without ${String(dark)}: ${JSON.stringify(r.saves.map((s) => s.facts))}`,
      ).toEqual(sorted(left(plainly(r, false))));
    }
  });
});
