// prop:saved-address, unit:saved-is-as-saved (SRF-083, T09-022)
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { components } from '../../api/gen/schema';
import { RANK_BY } from '../../boards/rank';
import { DEDUPE_MODES } from '../../logs/dedupe';
import { LOG_MODES, PATTERN_BASELINES } from '../../logs/patternMode';
import { FILTER_PARAM, readBoardParams } from '../../state/boardParams';
import {
  contextSearchString,
  readContextSearch,
  type ContextSearch,
  type SearchParamPair,
} from '../../state/contextSearch';
import { SHOWN } from '../../boards/shown';
import { EXPLORE_KEYS, readExploreParams } from '../../state/exploreParams';
import { LOGS_KEYS, readLogsParams } from '../../state/logsParams';
import { agoMs, LETTERS, PROM_KEYS, readPromAsks } from '../../state/promParams';
import { readSaved } from '../../state/savedParam';
import { FIND_KEYS, readFind, writeFind } from '../../state/tracesParams';
import { START } from '../../pages/traces/find/asks';
import { mulberry32 } from '../../test/random';
import { T } from '../../test/renderApp';
import type { SavedQuerySpec } from '../../api/savedQueries';
import { addressOf, isAsSaved, logSpecOf, promSpecOf, specOf, traceSpecOf } from './spec';

type Pairs = readonly SearchParamPair[];
type Rnd = () => number;
type Lang = SavedQuerySpec['lang'];

const ENV = { nowMs: T, timeZone: 'UTC' };
const NOW: ContextSearch = { from: 'now-3h', to: 'now', refresh: '30s' };
const read = (search: string) => readContextSearch(new URLSearchParams(search), ENV);
const VIS = ['line', 'bars', 'heatmap', 'stat', 'barchart', 'pie', 'stateTimeline'];

const some = <X>(rnd: Rnd, of: readonly X[]): X => {
  const x = of[Math.floor(rnd() * of.length)];
  if (x === undefined) throw new RangeError('nothing to choose from');
  return x;
};
/** A text as people write them, and as they don't: signs of the address, of the languages, of other scripts, over lines. */
const PIECES = [
  ...[
    'up',
    'sum by (job) (',
    ')',
    'rate(a_total[5m])',
    '{app="api"}',
    '|= `x`',
    ' ',
    '\n',
    '\t',
    '&',
    '=',
  ],
  ...[
    '+',
    '%',
    '%20',
    '#',
    '?',
    ';',
    '\\',
    '"',
    "'",
    '$__rate_interval',
    '$x',
    'é',
    '日本',
    '🙂',
    '\u2028',
    '\u0085',
  ],
];
const words = (rnd: Rnd): string =>
  Array.from({ length: Math.floor(rnd() * 6) }, () => some(rnd, PIECES)).join('');
const letters = (rnd: Rnd): string =>
  Array.from(LETTERS)
    .filter(() => rnd() < 0.5)
    .join('');

