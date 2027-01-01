/** `unit:change-text` (SRF-023): each fact in words, and the facts of several saves as those of one. */
import { describe, expect, it } from 'vitest';
import type { BoardChange } from '../../../api/boardHistory';
import { boardHistoryMessages } from '../../../i18n/messages.boardHistory';
import { sentences, together, type Sentence } from './changeText';

const WHEN = { now: Date.UTC(2026, 10, 19, 13, 3), timeZone: 'Europe/London' };
const say = (...c: BoardChange[]): readonly Sentence[] => sentences(c, WHEN);
const words = (...c: BoardChange[]): string =>
  say(...c)
    .map((s) => s.text)
    .join(' | ');
type Parts = NonNullable<BoardChange['parts']>;
const panel = (name: string, parts: Parts, more: Partial<BoardChange> = {}): BoardChange => ({
  what: 'panel',
  did: 'changed',
  id: name,
  name,
  parts,
  ...more,
});
const came = (did: 'added' | 'removed', name: string): BoardChange => ({
  what: 'panel',
  did,
  id: name,
  name,
});

describe('unit:change-text: one fact', () => {
  const CASES: readonly (readonly [string, Sentence['part'], BoardChange])[] = [
    [
      'Renamed from Shop 2 to Checkout',
      'settings',
      { what: 'title', did: 'changed', from: 'Shop 2', to: 'Checkout' },
    ],
    ['Added CPU', 'added', came('added', 'CPU')],
    ['Removed CPU', 'removed', came('removed', 'CPU')],
    ['Added a panel without a title', 'added', { what: 'panel', did: 'added', id: 'p' }],
    ['Changed the query of CPU', 'query', panel('CPU', ['query'])],
    [
      'Changed the look, thresholds and step of CPU',
      'look',
      panel('CPU', ['look', 'thresholds', 'step']),
    ],
    ['Changed the description of CPU', 'settings', panel('CPU', ['description'])],
    [
      'Made CPU a table (was a line chart)',
      'kind',
      panel('CPU', ['kind'], { from: 'line', to: 'table' }),
    ],
    [
      'Changed the query of CPU and made it a table (was a line chart)',
      'query',
      panel('CPU', ['query', 'kind'], { from: 'line', to: 'table' }),
    ],
    [
      'Renamed Load to CPU and changed its query',
      'settings',
      panel('CPU', ['title', 'query'], { from: 'Load', to: 'CPU' }),
    ],
    ['Renamed a panel without a title to CPU', 'settings', panel('CPU', ['title'], { to: 'CPU' })],
    ['Moved CPU to another section', 'layout', panel('CPU', ['section'])],
    [
      'Made CPU a hologram (was a line chart)',
      'kind',
      panel('CPU', ['kind'], { from: 'line', to: 'a hologram' }),
    ],
    ['Added the section Hosts', 'added', { what: 'section', did: 'added', id: 's', name: 'Hosts' }],
    [
      'Removed the section Hosts',
      'removed',
      { what: 'section', did: 'removed', id: 's', name: 'Hosts' },
    ],
    [
      'Renamed the section Servers to Hosts',
      'section',
      {
        what: 'section',
        did: 'changed',
        id: 's',
        name: 'Hosts',
        parts: ['title'],
        from: 'Servers',
        to: 'Hosts',
      },
    ],
    [
      'Changed whether the section Hosts starts open',
      'section',
      { what: 'section', did: 'changed', id: 's', name: 'Hosts', parts: ['open'] },
    ],
    [
      'Renamed the section Servers to Hosts and changed whether it starts open',
      'section',
      {
        what: 'section',
        did: 'changed',
        id: 's',
        name: 'Hosts',
        parts: ['title', 'open'],
        from: 'Servers',
        to: 'Hosts',
      },
    ],
    [
      'Put the sections in another order',
      'section',
      { what: 'section', did: 'changed', parts: ['order'] },
    ],
    ['Added the variable region', 'variable', { what: 'variable', did: 'added', name: 'region' }],
    [
      'Removed the variable region',
      'variable',
      { what: 'variable', did: 'removed', name: 'region' },
    ],
    [
      'Changed the variable region',
      'variable',
      { what: 'variable', did: 'changed', name: 'region' },
    ],
    [
      'Put the variables in another order',
      'variable',
      { what: 'variable', did: 'changed', parts: ['order'] },
    ],
    ['Moved or resized 1 panel', 'layout', { what: 'layout', did: 'changed', n: 1 }],
    ['Moved or resized 3 panels', 'layout', { what: 'layout', did: 'changed', n: 3 }],
    [
      'The board now opens with the time range Last 6 hours',
      'time',
      { what: 'time', did: 'added', to: 'now-6h now' },
    ],
    [
      'Changed the saved time range from Last 1 hour to Last 6 hours',
      'time',
      { what: 'time', did: 'changed', from: 'now-1h now', to: 'now-6h now' },
    ],
    [
      'Changed the saved time range from Last 1 hour to ever',
      'time',
      { what: 'time', did: 'changed', from: 'now-1h now', to: 'ever' },
    ],
    ['Removed the saved time range', 'time', { what: 'time', did: 'removed', from: 'now-1h now' }],
    [
      'Changed the saved refresh from Off to 30s',
      'time',
      { what: 'refresh', did: 'changed', from: 'off', to: '30s' },
    ],
    [
      'The board now opens in the time zone of the browser',
      'time',
      { what: 'zone', did: 'added', to: 'browser' },
    ],
    [
      'Changed the saved time zone from UTC to Asia/Tokyo',
      'time',
      { what: 'zone', did: 'changed', from: 'UTC', to: 'Asia/Tokyo' },
    ],
    [
      'Changed the saved time zone from UTC to the browser’s',
      'time',
      { what: 'zone', did: 'changed', from: 'UTC', to: 'browser' },
    ],
    ['Added a tag', 'tags', { what: 'tags', did: 'added', n: 1 }],
    ['Removed 2 tags', 'tags', { what: 'tags', did: 'removed', n: 2 }],
    ['Changed the tags', 'tags', { what: 'tags', did: 'changed', n: 2 }],
    ['Changed settings of the board', 'settings', { what: 'other', did: 'changed' }],
    [
      'Changed. The version before can’t be read.',
      'settings',
      { what: 'other', did: 'changed', name: 'unreadable' },
    ],
    [
      'Changed settings of the board',
      'settings',
      { what: 'smell', did: 'changed' } as unknown as BoardChange,
    ],
  ];
  it.each(CASES)('%s', (text, part, c) => {
    expect(say(c)).toEqual([{ part, text }]);
  });

  it('every kind of panel has words', () => {
    const kinds = Object.keys(boardHistoryMessages).filter((k) => k.startsWith('kind.'));
    expect(kinds).toHaveLength(18);
  });
});