/** What can stand in the address under each key, good and bad. A key without an entry here fails the test below. */
const VALUES: Readonly<Record<string, (rnd: Rnd) => string>> = {
  q: words,
  letters,
  hide: letters,
  rate: (rnd) => some(rnd, ['off', 'on', '']),
  rateOff: letters,
  cmp: (rnd) => some(rnd, ['1d', '1h30m', '7d', '5y', '1000ms', '007s', '6y', '1s1', '', '999ms']),
  line: (rnd) =>
    some(rnd, [
      '0',
      '-0',
      '90',
      '0.1',
      '-2.5',
      '1e21',
      '5e-324',
      '0x10',
      ' 7 ',
      '',
      'x',
      'Infinity',
    ]),
  vis: (rnd) => some(rnd, [...VIS, 'auto', 'geomap']),
  rank: (rnd) => some(rnd, [...RANK_BY, 'median']),
  shown: (rnd) => some(rnd, [...SHOWN, 'top5']),
  f: (rnd) =>
    `${some(rnd, ['env', 'service.name', '_x', 'job', 'a-b', ''])}${some(rnd, ['=', '=', '=', ''])}` +
    some(rnd, ['prod', 'a=b', ' ', '', 'é'.repeat(200), 'é'.repeat(201), '&"\n', '$x']),
  dir: (rnd) => some(rnd, ['forward', 'backward', '']),
  wrap: (rnd) => some(rnd, ['on', 'off']),
  minimap: (rnd) => some(rnd, ['on', 'off']),
  pretty: (rnd) => some(rnd, ['on', 'off']),
  dedupe: (rnd) => some(rnd, [...DEDUPE_MODES, 'x']),
  view: (rnd) => some(rnd, [...LOG_MODES, 'x']),
  baseline: (rnd) => some(rnd, [...PATTERN_BASELINES, 'x']),
  by: (rnd) =>
    some(rnd, [
      ...['name', 'kind', 'status', 'duration', 'span:name', '', 'x y', '.a', 'scope.name'],
      ...[
        'resource.service.name',
        'span."a b"',
        'span."a"',
        'span."$x"',
        'span."\\x24x"',
        'event.é',
      ],
    ]),
  sel: (rnd) => some(rnd, ['1,2,3,4', '2,1,3,4', 'x', '']),
  show: (rnd) => some(rnd, ['rate', '']),
};
const KEYS = {
  promql: [...new Set([...PROM_KEYS, ...EXPLORE_KEYS, FILTER_PARAM])],
  logql: [...LOGS_KEYS, FILTER_PARAM],
  traceql: FIND_KEYS,
} as const;
/** How one likes to read lines, or to see a picture, stays with the reader; a selection is of its time range. */
const NOT_SAVED = { logql: ['wrap', 'pretty', 'minimap'], traceql: ['sel', 'show', 'view'] };

/** An address of the page, any of its keys there or not, some twice, with keys that aren't its own. */
function address(rnd: Rnd, lang: Lang): Pairs {
  const out: SearchParamPair[] = [];
  for (const key of KEYS[lang]) {
    const make = VALUES[key];
    if (make === undefined) throw new Error(`${key} has no values here: is it saved?`);
    const most = key === 'q' ? 7 : key === FILTER_PARAM ? 4 : 1;
    if (key !== 'q' && rnd() < 0.4) continue;
    for (let n = Math.ceil(rnd() * most); n > 0; n--) out.push([key, make(rnd)]);
    if (rnd() < 0.05) out.push([key, make(rnd)]);
  }
  // Letters with gaps, as many as there are queries.
  const queries = out.filter(([k]) => k === 'q').length;
  if (lang === 'promql' && rnd() < 0.6 && queries <= LETTERS.length) {
    let own = Array.from(LETTERS);
    while (own.length > queries) own = own.filter((l) => l !== some(rnd, own));
    out.splice(0, out.length, ...out.filter(([k]) => k !== 'letters'), ['letters', own.join('')]);
  }
  if (rnd() < 0.3) out.push(['tz', 'Asia/Tokyo']);
  if (rnd() < 0.3) out.push(['saved', 'other.1']);
  if (rnd() < 0.3) out.push(['var-x', 'y']);
  // As every page gets them: read out of a whole address.
  return read(contextSearchString(NOW, out)).rest;
}

const blank = (text: string) => text.replaceAll('\u0085', '').trim() === '';
const NUL = '\u0000';
const bytes = (text: string) => new TextEncoder().encode(text).length;
/** All that the page shows of what can be saved, by its own readers. */
function view(lang: Lang, rest: Pairs): unknown {
  if (lang === 'traceql') {
    const { q, by } = readFind(rest);
    return { q: q.trim() === '' ? START : q, by };
  }
  const { filters } = readBoardParams(rest);
  if (lang === 'logql') {
    const { q, dir, dedupe, mode, patternBaseline } = readLogsParams(rest);
    return { q, dir, dedupe, mode, patternBaseline, filters };
  }
  const { queries, cmp, line } = readPromAsks(rest);
  const { vis, rank } = readExploreParams(rest);
  // As it is drawn: there is no line at -0.
  const limit = line === null ? null : line + 0;
  return { queries: queries.filter((x) => !blank(x.text)), cmp, limit, vis, rank, filters };
}
/** What isn't saved: keys that aren't the page's, and how one likes to read lines. */
function others(lang: Lang, rest: Pairs): unknown {
  const { wrap, prettify, minimap } = readLogsParams(rest);
  const { show, stands } = readFind(rest);
  const pairs = rest.filter(([k]) => k !== 'saved' && !KEYS[lang].includes(k));
  return {
    pairs,
    ...(lang === 'logql' ? { wrap, prettify, minimap } : {}),
    ...(lang === 'traceql' ? { show, stands } : {}),
  };
}

/** The server's check of a spec (`server/internal/spec/savedquery.go`); the examples below are tested on both sides. */
function faults(s: SavedQuerySpec): string[] {
  const out: string[] = [];
  const must = (ok: boolean, what: string) => {
    if (!ok) out.push(what);
  };
  const of = (value: string | undefined, all: readonly string[], what: string) => {
    must(value === undefined || all.includes(value), what);
  };
  const isProm = s.lang === 'promql';
  must(s.queries.length >= 1 && s.queries.length <= (isProm ? 6 : 1), 'queries');
  s.queries.forEach((x, i) => {
    must(/^[A-F]$/.test(x.ref) && x.ref > (s.queries[i - 1]?.ref ?? ''), 'ref');
    must(isProm || (x.ref === 'A' && !('rate' in x) && !('hidden' in x)), 'logql');
    must(!blank(x.text) && !x.text.includes(NUL), 'text');
  });
  must(s.queries.reduce((sum, x) => sum + bytes(x.text), 0) <= 65_536, 'texts');
  const names = (s.filters ?? []).map((f) => f.name);
  must(names.length <= 20 && new Set(names).size === names.length, 'filters');
  for (const f of s.filters ?? []) {
    must(/^[A-Za-z_][A-Za-z0-9_.]{0,99}$/.test(f.name), 'name');
    must(f.value !== '' && Array.from(f.value).length <= 200 && !f.value.includes(NUL), 'value');
  }
  must(isProm || s.chart === undefined, 'chart');
  must(s.lang === 'logql' || s.lines === undefined, 'lines');
  must(s.lang === 'traceql' ? s.filters === undefined : s.traces === undefined, 'traces');
  must(
    Object.keys(s.traces ?? {}).every((k) => k === 'by'),
    'a member of traces',
  );
  const { by } = s.traces ?? {};
  must(
    by === undefined ||
      /^(name|kind|status|(resource|span|event|instrumentation)\.([a-z_][\w.\-/]*|".+"))$/i.test(
        by,
      ),
    'by',
  );
  of(s.chart?.vis, VIS, 'vis');
  of(s.chart?.rankBy, ['mean', 'max', 'p95', 'last', 'step'], 'rankBy');
  of(s.chart?.shown, SHOWN, 'shown');
  const { compare } = s.chart ?? {};
  must(compare === undefined || (agoMs(compare) !== null && compare.length <= 64), 'compare');
  must(s.chart?.limit === undefined || Number.isFinite(s.chart.limit), 'limit');
  of(s.lines?.order, ['newest', 'oldest'], 'order');
  of(s.lines?.dedupe, ['exact', 'numbers', 'signature'], 'dedupe');
  of(s.lines?.view, ['patterns'], 'view');
  of(s.lines?.baseline, ['prev', '1d'], 'baseline');
  return out;
}

const saved = (spec: SavedQuerySpec) => ({ uid: 'q-1', etag: '42', spec });
/** Through the database and back. */
const stored = (spec: SavedQuerySpec) => JSON.parse(JSON.stringify(spec)) as SavedQuerySpec;