describe('unit:change-text: several facts', () => {
  it('says nothing of a panel or a section that only got another id', () => {
    const c: BoardChange = { what: 'panel', did: 'changed', id: 'p-9', was: 'p-1', name: 'CPU' };
    expect(words(c, { ...c, what: 'section' }, panel('Load', ['query']))).toBe(
      'Changed the query of Load',
    );
  });

  it('added panels are one sentence and removed ones another, where the first of them stood', () => {
    expect(
      words(came('removed', 'A'), came('removed', 'B'), came('added', 'C'), panel('D', ['query']), {
        what: 'layout',
        did: 'changed',
        n: 2,
      }),
    ).toBe('Removed 2 panels: A, B | Added C | Changed the query of D | Moved or resized 2 panels');
  });

  it('a panel whose name and kind both changed has two facts and one sentence', () => {
    expect(
      words(
        panel('CPU', ['title'], { from: 'Load', to: 'CPU' }),
        panel('CPU', ['query', 'kind'], { from: 'line', to: 'stat' }),
      ),
    ).toBe('Renamed Load to CPU, changed its query and made it a single value (was a line chart)');
  });
});

describe('unit:change-text: several saves as one', () => {
  const all = (...saves: (BoardChange[] | null)[]): string => words(...together(saves));
  const variable = (did: 'added' | 'removed', name: string): BoardChange => ({
    what: 'variable',
    did,
    id: name,
    name,
  });

  it('says each panel once, with all that changed of it', () => {
    expect(
      all([panel('A', ['look'])], [panel('B', ['query'])], [panel('A', ['look', 'thresholds'])]),
    ).toBe('Changed the look and thresholds of A | Changed the query of B');
  });

  it('leaves out what one adds and another removes', () => {
    expect(all([came('added', 'A')], [panel('A', ['query'])], [came('removed', 'A')])).toBe('');
    expect(all([variable('added', 'x')], [variable('removed', 'x')])).toBe('');
  });

  it('never leaves out what one removes and another adds: the id may be another thing’s', () => {
    const errors = { ...came('removed', 'Errors'), id: 'p-2' };
    const latency = { ...came('added', 'Latency'), id: 'p-2' };
    expect(all([errors], [latency])).toBe('Removed Errors | Added Latency');
    // What comes later is about the new one.
    const later = { ...panel('Lag', ['title'], { from: 'Latency', to: 'Lag' }), id: 'p-2' };
    expect(all([errors], [latency], [later])).toBe('Removed Errors | Added Lag');
    expect(all([errors], [latency], [{ ...latency, did: 'removed' }])).toBe('Removed Errors');
    const section = (did: 'added' | 'removed', name: string): BoardChange => ({
      what: 'section',
      did,
      id: 's-1',
      name,
    });
    expect(all([section('removed', 'Hosts')], [section('added', 'Pods')])).toBe(
      'Removed the section Hosts | Added the section Pods',
    );
  });

  it('says so of what was taken away and made again under its name', () => {
    expect(all([came('removed', 'A')], [came('added', 'A')])).toBe('Removed A and added it again');
    expect(all([variable('removed', 'x')], [variable('added', 'x')])).toBe(
      'Removed the variable x and added it again',
    );
  });

  it('says what was removed by the name that it had at first', () => {
    const renamed = { ...panel('B', ['title'], { from: 'A', to: 'B' }), id: 'p' };
    expect(all([renamed], [{ ...came('removed', 'B'), id: 'p' }])).toBe('Removed A');
  });

  it('and by that one also after a save that nothing is known of', () => {
    const at = (c: BoardChange): BoardChange => ({ ...c, id: 'p' });
    expect(all([at(panel('CPU', ['query']))], null, [at(came('removed', 'Load'))])).toBe(
      'Removed CPU',
    );
    const kind = at(panel('B', ['kind'], { from: 'line', to: 'stat' }));
    const title = at(panel('B', ['title'], { from: 'A', to: 'B' }));
    expect(all([kind, title], null, [at(came('removed', 'C'))])).toBe('Removed A');
  });

  it('follows two panels that change their ids for each other’s', () => {
    const a = { ...came('added', 'A'), id: 'p-1' };
    expect(
      all(
        [a],
        [
          { ...panel('B', ['query']), id: 'p-1', was: 'p-2' },
          { ...panel('A', ['look']), id: 'p-2', was: 'p-1' },
        ],
        [{ ...came('removed', 'B'), id: 'p-1' }],
      ),
    ).toBe('Added A | Removed B');
  });

  it('a panel that was added and then changed was added, under its last name', () => {
    expect(
      all([came('added', 'A')], [{ ...panel('B', ['title'], { from: 'A', to: 'B' }), id: 'A' }]),
    ).toBe('Added B');
  });

  it('a panel that was changed and then removed was removed', () => {
    expect(all([panel('A', ['query'])], [came('removed', 'A')])).toBe('Removed A');
  });

  it('follows a panel through a new id', () => {
    expect(all([panel('A', ['look'])], [{ ...panel('A', ['query']), id: 'new', was: 'A' }])).toBe(
      'Changed the look and query of A',
    );
  });

  it('follows one whose id alone changed', () => {
    const c: BoardChange = { ...came('added', 'A'), id: 'p-2' };
    const other: BoardChange = { ...panel('A', ['look']), id: 'p-3', was: 'p-2' };
    delete (other as { parts?: unknown }).parts;
    expect(all([c], [other], [{ ...c, did: 'removed', id: 'p-3' }])).toBe('');
  });

  it('a variable is known by its name, whatever its label is', () => {
    const x = variable('added', 'x');
    expect(all([x], [{ ...x, did: 'changed', name: 'Where' }])).toBe('Added the variable Where');
  });

  it('a name that was cut doesn’t tell whether it came back, and a move to a section may be back', () => {
    const long = `${'x'.repeat(79)}…`;
    const named = (from: string, to: string): BoardChange => ({
      ...panel(to, ['title'], { from, to }),
      id: 'p',
    });
    expect(all([named(long, 'B')], [named('B', long)])).toBe(`Renamed ${long}`);
    const moved = panel('A', ['section']);
    expect(all([moved], [moved])).toBe('Moved A between sections');
    expect(all([{ ...moved, parts: ['title', 'section'], to: 'A' }], [moved])).toBe(
      'Renamed a panel without a title to A and moved it between sections',
    );
  });

  it('a panel without a title keeps none as its first name', () => {
    const kind = { ...panel('A', ['title'], { to: 'A' }), id: 'p' };
    const next = { ...panel('B', ['title'], { from: 'A', to: 'B' }), id: 'p' };
    expect(all([kind], [next])).toBe('Renamed a panel without a title to B');
  });

  it('what it knows of an id that came back in a save without facts', () => {
    const a = { ...came('removed', 'A'), id: 'p-2' };
    const b = { ...panel('B', ['query']), id: 'p-2' };
    expect(all([a], null, [b])).toBe('Removed A | Added B');
    expect(all([a], null, [{ ...came('removed', 'B'), id: 'p-2' }])).toBe('Removed A');
    expect(all([b], null, [{ ...came('added', 'C'), id: 'p-2' }])).toBe('Removed B | Added C');
  });

  it('goes from the first name and kind to the last, and says nothing of one that came back', () => {
    const kind = (from: string, to: string) => panel('A', ['kind'], { from, to });
    expect(all([kind('line', 'stat')], [kind('stat', 'table')])).toBe(
      'Made A a table (was a line chart)',
    );
    expect(all([kind('line', 'stat')], [kind('stat', 'line')])).toBe('');
    expect(
      all(
        [panel('A', ['query', 'kind'], { from: 'line', to: 'stat' })],
        [kind('stat', 'line')],
        [{ ...panel('B', ['title'], { from: 'A', to: 'B' }), id: 'A' }],
      ),
    ).toBe('Renamed A to B and changed its query');
    expect(
      all(
        [{ what: 'title', did: 'changed', from: 'A', to: 'B' }],
        [{ what: 'title', did: 'changed', from: 'B', to: 'A' }],
      ),
    ).toBe('');
  });

  it('a setting goes from the first value to the last', () => {
    expect(
      all(
        [{ what: 'refresh', did: 'added', to: '10s' }],
        [{ what: 'refresh', did: 'changed', from: '10s', to: '1m' }],
      ),
    ).toBe('The board now opens with the refresh 1m');
  });

  it('numbers of moved panels are not added up', () => {
    const moved: BoardChange = { what: 'layout', did: 'changed', n: 2 };
    expect(all([moved])).toBe('Moved or resized 2 panels');
    expect(all([moved], [moved])).toBe('Moved or resized panels');
  });
});