describe('an address, its spec and the address again (prop:saved-address)', () => {
  it.each(['promql', 'logql', 'traceql'] as const)(
    '%s: gives the same view, whatever page it is opened on',
    (lang) => {
      const rnd = mulberry32(83);
      let asked = 0;
      for (let i = 0; i < 1_000; i++) {
        const from = address(rnd, lang);
        const onto = address(rnd, lang);
        const said = JSON.stringify([from, onto]);
        const spec = specOf[lang](from);
        if (spec === null) {
          const texts = from.filter(([k]) => k === 'q').map(([, v]) => v);
          expect(texts.slice(0, lang === 'promql' ? 6 : 1).every(blank), said).toBe(true);
          continue;
        }
        asked++;
        expect(faults(spec), said).toEqual([]);
        const there = read(addressOf(saved(stored(spec)), { search: NOW, rest: onto }));
        expect(view(lang, there.rest), said).toEqual(view(lang, from));
        expect(readSaved(there.rest)).toEqual({ uid: 'q-1', etag: '42' });
        expect(there.search).toEqual(NOW);
        expect(others(lang, there.rest), said).toEqual(others(lang, onto));
        expect(specOf[lang](there.rest), said).toEqual(stored(spec));
        expect(isAsSaved(stored(spec), from), said).toBe(true);
        expect(isAsSaved(stored(spec), there.rest), said).toBe(true);
        // It is canonical: the page doesn't write it once more.
        expect(contextSearchString(there.search, there.rest)).toBe(
          addressOf(saved(spec), { search: NOW, rest: there.rest }),
        );
      }
      expect(asked).toBeGreaterThan(700);
    },
  );

  it('has each member by its name', () => {
    expect(
      promSpecOf(
        read(
          '?q=up&q=&q=b_total&q=c&letters=ABDF&hide=BD&rate=off&rateOff=BF&cmp=1h30m&line=0&vis=bars&rank=step&f=env%3Dprod&f=a%3Db%3Dc',
        ).rest,
      ),
    ).toEqual({
      lang: 'promql',
      queries: [
        { ref: 'A', text: 'up', rate: false },
        { ref: 'D', text: 'b_total', hidden: true },
        { ref: 'F', text: 'c', rate: false },
      ],
      filters: [
        { name: 'env', value: 'prod' },
        { name: 'a', value: 'b=c' },
      ],
      chart: { vis: 'bars', rankBy: 'step', compare: '1h30m', limit: 0 },
    });
    expect(
      logSpecOf(
        read('?q=%7Ba%3D%22b%22%7D&dir=forward&dedupe=numbers&view=patterns&baseline=prev&wrap=on')
          .rest,
      ),
    ).toEqual({
      lang: 'logql',
      queries: [{ ref: 'A', text: '{a="b"}' }],
      lines: { order: 'oldest', dedupe: 'numbers', view: 'patterns', baseline: 'prev' },
    });
    expect(
      traceSpecOf(
        read('?q=%7B+status+%3D+error+%7D&by=resource.service.name&sel=1,2,3,4&show=rate&view=3d')
          .rest,
      ),
    ).toEqual({
      lang: 'traceql',
      queries: [{ ref: 'A', text: '{ status = error }' }],
      traces: { by: 'resource.service.name' },
    });
  });

  it('says nothing of what is as usual, and nothing at all of a page without a query', () => {
    expect(promSpecOf([['q', 'up']])).toEqual({
      lang: 'promql',
      queries: [{ ref: 'A', text: 'up' }],
    });
    expect(logSpecOf([['q', 'x']])).toEqual({ lang: 'logql', queries: [{ ref: 'A', text: 'x' }] });
    for (const rest of [[], [['q', ' \n']], [['vis', 'bars']]] as Pairs[]) {
      expect(promSpecOf(rest)).toBeNull();
      expect(logSpecOf(rest)).toBeNull();
    }
  });

  it('of traces: no text is all requests, which is saved as it stands there', () => {
    const spec = {
      lang: 'traceql',
      queries: [{ ref: 'A', text: START }],
    } as const satisfies SavedQuerySpec;
    for (const rest of [[], [['q', ' ']], [['q', START]], [['by', 'duration']]] as Pairs[])
      expect(traceSpecOf(rest)).toEqual(spec);
    // As the page writes it: the beginning isn't in the address.
    expect(read(addressOf(saved(spec), { search: NOW, rest: [['q', '{ }']] })).rest).toEqual([
      ['saved', 'q-1.42'],
    ]);
  });

  it('of traces: a selection goes with its query, and the picture stays', () => {
    const rest = read('?q=a&by=name&sel=1,2,3,4&show=rate&view=3d&f=a%3Db&saved=x.1').rest;
    const spec: SavedQuerySpec = { lang: 'traceql', queries: [{ ref: 'A', text: '{ }' }] };
    const there = read(addressOf(saved(spec), { search: NOW, rest })).rest;
    expect(there).toEqual([
      ['f', 'a=b'],
      ['q', '{ }'],
      ['saved', 'q-1.42'],
      ['show', 'rate'],
      ['view', '3d'],
    ]);
    // The page writes the same.
    expect(writeFind(there, readFind(there))).toEqual(there);
  });

  it('keeps what the server refuses, so that it is said', () => {
    const long = 'x'.repeat(65_537);
    for (const text of ['a\u0000b', long]) {
      expect(promSpecOf([['q', text]])?.queries[0]?.text).toBe(text);
      expect(logSpecOf([['q', text]])?.queries[0]?.text).toBe(text);
    }
    expect(
      logSpecOf([
        ['f', 'a=\u0000'],
        ['q', 'x'],
      ])?.filters,
    ).toEqual([{ name: 'a', value: '\u0000' }]);
  });

  it('leaves nothing of the query that was there before', () => {
    const rest = read(
      '?q=a&q=b&letters=CE&hide=C&rate=off&rateOff=E&cmp=1d&line=9&vis=pie&rank=max&f=a%3Db&saved=x.1&tz=UTC',
    ).rest;
    expect(
      read(
        addressOf(saved({ lang: 'promql', queries: [{ ref: 'A', text: 'up' }] }), {
          search: NOW,
          rest,
        }),
      ).rest,
    ).toEqual([
      ['q', 'up'],
      ['saved', 'q-1.42'],
      ['tz', 'UTC'],
    ]);
    const lines = read(
      '?q=a&dir=forward&dedupe=exact&view=patterns&baseline=1d&f=a%3Db&wrap=on&pretty=on&minimap=off',
    ).rest;
    expect(
      read(
        addressOf(saved({ lang: 'logql', queries: [{ ref: 'A', text: 'x' }] }), {
          search: NOW,
          rest: lines,
        }),
      ).rest,
    ).toEqual([
      ['minimap', 'off'],
      ['pretty', 'on'],
      ['q', 'x'],
      ['saved', 'q-1.42'],
      ['wrap', 'on'],
    ]);
  });
});

/** Read by the server's tests too, and by those of the API's schema. */
const EXAMPLES = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '../../../../api/fixtures/saved-queries/specs.json'),
    'utf8',
  ),
) as Record<
  'accepted' | 'refused',
  { name: string; spec: components['schemas']['SavedQuerySpec'] }[]
>;

describe('the examples that the server is tested with', () => {
  it.each(EXAMPLES.accepted)('$name: opens as it was saved', ({ spec }) => {
    expect(faults(spec)).toEqual([]);
    const there = read(addressOf(saved(spec), { search: NOW, rest: [] })).rest;
    expect(isAsSaved(spec, there)).toBe(true);
    const again = specOf[spec.lang](there);
    expect(again).not.toBeNull();
    if (again !== null) expect(isAsSaved(again, there)).toBe(true);
    expect(again?.queries.map((x) => x.text)).toEqual(spec.queries.map((x) => x.text));
  });

  it.each(EXAMPLES.refused)('$name: is a fault here too', ({ spec }) => {
    expect(faults(spec)).not.toEqual([]);
  });
});

describe('whether the page still shows it (unit:saved-is-as-saved)', () => {
  const prom =
    '?from=now-1h&to=now&refresh=off&cmp=1d&f=a%3Db&hide=C&letters=AC&line=9&q=up&q=c&rank=max&rateOff=C&shown=top10&vis=bars';
  const logs =
    '?from=now-1h&to=now&refresh=off&baseline=1d&dedupe=exact&dir=forward&f=a%3Db&q=x&view=patterns';
  const traces = '?from=now-1h&to=now&refresh=off&by=name&q=%7B+status+%3D+error+%7D';
  /** A search with another value for `key`; null: without it. */
  const other = (search: string, key: string, value: string | null): Pairs => {
    const p = new URLSearchParams(search);
    if (value === null) p.delete(key);
    else p.set(key, value);
    return read('?' + p.toString()).rest;
  };
  const asSaved = (lang: Lang, search: string, now: Pairs): boolean => {
    const spec = specOf[lang](read(search).rest);
    if (spec === null) throw new Error('nothing is asked');
    return isAsSaved(spec, now);
  };

  it('the order of keys, another range, a name and how lines are read are no change', () => {
    const turned = [...new URLSearchParams(prom)].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0));
    expect(asSaved('promql', prom, turned)).toBe(true);
    for (const [key, value] of [
      ['from', 'now-7d'],
      ['to', 'now-1m'],
      ['refresh', '10s'],
      ['tz', 'UTC'],
      ['saved', 'a.1'],
    ] as const) {
      expect(asSaved('promql', prom, other(prom, key, value)), key).toBe(true);
      expect(asSaved('logql', logs, other(logs, key, value)), key).toBe(true);
    }
    for (const [key, value] of [
      ['wrap', 'on'],
      ['pretty', 'on'],
      ['minimap', 'off'],
    ] as const)
      expect(asSaved('logql', logs, other(logs, key, value)), key).toBe(true);
  });

  it('of traces neither is a selection, nor how the picture stands', () => {
    for (const [key, value] of [
      ['from', 'now-7d'],
      ['saved', 'a.1'],
      ['sel', '1,2,3,4'],
      ['show', 'rate'],
      ['view', '3d'],
    ] as const)
      expect(asSaved('traceql', traces, other(traces, key, value)), key).toBe(true);
    // Another way to write the same attribute.
    expect(asSaved('traceql', traces, other(traces, 'by', 'span:name'))).toBe(true);
  });

  it('nor is a value as usual that is written out, in the address or by a program', () => {
    expect(
      asSaved('promql', '?q=up', [
        ['letters', 'A'],
        ['q', 'up'],
        ['q', ' '],
        ['rank', 'mean'],
        ['rate', 'on'],
        ['vis', 'auto'],
      ]),
    ).toBe(true);
    expect(
      isAsSaved(
        {
          lang: 'promql',
          queries: [{ hidden: false, rate: true, text: 'up', ref: 'A' }],
          filters: [],
          chart: { rankBy: 'mean' },
        },
        [['q', 'up']],
      ),
    ).toBe(true);
    expect(
      isAsSaved({ lines: { order: 'newest' }, queries: [{ text: 'x', ref: 'A' }], lang: 'logql' }, [
        ['q', 'x'],
      ]),
    ).toBe(true);
  });

  it.each([
    ...(
      [
        ['cmp', '2d'],
        ['f', 'a=c'],
        ['hide', 'A'],
        ['letters', 'AB'],
        ['line', '9.5'],
        ['q', 'up'],
        ['rank', 'step'],
        ['rate', 'off'],
        ['rateOff', ''],
        ['shown', 'all'],
        ['vis', 'line'],
      ] as const
    ).map(([key, value]) => ['promql', key, value, prom] as const),
    ...(
      [
        ['baseline', 'prev'],
        ['dedupe', 'numbers'],
        ['dir', 'backward'],
        ['f', 'b=b'],
        ['q', 'y'],
        ['view', 'lines'],
      ] as const
    ).map(([key, value]) => ['logql', key, value, logs] as const),
    ...(
      [
        ['by', 'kind'],
        ['q', '{ }'],
      ] as const
    ).map(([key, value]) => ['traceql', key, value, traces] as const),
  ])('%s: another %s is a change (%s)', (lang, key, value, search) => {
    expect(asSaved(lang, search, other(search, key, value))).toBe(false);
    if (key !== 'rate') expect(asSaved(lang, search, other(search, key, null))).toBe(false);
  });

  it('every key of a page is in one of the two lists above', () => {
    const tried = (search: string) => [...new URLSearchParams(search).keys()];
    expect(new Set([...tried(prom), 'rate'])).toEqual(
      new Set([...KEYS.promql, 'from', 'to', 'refresh']),
    );
    expect(new Set([...tried(logs), ...NOT_SAVED.logql])).toEqual(
      new Set([...KEYS.logql, 'from', 'to', 'refresh']),
    );
    expect(new Set([...tried(traces), ...NOT_SAVED.traceql])).toEqual(
      new Set([...KEYS.traceql, 'from', 'to', 'refresh']),
    );
  });

  it('a page without a query is no longer it', () => {
    expect(asSaved('promql', prom, [])).toBe(false);
    expect(asSaved('logql', logs, [])).toBe(false);
  });

  it('nor is anything a query that the page reads as nothing', () => {
    for (const lang of ['promql', 'logql'] as const) {
      const spec = { lang, queries: [{ ref: 'A' as const, text: '\uFEFF' }] };
      for (const rest of [[], [['q', '\uFEFF']]] as Pairs[])
        expect(isAsSaved(spec, rest), lang).toBe(false);
    }
  });
});
