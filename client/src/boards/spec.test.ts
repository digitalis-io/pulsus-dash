/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSpec, DataVisKind, PanelSpec, VisOptions } from '../api/types';
import { messages } from '../i18n/messages.en-GB';
import { panelMessages } from '../i18n/messages.panels';
import { fieldMessage, saveFieldMessage } from './fieldMessages';
import { FIELD_KINDS } from './fields';
import { GRID_LIMITS } from './layout';
import { keepAxes } from './axes';
import { geomapOptions, histogramOptions, keepOptions, OPTION_ORDER } from './options';
import { withKind } from './kindChange';
import { boardListOptions } from '../widgets/boardList/options';
import {
  canonicalJson,
  checkBoardSpec,
  isRfc3339Offset,
  MAX_CONTENT_BYTES,
  MAX_ZONES,
  nextId,
  nextPanelId,
  nextSectionId,
} from './spec';

/** `api/fixtures/board-spec/` (vitest runs in `client/`). */
const FIXTURES = join(process.cwd(), '..', 'api', 'fixtures', 'board-spec');

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

interface Case {
  name: string;
  spec?: unknown;
  raw?: string;
  fields: { pointer: string; message_key: string }[];
  /** What the client expects instead of `fields` (zone existence is the server's only). */
  client_fields?: { pointer: string; message_key: string }[];
}

const cases = fixture('invalid.json') as Case[];

type Step = NonNullable<PanelSpec['vis']['thresholds']>['steps'][number];
const STEP: Step = { value: 1, state: 'watch', label: '' };

function v2Full(): BoardSpec {
  return fixture('v2-full.json') as BoardSpec;
}

/** The (mutable) threshold steps of top-level panel `i`. */
function stepsOf(spec: BoardSpec, i: number): Step[] {
  const steps = spec.panels[i]?.vis.thresholds?.steps;
  if (steps === undefined) throw new Error(`panel ${String(i)} has no thresholds`);
  return steps;
}

function panel(id: string, [x, y, w, h]: readonly number[]): PanelSpec {
  return {
    id,
    title: id,
    grid: { x: x ?? 0, y: y ?? 0, w: w ?? 1, h: h ?? 1 },
    query: { lang: 'promql', text: 'up' },
    vis: { kind: 'line' },
  };
}

describe('unit:board-spec-geomap (TS)', () => {
  const geomap = (options: unknown, thresholds?: unknown) => ({
    title: 'B',
    panels: [
      {
        id: 'p-1',
        title: 'A',
        grid: { x: 0, y: 0, w: 6, h: 8 },
        query: { lang: 'promql', text: 'up' },
        vis: { kind: 'geomap', options, ...(thresholds === undefined ? {} : { thresholds }) },
      },
    ],
    sections: [],
  });
  const O = '/panels/0/vis/options';

  it('defaults by geomapOptions', () => {
    const d = {
      location: { mode: 'auto' },
      reducer: 'last',
      size: { by: 'value', min: 4, max: 20 },
      colour: 'group',
      groupBy: null,
      symbol: 'circle',
      labels: 'auto',
      cluster: true,
      wheelZoom: true,
      view: null,
    };
    expect(geomapOptions({})).toEqual(d);
    expect(geomapOptions(undefined)).toEqual(d);
    expect(geomapOptions({ size: { min: 6 }, groupBy: null, view: null })).toEqual({
      ...d,
      size: { by: 'value', min: 6, max: 20 },
    });
    expect(
      geomapOptions({
        location: { mode: 'lookup', field: 'r', gazetteer: 'region', country: 'GB' },
        reducer: 'max',
        size: { by: 'fixed', min: 6, max: 30 },
        colour: 'state',
        groupBy: 'env',
        symbol: 'diamond',
        labels: 'none',
        cluster: false,
        wheelZoom: false,
        view: { lat: 50, lon: 5, zoom: 4 },
      }),
    ).toEqual({
      location: { mode: 'lookup', field: 'r', gazetteer: 'region', country: 'GB' },
      reducer: 'max',
      size: { by: 'fixed', min: 6, max: 30 },
      colour: 'state',
      groupBy: 'env',
      symbol: 'diamond',
      labels: 'none',
      cluster: false,
      wheelZoom: false,
      view: { lat: 50, lon: 5, zoom: 4 },
    });
  });

  it('the v7 fixture is valid; null is a value of groupBy and view only', () => {
    const x = fixture('v7-geomap.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    expect(x.panels[0]?.vis.kind).toBe('geomap');
    expect(JSON.parse(canonicalJson(x))).toEqual(x);
    expect(checkBoardSpec(geomap({}))).toEqual([]);
    expect(checkBoardSpec(geomap({ groupBy: null, view: null }))).toEqual([]);
    // Null is only a value of groupBy and view.
    expect(checkBoardSpec(geomap({ symbol: null }))).toEqual([
      { pointer: `${O}/symbol`, messageKey: 'board.json.null' },
    ]);
    expect(checkBoardSpec(geomap({ view: { lat: 0, lon: 0, zoom: null } }))).toEqual([
      { pointer: `${O}/view/zoom`, messageKey: 'board.json.null' },
    ]);
  });

  it('geomap rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('geomap-'));
    expect(rows.map((c) => c.name)).toEqual([
      'geomap-size-min',
      'geomap-size-order',
      'geomap-colour-state',
      'geomap-groupby',
      'geomap-view-zoom',
      'geomap-view-lon',
      'geomap-depth',
      'geomap-location',
      'geomap-labels',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the option rules, as the server', () => {
    const at = (key: string, value: unknown, th?: unknown) =>
      checkBoardSpec(geomap({ [key]: value }, th));
    const bad = (key: string) => [
      { pointer: `${O}/${key}`, messageKey: `board.options.${key}.invalid` },
    ];
    const th = { direction: 'above', steps: [{ value: 1, state: 'watch', label: '' }] };
    expect(at('colour', 'state', th)).toEqual([]);
    expect(at('colour', 'state')).toEqual(bad('colour'));
    expect(at('colour', 'pink', th)).toEqual(bad('colour'));
    for (const size of [{ min: 2 }, { min: 40, max: 40 }, { by: 'fixed' }, { max: 4 }, {}])
      expect(at('size', size), JSON.stringify(size)).toEqual([]);
    for (const size of [{ min: 1 }, { min: 5, max: 4 }, { max: 41 }, { min: 30 }, { by: 'area' }])
      expect(at('size', size), JSON.stringify(size)).toEqual(bad('size'));
    for (const view of [
      { lat: 85.0511, lon: -180, zoom: 0 },
      { lat: -85.0511, lon: 179.999, zoom: 14 },
    ])
      expect(at('view', view), JSON.stringify(view)).toEqual([]);
    for (const view of [
      { lat: 85.06, lon: 0, zoom: 1 },
      { lat: 0, lon: 180, zoom: 1 },
      { lat: 0, lon: -180.1, zoom: 1 },
      { lat: 0, lon: 0, zoom: -1 },
      { lat: 0, lon: 0, zoom: 15 },
    ])
      expect(at('view', view), JSON.stringify(view)).toEqual(bad('view'));
    for (const location of [
      { mode: 'auto' },
      { mode: 'coords', lat: 'lat', lon: 'lon' },
      { mode: 'geohash', field: 'gh' },
      { mode: 'lookup', field: 'iata', gazetteer: 'iata' },
      { mode: 'lookup', field: 'r', gazetteer: 'region', country: 'GB' },
    ])
      expect(at('location', location), JSON.stringify(location)).toEqual([]);
    for (const location of [
      { mode: 'auto', field: 'x' },
      { mode: 'coords', lat: 'lat' },
      { mode: 'coords', lat: '1x', lon: 'lon' },
      { mode: 'geohash' },
      { mode: 'lookup', field: 'x' },
      { mode: 'lookup', field: 'x', gazetteer: 'moon' },
      { mode: 'lookup', field: 'x', gazetteer: 'iata', country: 'GB' },
      { mode: 'lookup', field: 'x', gazetteer: 'region', country: 'gb' },
      { mode: 'map' },
    ])
      expect(at('location', location), JSON.stringify(location)).toEqual(bad('location'));
    expect(at('location', { lat: 'x' })).toEqual([
      { pointer: `${O}/location/mode`, messageKey: 'board.json.required' },
    ]);
    expect(at('groupBy', 'env')).toEqual([]);
    expect(at('groupBy', '')).toEqual(bad('groupBy'));
    expect(at('symbol', 'star')).toEqual(bad('symbol'));
    expect(at('labels', 'none')).toEqual([]);
    expect(at('cluster', 'yes')).toEqual([
      { pointer: `${O}/cluster`, messageKey: 'board.json.type' },
    ]);
    for (const key of ['tilt', 'projection', 'perspective', 'shadow', '3d', 'depth'])
      expect(at(key, 1), key).toEqual([
        { pointer: `${O}/${key}`, messageKey: 'board.json.unknownKey' },
      ]);
  });

  it('the save text: the old server’s unsupported kind on a geomap panel only (§4.5)', () => {
    const spec = geomap({}) as unknown as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/kind',
        messageKey: 'board.vis.kind.invalid',
      }),
    ).toBe('This server does not support map panels yet');
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/options/size',
        messageKey: 'board.options.size.invalid',
      }),
    ).toBe(fieldMessage('board.options.size.invalid'));
    expect(fieldMessage('board.options.size.invalid')).not.toBe(fieldMessage('board.json.invalid'));
    const line = {
      ...spec,
      panels: spec.panels.map((p) => ({ ...p, vis: { kind: 'line' } })),
    } as BoardSpec;
    expect(
      saveFieldMessage(line, {
        pointer: '/panels/0/vis/kind',
        messageKey: 'board.vis.kind.invalid',
      }),
    ).toBe(fieldMessage('board.vis.kind.invalid'));
  });
});

describe('unit:board-spec (TS)', () => {
  it('v1 fixtures round-trip', () => {
    for (const name of ['v1-minimal.json', 'v1-full.json']) {
      const x = fixture(name);
      expect(checkBoardSpec(x), name).toEqual([]);
      expect(JSON.parse(canonicalJson(x)), name).toEqual(x);
    }
    expect(canonicalJson(fixture('v1-minimal.json'))).toBe(
      '{"panels":[],"sections":[],"title":"New board"}',
    );
  });

  it('invalid fixtures match the server', () => {
    const raw: string[] = [];
    for (const c of cases) {
      if (c.raw !== undefined) {
        raw.push(c.name);
        continue;
      }
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        (c.client_fields ?? c.fields).map((f) => ({
          pointer: f.pointer,
          messageKey: f.message_key,
        })),
      );
    }
    expect(cases.filter((c) => c.client_fields !== undefined).map((c) => c.name)).toEqual([
      'w-zone-unknown',
      'board-time-zone-unknown',
    ]);
    expect(raw.sort()).toEqual(
      [
        'not-json',
        'trailing-data',
        'empty-body',
        'duplicate-key',
        'float-grid',
        'exp-grid',
        'threshold-value-range',
      ].sort(),
    );
  });

  it('v2 fixture is valid; invalid rows match', () => {
    expect(checkBoardSpec(fixture('v2-full.json'))).toEqual([]);
    const names = new Set(cases.map((c) => c.name));
    for (const n of [
      'threshold-direction',
      'threshold-value-tiny',
      'legend-mode',
      'vis-unknown-key',
    ])
      expect(names.has(n), n).toBe(true);
    // A raw row: `JSON.parse` reads 1e400 as Infinity, which is not a JSON number either.
    const big = cases.find((c) => c.name === 'threshold-value-range');
    expect(checkBoardSpec(JSON.parse(big?.raw ?? 'null'))).toEqual([
      { pointer: '/panels/0/vis/thresholds/steps/0/value', messageKey: 'board.json.type' },
    ]);
  });

  it("v3 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v3-full.json');
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v3CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '293e4cd4027bf9803c3ce2e467f36d8c41fb0f5b102804b496700df48c22d193',
    );
    const names = new Set(cases.map((k) => k.name));
    for (const n of [
      'options-depth-keys',
      'options-wrong-kind-type',
      'options-before-kind',
      'options-bad-kind-after',
      'options-bad-kind-before',
      'options-kind-not-string',
      'options-types',
      'options-not-object',
      'options-categoryBy',
      'options-max-range',
      'options-min-eq-max',
      'options-enums',
      'options-stat-text-grid',
      'options-in-section',
    ])
      expect(names.has(n), n).toBe(true);
  });

  it("v4 fixture is valid, keeps its tag order, and its canonical form is the server's", () => {
    const x = fixture('v4-board-tags.json');
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    expect(c).toContain('"tags":["team:payments","prod"]');
    // The Go suite (board_test.go v4CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '1ee8fecd5dbd9f6d70f5b8552f8a5aeb312f9499c5e969ff7d2a231d753e3a3f',
    );
    expect(checkBoardSpec({ title: 'T', panels: [], sections: [], tags: [] })).toEqual([]);
  });

  it("v5 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v5-widgets.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v5CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'a42813fc4b36e478ec6dac2a4b5707bd1c50377def15a749ea2d34a8b6bd134f',
    );
    const withQuery = [...x.panels, ...x.sections.flatMap((s) => s.panels)]
      .filter((p) => 'query' in p)
      .map((p) => p.id);
    expect(withQuery).toEqual(['p-5']);
  });

  it("v6 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v6-board-list.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v6CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'f34068a04a37a48064fc82720a092473249c985e3cfd9e0f30f8103fbb7b5e87',
    );
    const withQuery = [...x.panels, ...x.sections.flatMap((s) => s.panels)]
      .filter((p) => 'query' in p)
      .map((p) => p.id);
    expect(withQuery).toEqual(['p-5']);
  });

  it('board-list rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('bl-'));
    expect(rows).toHaveLength(14);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
    expect(
      [
        'board.options.mode.invalid',
        'board.options.sort.invalid',
        'board.options.query.invalid',
        'board.options.tag.invalid',
        'board.options.limit.invalid',
      ].map(fieldMessage),
    ).toEqual([
      'Choose a listed mode.',
      'Choose a listed sort order.',
      'Use up to 100 characters without control characters, in search mode only.',
      'Use one valid tag, in tag mode only.',
      'Use a whole number from 1 to 50.',
    ]);
  });

  it('board-list bounds, as the server', () => {
    const O = '/panels/0/vis/options';
    const list = (options: unknown) => ({
      title: 'B',
      panels: [
        {
          id: 'p-1',
          title: 'A',
          grid: { x: 0, y: 0, w: 6, h: 8 },
          vis: { kind: 'boardList', options },
        },
      ],
      sections: [],
    });
    const search = (query: string) => list({ mode: 'search', query });
    expect(checkBoardSpec(search('é'.repeat(100)))).toEqual([]);
    for (const limit of [1, 50, 1e1])
      expect(checkBoardSpec(list({ limit })), String(limit)).toEqual([]);
    expect(checkBoardSpec(search('a\u0085b'))).toEqual([
      { pointer: `${O}/query`, messageKey: 'board.options.query.invalid' },
    ]);
    expect(checkBoardSpec(search('a\u0000'))).toEqual([
      { pointer: `${O}/query`, messageKey: 'board.string.nul' },
    ]);
  });

  it('board-list options with the defaults', () => {
    expect(boardListOptions({})).toEqual({
      mode: 'starred',
      query: '',
      tag: null,
      limit: 10,
      sort: 'default',
    });
    expect(boardListOptions()).toEqual(boardListOptions({}));
    expect(boardListOptions({ mode: 'tag', tag: 'a', limit: 5 })).toEqual({
      mode: 'tag',
      query: '',
      tag: 'a',
      limit: 5,
      sort: 'default',
    });
  });

  it('widget rows match the server, and their keys have en-GB text', () => {
    const byName = new Map(cases.map((c) => [c.name, c]));
    const rows = cases.filter((c) => c.name.startsWith('w-'));
    expect(rows).toHaveLength(23);
    for (const c of rows) {
      expect(byName.get(c.name), c.name).toBe(c);
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
    for (const key of [
      'board.panel.query.forbidden',
      'board.panel.query.required',
      'board.options.mode.invalid',
      'board.options.content.tooLong',
      'board.options.language.invalid',
      'board.options.zones.invalid',
      'board.options.zones.duplicate',
      'board.options.hourCycle.invalid',
      'board.options.countdown.invalid',
    ]) {
      expect(messages, key).toHaveProperty(`field.${key}`);
      expect(fieldMessage(key), key).not.toBe(fieldMessage('board.no.such.key'));
    }
    expect(messages).toHaveProperty('widget.kindUnavailable');
  });

  it('widget limits', () => {
    const O = '/panels/0/vis/options';
    const widget = (vis: unknown) => ({
      title: 'B',
      panels: [{ id: 'p-1', title: 'A', grid: { x: 0, y: 0, w: 6, h: 8 }, vis }],
      sections: [],
    });
    const text = (content: string) => widget({ kind: 'text', options: { content } });
    const zone = (tz: string, label = '') => ({ tz, label });
    const zones = (n: number) =>
      widget({
        kind: 'clock',
        options: {
          zones: Array.from({ length: n }, (_, i) =>
            zone(i === 0 ? 'UTC' : `Etc/GMT+${String(i)}`),
          ),
        },
      });
    const countdown = (label: string) =>
      widget({
        kind: 'clock',
        options: { countdown: { to: '2026-11-26T14:00:00Z', label, after: 'hide' } },
      });
    const at = (pointer: string, key: string) => [{ pointer: `${O}${pointer}`, messageKey: key }];
    const content = `${'€'.repeat(21845)}a`;
    expect(new TextEncoder().encode(content).length).toBe(MAX_CONTENT_BYTES);
    expect(checkBoardSpec(text(content))).toEqual([]);
    expect(checkBoardSpec(text(`${content}a`))).toEqual(
      at('/content', 'board.options.content.tooLong'),
    );
    expect(MAX_ZONES).toBe(12);
    expect(checkBoardSpec(zones(12))).toEqual([]);
    expect(checkBoardSpec(zones(13))).toEqual(at('/zones', 'board.options.zones.invalid'));
    const labelled = (label: string) =>
      widget({ kind: 'clock', options: { zones: [zone('UTC', label)] } });
    expect(checkBoardSpec(labelled('é'.repeat(64)))).toEqual([]);
    expect(checkBoardSpec(labelled('é'.repeat(65)))).toEqual(
      at('/zones/0/label', 'board.options.zones.invalid'),
    );
    expect(checkBoardSpec(countdown(''))).toEqual(
      at('/countdown/label', 'board.options.countdown.invalid'),
    );
    expect(checkBoardSpec(countdown('é'.repeat(64)))).toEqual([]);
  });

  it("isRfc3339Offset is the server's", () => {
    for (const s of [
      '2026-11-26T14:00:00Z',
      '2026-11-26T14:00:00+09:00',
      '2026-11-26T14:00:00.123456789-05:30',
      '2024-02-29T00:00:00Z',
    ])
      expect(isRfc3339Offset(s), s).toBe(true);
    for (const s of [
      '2026-11-26 14:00',
      '2026-11-26T14:00:00',
      '2026-02-29T00:00:00Z',
      '2026-11-26T24:00:00Z',
      '2026-11-26T14:00:60Z',
      '2026-11-26T14:00:00+24:00',
      '2026-11-26T14:00:00z',
    ])
      expect(isRfc3339Offset(s), s).toBe(false);
  });

  it('tag rows match the server, and their keys have en-GB text', () => {
    const tagRows = [
      'tags-too-many',
      'tags-uppercase',
      'tags-duplicate',
      'tags-null',
      'tags-not-array',
      'tags-item-number',
      'tags-empty',
      'tags-too-long',
      'tags-nul',
    ];
    const byName = new Map(cases.map((c) => [c.name, c]));
    for (const n of tagRows) {
      const c = byName.get(n);
      expect(c, n).toBeDefined();
      expect(checkBoardSpec(c?.spec), n).toEqual(
        (c?.fields ?? []).map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
    for (const key of ['board.tags.invalid', 'board.tags.duplicate']) {
      expect(messages, key).toHaveProperty(`field.${key}`);
      expect(fieldMessage(key), key).not.toBe(fieldMessage('board.no.such.key'));
    }
  });

  it('a NaN or out-of-range option bound', () => {
    const spec = fixture('v3-full.json') as BoardSpec;
    const opts = spec.panels[0]?.vis.options;
    if (opts === undefined) throw new Error('p-1 has no options');
    opts.min = NaN;
    expect(checkBoardSpec(spec)).toEqual([
      { pointer: '/panels/0/vis/options/min', messageKey: 'board.json.type' },
    ]);
    opts.min = -1e15;
    expect(checkBoardSpec(spec)).toEqual([]);
    opts.min = -1.0000001e15;
    expect(checkBoardSpec(spec)).toEqual([
      { pointer: '/panels/0/vis/options/min', messageKey: 'board.options.min.invalid' },
    ]);
  });

  it('every option key has text', () => {
    const catalogue = new Set<string>(Object.values(messages));
    expect(OPTION_ORDER).toHaveLength(83);
    // The widget keys (T24 §5.1): content has a byte bound, seconds and date no rule; the geomap's
    // cluster and wheelZoom (T24 §5.15) none either.
    const keyOf: Partial<Record<string, string | null>> = {
      content: 'content.tooLong',
      seconds: null,
      date: null,
      cluster: null,
      wheelZoom: null,
      // A Logs panel's wrap (board spec v12, #298): a bool, no rule; minimap and prettify (v16,
      // the log-view version, #370) the same.
      wrap: null,
      minimap: null,
      prettify: null,
      // The bar gauge's track (the table version, #414): a bool, no rule; the gauge's bands
      // (the gauge version, #430) the same.
      track: null,
      bands: null,
    };
    for (const k of OPTION_ORDER) {
      const rule = keyOf[k] === undefined ? `${k}.invalid` : keyOf[k];
      if (rule === null) continue;
      const key = `board.options.${rule}`;
      const text = fieldMessage(key);
      expect(text, key).not.toBe(fieldMessage('board.json.invalid'));
      expect(catalogue.has(text), key).toBe(true);
    }
  });

  it('v2-threshold-bounds fixture is valid', () => {
    const x = fixture('v2-threshold-bounds.json');
    expect(checkBoardSpec(x)).toEqual([]);
    expect(canonicalJson(x)).toBe(canonicalJson(JSON.parse(canonicalJson(x))));
  });

  it('a NaN threshold value is board.json.type', () => {
    const spec = v2Full();
    stepsOf(spec, 0)[0] = { ...(stepsOf(spec, 0)[0] ?? STEP), value: NaN };
    expect(checkBoardSpec(spec)).toEqual([
      { pointer: '/panels/0/vis/thresholds/steps/0/value', messageKey: 'board.json.type' },
    ]);
  });

  it('threshold values outside the range', () => {
    const out = [Number.MAX_VALUE, -Number.MAX_VALUE, 1.0000001e15, 5e-324, -5e-324, 1e-10, -1e-10];
    const kept = [1e15, 1e-9, -1e-9, 0];
    // v2-full's p-1 holds a 1e15 step: each case replaces it (steps[2]).
    expect(stepsOf(v2Full(), 0)[2]?.value).toBe(1e15);
    const at = (value: number) => {
      const spec = v2Full();
      const steps = stepsOf(spec, 0);
      steps[2] = { ...(steps[2] ?? STEP), value };
      return checkBoardSpec(spec);
    };
    for (const v of out) {
      expect(at(v), String(v)).toEqual([
        {
          pointer: '/panels/0/vis/thresholds/steps/2/value',
          messageKey: 'board.thresholds.value.range',
        },
      ]);
    }
    for (const v of kept) expect(at(v), String(v)).toEqual([]);
  });

  it('every message key has text', () => {
    const keys = new Set(cases.flatMap((c) => c.fields.map((f) => f.message_key)));
    expect(keys.size).toBeGreaterThan(20);
    const catalogue = new Set<string>([
      ...Object.values(messages),
      ...Object.values(panelMessages),
    ]);
    for (const key of keys) {
      const text = fieldMessage(key);
      expect(text, key).not.toBe('');
      expect(catalogue.has(text), key).toBe(true);
    }
  });

  it('nextPanelId', () => {
    const spec = (ids: string[]): BoardSpec => ({
      title: 'B',
      panels: ids.map((id) => panel(id, [0, 0, 1, 1])),
      sections: [],
    });
    expect(nextPanelId(spec([]))).toBe('p-1');
    expect(nextPanelId(spec(['p-1', 'x', 'p-9']))).toBe('p-10');
  });

  it('nextPanelId avoids section ids and large suffixes', () => {
    const withSection: BoardSpec = {
      title: 'B',
      panels: [],
      sections: [{ id: 'p-1', title: 'S', collapsed: false, panels: [] }],
    };
    expect(checkBoardSpec(withSection)).toEqual([]);
    const id = nextPanelId(withSection);
    expect(id).not.toBe('p-1');
    expect(checkBoardSpec({ ...withSection, panels: [panel(id, [0, 0, 1, 1])] })).toEqual([]);

    const big = (ids: string[]): BoardSpec => ({
      title: 'B',
      panels: ids.map((x, i) => panel(x, [0, i, 1, 1])),
      sections: [],
    });
    // Past 2^53 a Number + 1 rounds back onto an id in use.
    expect(nextPanelId(big(['p-9007199254740993']))).toBe('p-9007199254740994');
    // One more than 38 nines does not fit the 40-character id: the lowest free id is used.
    const nines = `p-${'9'.repeat(38)}`;
    expect(checkBoardSpec(big([nines]))).toEqual([]);
    expect(nextPanelId(big([nines]))).toBe('p-1');
    expect(nextPanelId(big([nines, 'p-1', 'p-2']))).toBe('p-3');
  });

  it('limits match the server', () => {
    expect(GRID_LIMITS).toEqual({ cols: 12, maxY: 9999, maxH: 100, maxBottom: 10099 });
    const out = cases.find((c) => c.name === 'grid-out-of-bounds');
    expect(out?.fields).toEqual([
      { pointer: '/panels/0/grid', message_key: 'board.grid.outOfBounds' },
    ]);
    const board = (grid: readonly number[]): BoardSpec => ({
      title: 'B',
      panels: [panel('p-1', grid)],
      sections: [],
    });
    const bounds = [{ pointer: '/panels/0/grid', messageKey: 'board.grid.outOfBounds' }];
    expect(checkBoardSpec(board([0, 9999, 12, 100]))).toEqual([]);
    expect(checkBoardSpec(board([0, 10000, 12, 1]))).toEqual(bounds);
    expect(checkBoardSpec(board([0, 0, 12, 101]))).toEqual(bounds);
  });
});

describe('section ids', () => {
  it('nextSectionId', () => {
    const empty: BoardSpec = { title: 'B', panels: [], sections: [] };
    expect(nextSectionId(empty)).toBe('s-1');
    const sec = (id: string) => ({ id, title: '', collapsed: false, panels: [] });
    const spec: BoardSpec = {
      title: 'B',
      panels: [panel('s-9', [0, 0, 1, 1])],
      sections: [sec('s-1'), sec('s-7')],
    };
    expect(nextSectionId(spec)).toBe('s-10');
    expect(nextId(spec, 'p')).toBe(nextPanelId(spec));
  });
});

// unit:board-spec-units (#290 §3.1; VIZ-057, T11-016): the units version.
describe('unit:board-spec-units (TS)', () => {
  it("the v8 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v8-units.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v8CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '0dc7aaa6d4ab4a6d652ea4c75e083402ad220143b036f79b565f083920c77dd7',
    );
    expect(x.panels[0]?.vis).toHaveProperty('unit');
  });

  it('unit rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('unit-'));
    expect(rows.map((c) => c.name)).toEqual([
      'unit-widget',
      'unit-id',
      'unit-custom-no-suffix',
      'unit-suffix-not-custom',
      'unit-suffix-space',
      'unit-suffix-long',
      'unit-suffix-nbsp',
      'unit-suffix-ideographic',
      'unit-suffix-nel',
      'unit-suffix-17-astral',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a suffix of 16 code points is valid', () => {
    const spec = {
      title: 'B',
      panels: [
        {
          id: 'p-1',
          title: 'A',
          grid: { x: 0, y: 0, w: 6, h: 8 },
          query: { lang: 'promql', text: 'up' },
          vis: { kind: 'line', unit: { id: 'custom', suffix: '\u{1D465}'.repeat(16) } },
        },
      ],
      sections: [],
    };
    expect(checkBoardSpec(spec)).toEqual([]);
  });

  it('the save text: an old server refuses vis.unit', () => {
    const spec = fixture('v8-units.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/unit',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support panel units yet');
    expect(
      saveFieldMessage(spec, {
        pointer: '/sections/0/panels/0/vis/unit',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support panel units yet');
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/unit/id',
        messageKey: 'board.unit.id.invalid',
      }),
    ).toBe('Unknown unit');
  });
});

// unit:board-spec (#289 §3.1, §3.2; IA-006, T11-016): the variables version.
describe('unit:board-spec-variables (TS)', () => {
  it("the v9 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v9-variables.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v9CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '919f35ba2b06d948158101380f3ca19da64864b8d3dc99ee46b42ffa5ba01676',
    );
    expect(x.variables?.map((v) => v.kind)).toEqual(['query', 'custom', 'constant']);
  });

  it('variable rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('variable-'));
    expect(rows.length).toBe(46);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a multi default of 65 536 bytes is valid, as on the server', () => {
    const es = Array.from(
      { length: 200 },
      (_, i) => '\u{1F600}'.repeat(80) + String(i).padStart(3, '0'),
    );
    let n = 2 + 199 + es.reduce((a, e) => a + 2 + new TextEncoder().encode(e).length, 0);
    for (let i = 0; n < 65_536; i++, n++) es[i % 200] = `${es[i % 200] ?? ''}z`;
    const spec = {
      title: 'B',
      panels: [],
      sections: [],
      variables: [
        {
          name: 'n',
          label: 'N',
          kind: 'query',
          query: { lang: 'promql', text: 'label_values(up, instance)' },
          multi: true,
          includeAll: true,
          sort: 'none',
          refresh: 'load',
          default: es,
        },
      ],
    };
    expect(checkBoardSpec(spec)).toEqual([]);
  });

  it('the save text: an old server refuses variables', () => {
    const spec = fixture('v9-variables.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, { pointer: '/variables', messageKey: 'board.json.unknownKey' }),
    ).toBe('This server does not support board variables yet');
  });
});

// #289 §3.2 (review r1), as the Go TestVariableQueryReferences: earlier definitions and names the
// board does not define (legacy) may be referenced; its own name or a later one is query.order.
describe('unit:board-spec variable query references (TS)', () => {
  const spec = (text: string) => ({
    title: 'B',
    panels: [],
    sections: [],
    variables: [
      {
        name: 'a',
        label: '',
        kind: 'custom',
        values: ['x'],
        multi: false,
        includeAll: false,
        sort: 'none',
      },
      {
        name: 'n',
        label: '',
        kind: 'query',
        query: { lang: 'promql', text },
        multi: false,
        includeAll: false,
        sort: 'none',
        refresh: 'load',
      },
      {
        name: 'z',
        label: '',
        kind: 'custom',
        values: ['x'],
        multi: false,
        includeAll: false,
        sort: 'none',
      },
    ],
  });
  it('accepts earlier and legacy names, refuses its own and later ones', () => {
    for (const text of [
      'label_values(up{a="$a"}, b)',
      'label_values(up{job="$job"}, b)',
      'label_values(x[$__interval], b)',
    ]) {
      expect(checkBoardSpec(spec(text)), text).toEqual([]);
    }
    for (const text of ['label_values(up{a="$n"}, b)', 'label_values(up{a="$z"}, b)']) {
      expect(checkBoardSpec(spec(text)), text).toEqual([
        { pointer: '/variables/1/query', messageKey: 'board.variable.query.order' },
      ]);
    }
  });
});

// unit:board-spec-legend-format (#204; T22-001, T11-016): the legend-name version.
describe('unit:board-spec-legend-format (TS)', () => {
  it("the v10 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v10-legend-format.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v10CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '6c460f4a528ebd8c55ad9b9753a07f9ecac943f729ff4642a04d3dc268c895d0',
    );
    expect(x.panels[0]?.vis).toHaveProperty('legendFormat');
  });

  it('legend name rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('legend-format-'));
    expect(rows.map((c) => c.name)).toEqual([
      'legend-format-widget',
      'legend-format-empty',
      'legend-format-long',
      'legend-format-257-astral',
      'legend-format-type',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a template of 256 code points is valid', () => {
    const spec = {
      title: 'B',
      panels: [
        {
          id: 'p-1',
          title: 'A',
          grid: { x: 0, y: 0, w: 6, h: 8 },
          query: { lang: 'promql', text: 'up' },
          vis: { kind: 'line', legendFormat: '\u{1D465}'.repeat(256) },
        },
      ],
      sections: [],
    };
    expect(checkBoardSpec(spec)).toEqual([]);
  });

  it('the save text: an old server refuses vis.legendFormat', () => {
    const spec = fixture('v10-legend-format.json') as BoardSpec;
    for (const pointer of ['/panels/0/vis/legendFormat', '/sections/0/panels/0/vis/legendFormat']) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support legend names yet',
      );
    }
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/legendFormat',
        messageKey: 'board.legendFormat.invalid',
      }),
    ).toBe('Use 1 to 256 characters.');
  });
});

// unit:board-spec-legend-list (#295; VIZ-057, T11-016): the legend-list version.
describe('unit:board-spec-legend-list (TS)', () => {
  it("the v11 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v11-legend-list.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v11CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '132a8de4bd28d3682b550372a03a758da54a39aa9f1e598ff0516d46623215a1',
    );
    expect(x.panels[0]?.vis.legend).toEqual({ mode: 'list' });
  });

  it('list legend rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => /^legend-(?!v41-)/.test(c.name));
    expect(rows.map((c) => c.name).filter((n) => !n.startsWith('legend-format-'))).toEqual([
      'legend-mode',
      'legend-list-placement',
      'legend-list-value',
      'legend-placement-not-list',
      'legend-value-not-list',
      'legend-placement-type',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses a list legend', () => {
    const spec = fixture('v11-legend-list.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/legend/mode',
        messageKey: 'board.legend.mode.invalid',
      }),
    ).toBe('This server does not support list legends yet');
    for (const pointer of [
      '/panels/1/vis/legend/placement',
      '/panels/1/vis/legend/value',
      '/sections/0/panels/0/vis/legend/placement',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support list legends yet',
      );
    }
    // A table legend's invalid mode keeps its own text.
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/3/vis/legend/mode',
        messageKey: 'board.legend.mode.invalid',
      }),
    ).toBe('Choose Table, List or Hidden.');
  });
});

// unit:board-spec-log-display (#298; T11-016): the log-display version.
describe('unit:board-spec-log-display (TS)', () => {
  it("the v12 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v12-log-display.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v12CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'ba260b4a0406160c5673ab1714d7c8006843fee21607c31ff297f6325f103839',
    );
    expect(Object.keys(x.panels[0]?.vis.options ?? {})[0]).toBe('wrap');
  });

  it('log display rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('log-'));
    expect(rows.map((c) => c.name)).toEqual([
      'log-order',
      'log-level',
      'log-wrap-type',
      'log-row-labels-empty',
      'log-row-labels-many',
      'log-row-labels-name',
      'log-row-labels-duplicate',
      'log-row-labels-type',
      'log-wrap-line',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses the log display options', () => {
    const spec = fixture('v12-log-display.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/options/wrap',
      '/panels/0/vis/options/order',
      '/panels/0/vis/options/rowLabels',
      '/sections/0/panels/0/vis/options/rowLabels',
      '/panels/1/vis/options/level',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support saved log display options yet',
      );
    }
    // On another kind the key is the client's own refusal: its usual text.
    const line = cases.find((c) => c.name === 'log-wrap-line')?.spec as BoardSpec;
    expect(
      saveFieldMessage(line, {
        pointer: '/panels/0/vis/options/wrap',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe(fieldMessage('board.json.unknownKey'));
  });
});

// unit:board-spec-refresh-zone (#294; T11-016): the refresh-zone version.
describe('unit:board-spec-refresh-zone (TS)', () => {
  it("the v13 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v13-refresh-zone.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v13CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '61327451d5721af41f86b46aa633b013689bef35f8714376467424bf501c6191',
    );
    expect(x.refresh).toBe('1m');
    expect(x.timeZone).toBe('UTC');
    expect(checkBoardSpec({ ...x, timeZone: 'browser', refresh: 'off' })).toEqual([]);
  });

  it('refresh and zone rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter(
      (c) => c.name.startsWith('board-refresh') || c.name.startsWith('board-time-zone'),
    );
    expect(rows.map((c) => c.name)).toEqual([
      'board-refresh',
      'board-refresh-type',
      'board-time-zone-form',
      'board-time-zone-empty',
      'board-time-zone-unknown',
    ]);
    for (const c of rows) {
      const want = c.client_fields ?? c.fields;
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        want.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses the refresh or the zone', () => {
    const spec = fixture('v13-refresh-zone.json') as BoardSpec;
    for (const pointer of ['/refresh', '/timeZone']) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support a saved refresh or time zone yet',
      );
    }
  });
});

// unit:board-spec-stat-instant (#292; T22-020, T11-016): the stat-instant version.
describe('unit:board-spec-stat-instant (TS)', () => {
  it("the v14 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v14-stat-instant.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v14CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'c6a79ca90974628c1ac8893dc90d68e93891ef7ea215615047cf7a8d6b4bb843',
    );
    expect(x.panels[0]?.vis.options?.queryType).toBe('instant');
  });

  it('query type rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('stat-query-type'));
    expect(rows.map((c) => c.name)).toEqual([
      'stat-query-type',
      'stat-query-type-type',
      'stat-query-type-line',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses the query type', () => {
    const spec = fixture('v14-stat-instant.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/options/queryType',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support instant stat panels yet');
  });
});

// unit:board-spec-queries (#204; SRF-030, T11-016): board spec v15, the multi-query version.
describe('unit:board-spec-queries (TS)', () => {
  it("the v15 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v15-queries.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v15CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '97e95359ed379325b5ae16680c51e9e711edfaf8d0653f2b65ff3a6b94a366c9',
    );
    expect(x.panels[0]).toHaveProperty('queries');
    expect(x.panels[0]).not.toHaveProperty('query');
  });

  it('multi-query rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('queries-'));
    expect(rows).toHaveLength(17);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses queries', () => {
    const spec = fixture('v15-queries.json') as BoardSpec;
    for (const pointer of ['/panels/0/queries', '/sections/0/panels/0/queries']) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support multiple queries yet',
      );
    }
  });
});

// unit:board-spec-log-view (#370; T26 §5.3, T11-016): board spec v16, the log-view version.
describe('unit:board-spec-log-view (TS)', () => {
  it("the v16 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v16-log-view.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v16CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'ffd18e07ad99992d3c63618a53b5fbaa8e43b038a0438712cab757755f71680f',
    );
    expect(x.panels[0]?.vis.options).toEqual({ minimap: false, prettify: true });
  });

  it('log view rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('logview-'));
    expect(rows.map((c) => c.name)).toEqual([
      'logview-minimap-type',
      'logview-prettify-type',
      'logview-minimap-line',
      'logview-prettify-stat',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses the minimap and prettify options', () => {
    const spec = fixture('v16-log-view.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/options/minimap',
      '/panels/0/vis/options/prettify',
      '/sections/0/panels/0/vis/options/prettify',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support saved log display options yet',
      );
    }
  });
});

// unit:board-spec-log-dedupe (#372; T26 §5.3, T11-016): board spec v17, the log-dedupe version.
describe('unit:board-spec-log-dedupe (TS)', () => {
  it("the v17 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v17-log-dedupe.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v17CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'cc4970688de62f44a9df61e37cb0df978628b25a8ef43a413ca7a37bab791a14',
    );
    expect(x.panels[0]?.vis.options).toEqual({ dedupe: 'numbers' });
  });

  it('log dedupe rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('logdedupe-'));
    expect(rows.map((c) => c.name)).toEqual([
      'logdedupe-invalid',
      'logdedupe-type',
      'logdedupe-line',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
    expect(fieldMessage('board.options.dedupe.invalid')).toBe(
      'Choose Off, Exact, Numbers or Signature.',
    );
  });

  it('the save text: an old server refuses dedupe', () => {
    const spec = fixture('v17-log-dedupe.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/options/dedupe',
      '/sections/0/panels/0/vis/options/dedupe',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support saved log display options yet',
      );
    }
  });
});

// unit:board-spec "state panel spec validation" (#170; T21 §5, T21-011, T11-016): board spec v18,
// the state-timeline version (after v16 and v17 of #370 and #372).
describe('unit:board-spec-state-timeline (TS)', () => {
  it("the v18 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v18-stateTimeline.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v18CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V18_SHA256);
  });

  it('state panel spec validation: rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('state-'));
    expect(rows).toHaveLength(15);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });
});

/** The SHA-256 of `v18-stateTimeline.json`'s canonical form (the Go `v18CanonicalSHA256`). */
const V18_SHA256 = '275173aa4af48b4e487b6e6372e503da5f82faf366d4c6da64204a6a5650a051';

// unit:board-spec-table (#414; T22 §4.7.8, T11-016): board spec v19, the table version.
describe('unit:board-spec-table (TS)', () => {
  it("the v19 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v19-table.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v19CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'f68fa9cfb5e287449ebe67af87f9ae2079e49fb2e4e08e3ce4c23b640be38411',
    );
    expect(x.panels[0]?.vis.kind).toBe('table');
    // The previous version's fixture is still valid at this version (the identity upcast).
    expect(checkBoardSpec(fixture('v18-stateTimeline.json') as BoardSpec)).toEqual([]);
  });

  it('table rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('table-'));
    expect(rows.map((c) => c.name)).toEqual([
      'table-duplicate-field',
      'table-width',
      'table-width-fraction',
      'table-sorts',
      'table-sort-dir',
      'table-sort-string',
      'table-frozen',
      'table-frozen-fraction',
      'table-cell',
      'table-cell-member',
      'table-mode-lcd-barchart',
      'table-mode-bargauge',
      'table-bargauge-sort',
      'table-worst-barchart',
      'table-rows',
      'table-reducers',
      'table-reducers-empty',
      'table-join-by',
      'table-filters',
      'table-group-by',
      'table-track-type',
      'table-option-on-line',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses a table or bar gauge panel', () => {
    const spec = fixture('v19-table.json') as BoardSpec;
    const refused = (pointer: string): string =>
      saveFieldMessage(spec, { pointer, messageKey: 'board.vis.kind.invalid' });
    expect(refused('/panels/0/vis/kind')).toBe('This server does not support table panels yet');
    expect(refused('/panels/3/vis/kind')).toBe('This server does not support table panels yet');
    expect(refused('/sections/0/panels/0/vis/kind')).toBe(
      'This server does not support table panels yet',
    );
  });
});

// unit:board-spec-style (#405; T27 §6, T11-016): board spec v20, the style version.
describe('unit:board-spec-style (TS)', () => {
  it("the v20 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v20-style.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v20CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'dfff754ad756f4fb437a12c6cf9334df0ae7e57fe278038d47b674b053bc241c',
    );
    expect(Object.keys(x.panels[0]?.vis.options ?? {})[0]).toBe('fillOpacity');
  });

  it('style rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('style-'));
    expect(rows).toHaveLength(13);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a kind change keeps the style keys only on a line', () => {
    const o = { fillOpacity: 40, gradientMode: 'hue', stack: 'percent', stackGroup: 'B' } as const;
    expect(keepOptions('line', o)).toEqual(o);
    expect(keepOptions('bars', o)).toBeUndefined();
    expect(keepOptions('line', { ...o, fillOpacity: 101 })).toEqual({
      stack: 'percent',
      stackGroup: 'B',
    });
  });

  it('the save text: an old server refuses the style options', () => {
    const spec = fixture('v20-style.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/options/fillOpacity',
      '/panels/1/vis/options/stack',
      '/sections/0/panels/3/vis/options/stackGroup',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support these style options yet',
      );
    }
  });
});

// unit:board-spec H19 (#208 Part 2; T21 §5, T21 §10 H19, T11-016): board spec v21, the histogram
// version (after v16 to v20 of #370, #372, #170, #414 and #405).
describe('unit:board-spec-histogram (TS)', () => {
  it("the v21 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v21-histogram.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v21CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V21_SHA256);
  });

  it('H19: histogram option rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('hist-'));
    expect(rows).toHaveLength(19);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('histogramOptions: the T21 §5 defaults, and the stored values', () => {
    expect(histogramOptions(undefined)).toEqual({
      binMode: 'auto',
      binCount: 20,
      binWidth: null,
      scale: 'linear',
      groupBy: null,
      groupMode: 'stack',
      cumulative: 'none',
    });
    expect(
      histogramOptions({ binMode: 'width', binWidth: 5, groupBy: '', scale: 'linear' }),
    ).toMatchObject({ binMode: 'width', binWidth: 5, groupBy: null });
    expect(histogramOptions({ groupBy: 'service', cumulative: 'ecdf' })).toMatchObject({
      groupBy: 'service',
      cumulative: 'ecdf',
    });
  });
});

/** The SHA-256 of `v21-histogram.json`'s canonical form (the Go `v21CanonicalSHA256`). */
const V21_SHA256 = 'f34b6e525b2052993539344c15312d8923d316fc572a5a333eb25afca9387e0d';

// unit:board-spec-style (#406; T27 §6, T27 §10 S6, T11-016): board spec v22, the draw-style version.
describe('unit:board-spec-draw-style (TS)', () => {
  it("the v22 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v22-draw-style.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v22CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'abb14195d74c1e78e586813cc4818d9c6224276380e99af69d47b5ec1b84bc78',
    );
    expect(Object.keys(x.panels[0]?.vis.options ?? {})[0]).toBe('drawStyle');
  });

  it('draw-style rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('draw-'));
    expect(rows).toHaveLength(18);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a kind change keeps the draw keys only on a line, and a dash only with its style', () => {
    const o: VisOptions = {
      drawStyle: 'bars',
      lineWidth: 2.5,
      lineStyle: 'dash',
      dash: [6, 3],
      showPoints: 'always',
      pointSize: 6,
      transform: 'negativeY',
      barWidth: 0.6,
      barAlignment: 'after',
    };
    expect(keepOptions('line', o)).toEqual(o);
    expect(keepOptions('bars', o)).toBeUndefined();
    expect(keepOptions('line', { lineStyle: 'dot', dash: [6, 3] })).toEqual({ lineStyle: 'dot' });
    expect(keepOptions('line', { ...o, lineWidth: 11, pointSize: 0 })).not.toHaveProperty(
      'lineWidth',
    );
  });

  it('the save text: an old server refuses the draw-style options', () => {
    const spec = fixture('v22-draw-style.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/options/drawStyle',
      '/panels/1/vis/options/lineStyle',
      '/sections/0/panels/3/vis/options/barAlignment',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support these style options yet',
      );
    }
  });
});

// unit:board-spec-style (#407; T27 §6, T27 §10 S6, T11-016): board spec v23, the interpolation
// version.
describe('unit:board-spec-interpolation (TS)', () => {
  it("the v23 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v23-interpolation.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v23CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '4c2b2fa535d30f6e70f3a59698abe590b77c87135ff7d0f039bbf5c27c70611a',
    );
    expect(Object.keys(x.panels[0]?.vis.options ?? {})[0]).toBe('lineInterpolation');
  });

  it('interpolation rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('interp-'));
    expect(rows).toHaveLength(10);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a kind change keeps the keys only on a line, and a connect span only with connect', () => {
    const o: VisOptions = {
      lineInterpolation: 'smooth',
      nulls: 'connect',
      connectBelowMs: 60_000,
      gapAboveMs: 300_000,
    };
    expect(keepOptions('line', o)).toEqual(o);
    expect(keepOptions('bars', o)).toBeUndefined();
    expect(keepOptions('line', { nulls: 'zero', connectBelowMs: 60_000 })).toEqual({
      nulls: 'zero',
    });
    expect(keepOptions('line', { ...o, gapAboveMs: 0.5 })).not.toHaveProperty('gapAboveMs');
  });

  it('the save text: an old server refuses the interpolation options', () => {
    const spec = fixture('v23-interpolation.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/options/lineInterpolation',
      '/panels/1/vis/options/connectBelowMs',
      '/panels/3/vis/options/nulls',
      '/panels/0/vis/options/gapAboveMs',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support these style options yet',
      );
    }
  });
});

// unit:board-spec-style (#408; T27 §6, T27 §10 S6, T11-016): board spec v24, the axes version.
describe('unit:board-spec-axes (TS)', () => {
  it("the v24 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v24-axes.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v24CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'bb6d4e5415c14481fc0698442ad4f6cee5fc41eee2303f4200d615ff3dc92964',
    );
    expect(Object.keys(x.panels[0]?.vis ?? {})).toContain('axes');
  });

  it('axes rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('axes-'));
    expect(rows).toHaveLength(20);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a kind change keeps the axes on line and bars, the scale on a heatmap, none elsewhere', () => {
    const axes = {
      left: { scale: { kind: 'log' as const, base: 10 }, min: 1, label: 'B' },
      right: { decimals: 2 },
    };
    expect(keepAxes('bars', axes)).toEqual(axes);
    expect(keepAxes('heatmap', axes)).toEqual({ left: { scale: { kind: 'log', base: 10 } } });
    expect(keepAxes('heatmap', { right: { decimals: 2 } })).toBeUndefined();
    expect(keepAxes('stat', axes)).toBeUndefined();
    const vis = withKind({ kind: 'line', axes }, 'stat');
    expect(vis).not.toHaveProperty('axes');
    expect(withKind({ kind: 'line', axes }, 'bars').axes).toEqual(axes);
  });

  it('the save text: an old server refuses the axes', () => {
    const spec = fixture('v24-axes.json') as BoardSpec;
    for (const pointer of ['/panels/0/vis/axes', '/panels/1/vis/axes']) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support these style options yet',
      );
    }
  });
});

// unit:board-spec-table-instant (T22-020, T11-016): board spec v25, the table-instant version (after
// v22 to v24 of #406, #407 and #408): a table's `options.queryType`.
describe('unit:board-spec-table-instant (TS)', () => {
  it("the v25 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v25-table-instant.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v25CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V25_SHA256);
    expect(x.panels[0]?.vis.options?.queryType).toBe('instant');
  });

  it('table query type rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('query-type-'));
    expect(rows.map((c) => c.name)).toEqual(['query-type-table', 'query-type-table-type']);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses the query type of a table as a table', () => {
    const spec = fixture('v25-table-instant.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/options/queryType',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support instant table panels yet');
  });
});

/** The SHA-256 of `v25-table-instant.json`'s canonical form (the Go `v25CanonicalSHA256`). */
const V25_SHA256 = '1beb1529a82e0e4bd50c6d75f4b1818a6e045c5dc159702a31128f1ba051175c';

/** The SHA-256 of `v26-gauge.json`'s canonical form (the Go `v26CanonicalSHA256`). */
const V26_SHA256 = '3cb7e4dc1ba3f5f5729697ea5f91fe347868a04e3853ab8c690223bd38e6e53e';

// unit:board-spec-gauge (#430; T22 §4.8.2, T11-016): board spec v26, the gauge version.
describe('unit:board-spec-gauge (TS)', () => {
  it("the v26 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v26-gauge.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v26CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V26_SHA256);
    expect(x.panels[0]?.vis.kind).toBe('gauge');
    // The previous version's fixture is still valid at this version (the identity upcast).
    expect(checkBoardSpec(fixture('v25-table-instant.json') as BoardSpec)).toEqual([]);
  });

  it('gauge rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('gauge-'));
    expect(rows.map((c) => c.name)).toEqual([
      'gauge-target-on-stat',
      'gauge-target-outside',
      'gauge-target-below-min',
      'gauge-target-bound',
      'gauge-target-type',
      'gauge-target-on-gauge',
      'gauge-bands-on-bullet',
      'gauge-bands-type',
      'gauge-orientation-on-gauge',
      'gauge-orientation-auto',
      'gauge-colour-mode',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a target with only one bound, or inside both, is valid', () => {
    const one = (options: Record<string, unknown>) =>
      checkBoardSpec({
        title: 'B',
        panels: [
          {
            id: 'p-1',
            title: 'A',
            grid: { x: 0, y: 0, w: 6, h: 8 },
            query: { lang: 'promql', text: 'up' },
            vis: { kind: 'bullet', options },
          },
        ],
        sections: [],
      });
    expect(one({ min: 0, target: 150 })).toEqual([]);
    expect(one({ max: 100, target: -5 })).toEqual([]);
    expect(one({ min: 0, max: 100, target: 100 })).toEqual([]);
    expect(one({ min: 0, max: 100, target: 0 })).toEqual([]);
  });

  it('the save text: an old server refuses a gauge or bullet panel', () => {
    const spec = fixture('v26-gauge.json') as BoardSpec;
    const refused = (pointer: string): string =>
      saveFieldMessage(spec, { pointer, messageKey: 'board.vis.kind.invalid' });
    expect(refused('/panels/0/vis/kind')).toBe('This server does not support gauge panels yet');
    expect(refused('/panels/1/vis/kind')).toBe('This server does not support gauge panels yet');
    expect(refused('/sections/0/panels/0/vis/kind')).toBe(
      'This server does not support gauge panels yet',
    );
  });

  it('a kind change keeps the valid keys: target only to bullet or auto', () => {
    const o = { reducer: 'max', layout: 'grid', min: 0, max: 100, target: 90 } as const;
    expect(keepOptions('gauge', o)).toEqual({ reducer: 'max', layout: 'grid', min: 0, max: 100 });
    expect(keepOptions('stat', o)).toEqual({ reducer: 'max', layout: 'grid', min: 0, max: 100 });
    expect(keepOptions('bullet', o)).toEqual(o);
    expect(keepOptions('auto', o)).toEqual({ reducer: 'max', target: 90 });
    // A target outside the kept [min, max] is dropped with them.
    expect(keepOptions('bullet', { min: 0, max: 100, target: 150 })).toEqual({ min: 0, max: 100 });
    expect(keepOptions('stat', { bands: false, layout: 'grid' })).toEqual({ layout: 'grid' });
    expect(keepOptions('gauge', { bands: false, orientation: 'vertical' })).toEqual({
      bands: false,
    });
  });
});

// unit:board-spec-style (#484; T30 §6, T30 §10 C2, T11-016): board spec v27, the colour-by version.
describe('unit:board-spec-colour-by (TS)', () => {
  it("the v27 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v27-colour-by.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v27CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '18a10e781075e1c61d6f519a8d4284d3c966a51efa85fd5b13b4f931cff121b4',
    );
    expect(Object.keys(x.panels[0]?.vis.options ?? {})[0]).toBe('colourBy');
  });

  it("colour-by rows match the server ('heat' is board.options.colourBy.invalid)", () => {
    const rows = cases.filter((c) => c.name.startsWith('colour-by-'));
    expect(rows).toHaveLength(3);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a kind change keeps colourBy only on a line', () => {
    const o: VisOptions = { colourBy: 'thresholds' };
    expect(keepOptions('line', o)).toEqual(o);
    expect(keepOptions('bars', o)).toBeUndefined();
    expect(keepOptions('stat', o)).toBeUndefined();
  });

  it('the save text: an old server refuses colourBy', () => {
    const spec = fixture('v27-colour-by.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/options/colourBy',
      '/sections/0/panels/0/vis/options/colourBy',
    ]) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support these style options yet',
      );
    }
  });
});

// unit:board-spec-rank (#543; SRF-079 AC 4, T24 §5.0): board spec v28, the rank version.
describe('unit:board-spec-rank (TS)', () => {
  it("the v28 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v28-rank.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (validate_test.go v28CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '57eea3c195fd98730471c33d764834a644cbc5006526f1757f37086393a2b791',
    );
    expect(checkBoardSpec(fixture('v27-colour-by.json') as BoardSpec)).toEqual([]);
  });

  it("rank rows match the server ('avg' is .invalid; LogQL and an expression are .lang)", () => {
    const rows = cases.filter((c) => c.name.startsWith('rank-by-'));
    expect(rows).toHaveLength(4);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });
});

// unit:board-spec-instant-kinds (#551; T22-020, T11-016): board spec v29, the instant-kinds
// version: `options.queryType` on a bar chart, pie, bar gauge and histogram.
describe('unit:board-spec-instant-kinds (TS)', () => {
  it("the v29 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v29-instant-kinds.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (validate_test.go v29CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V29_SHA256);
    expect(x.panels.map((p) => p.vis.options?.queryType)).toEqual([
      'instant',
      'instant',
      'instant',
      'instant',
      'range',
    ]);
  });

  it('instant-kinds rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('instant-kinds-'));
    expect(rows.map((c) => c.name)).toEqual([
      'instant-kinds-bargauge',
      'instant-kinds-histogram-type',
      'instant-kinds-geomap',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses the query type by kind', () => {
    const refusal = {
      pointer: '/panels/0/vis/options/queryType',
      messageKey: 'board.json.unknownKey',
    };
    for (const i of [0, 1, 2, 3]) {
      expect(
        saveFieldMessage(fixture('v29-instant-kinds.json') as BoardSpec, {
          ...refusal,
          pointer: `/panels/${String(i)}/vis/options/queryType`,
        }),
      ).toBe('This server does not support instant bar charts, pies, bar gauges or histograms yet');
    }
    expect(saveFieldMessage(fixture('v25-table-instant.json') as BoardSpec, refusal)).toBe(
      'This server does not support instant table panels yet',
    );
  });
});

/** The SHA-256 of `v29-instant-kinds.json`'s canonical form (the Go `v29CanonicalSHA256`). */
const V29_SHA256 = 'fc96c86ccc6ff552e5d78a5ec0baf66332fccde21c0cbec8b52944e0c3b08ede';

// unit:board-spec-grouped (#434; T22 §4.9.2, T11-016): board spec v30, the grouped-bars version:
// a bar chart's `groupBy` and `groupMode`.
describe('unit:board-spec-grouped (TS)', () => {
  it("the v30 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v30-grouped-bars.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (validate_test.go v30CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V30_SHA256);
    expect(x.panels.map((p) => p.vis.options?.groupBy)).toEqual([
      'region',
      'region',
      'region',
      null,
    ]);
    expect(x.panels.map((p) => p.vis.options?.groupMode)).toEqual([
      undefined,
      'stacked',
      'percent',
      undefined,
    ]);
    // The itest's first field error: the first panel's first option is groupBy.
    expect(Object.keys(x.panels[0]?.vis.options ?? {})[0]).toBe('groupBy');
  });

  it('grouped-bars rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('grouped-bars-'));
    expect(rows.map((c) => c.name)).toEqual([
      'grouped-bars-mode-alone',
      'grouped-bars-mode-null-by',
      'grouped-bars-mode-hist-value',
      'grouped-bars-hist-bar-value',
      'grouped-bars-same-label',
      'grouped-bars-by-empty',
      'grouped-bars-by-pattern',
      'grouped-bars-pie',
      'grouped-bars-type',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
    expect(fieldMessage('board.options.groupMode.invalid')).toBe(
      'Choose a listed mode; a bar chart needs Group by first.',
    );
    expect(fieldMessage('board.options.groupBy.invalid')).toBe(
      'Use a label name other than the category label (a table: a column), or none.',
    );
  });
});

/** The SHA-256 of `v30-grouped-bars.json`'s canonical form (the Go `v30CanonicalSHA256`). */
const V30_SHA256 = 'e65fb8140f07e7e671fb1ef22dd070a6659410618ab8b036f05e82f1dda09e23';

// unit:board-spec-fields (#421; T28-008, T28 §6, T11-016): board spec v31, the field-config
// version: `vis.fields` on line and stat.
describe('unit:board-spec-fields (TS)', () => {
  it("the v31 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v31-fields.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (validate_test.go v31CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V31_SHA256);
    expect(x.panels.map((p) => p.vis.fields?.overrides?.length)).toEqual([3, 1, 2]);
    // The itest's first field error: the first panel's vis has fields first after its kind.
    expect(Object.keys(x.panels[0]?.vis ?? {}).slice(0, 2)).toEqual(['kind', 'fields']);
  });

  it('field rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('fields-'));
    expect(rows.length).toBeGreaterThanOrEqual(25);
    expect(rows.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'fields-on-bars',
        'fields-axis-on-stat',
        'fields-defaults-min-stat',
        'fields-by-value',
      ]),
    );
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
    expect(fieldMessage('board.fields.regex.invalid')).toBe(
      'Use a pattern of the portable subset: up to 200 characters, no flags, lookaround, backreferences or nested repeats.',
    );
  });
});

/** The SHA-256 of `v31-fields.json`'s canonical form (the Go `v31CanonicalSHA256`). */
const V31_SHA256 = '5c3060558ca8557a2c1c1127ae588e2144f5962acce92d0f7d81fe7f6ede2fcc';

/** The SHA-256 of `v32-tooltip.json`'s canonical form (the Go `v32CanonicalSHA256`). */
const V32_SHA256 = '2aafb662730c80065956fea6ff01950b590ca188aad4075a3fea1f03c30dd84a';

// unit:board-spec-style (#583; T27-016, T27 §6, T11-016): board spec v32, the tooltip version: a
// line's `vis.options.tooltip`.
describe('unit:board-spec-tooltip (TS)', () => {
  it("the v32 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v32-tooltip.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (tooltip_test.go v32CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(V32_SHA256);
    expect(x.panels.map((p) => p.vis.options?.tooltip)).toEqual([
      { mode: 'single' },
      { sort: 'asc' },
      { mode: 'hidden', sort: 'none' },
    ]);
    // The itest's first field error: the first panel's first option is tooltip.
    expect(Object.keys(x.panels[0]?.vis.options ?? {})[0]).toBe('tooltip');
    expect(checkBoardSpec(fixture('v31-fields.json') as BoardSpec)).toEqual([]);
  });

  it('tooltip rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('tooltip-'));
    expect(rows.map((c) => c.name)).toEqual([
      'tooltip-null',
      'tooltip-type',
      'tooltip-member-null',
      'tooltip-member-type',
      'tooltip-unknown-member',
      'tooltip-empty',
      'tooltip-mode-unknown',
      'tooltip-sort-unknown',
      'tooltip-on-bars',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('a kind change keeps tooltip only on a line', () => {
    const o: VisOptions = { tooltip: { mode: 'single', sort: 'asc' } };
    expect(keepOptions('line', o)).toEqual(o);
    expect(keepOptions('bars', o)).toBeUndefined();
    expect(keepOptions('stat', o)).toBeUndefined();
    expect(keepOptions('line', { tooltip: { mode: 'multi' } } as unknown as VisOptions)).toBe(
      undefined,
    );
  });

  it('the save text: an old server refuses tooltip', () => {
    const spec = fixture('v32-tooltip.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/options/tooltip',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support these style options yet');
  });
});

// unit:board-spec-log-patterns (#376; T26 §5.3, T26-051, T11-016): board spec v33, the
// log-patterns version.
describe('unit:board-spec-log-patterns (TS)', () => {
  it("the v33 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v33-log-patterns.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (board_test.go v33CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '5ab4dafbb108e1d77965b92dd420b0fbfd951252017e0da0c35ba0c44617ed56',
    );
    expect(x.panels[0]?.vis.options).toEqual({ mode: 'patterns', patternBaseline: '1d' });
    expect(x.panels[1]?.vis.options).toEqual({ patternBaseline: 'prev' });
  });

  it('log patterns rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('logpatterns-'));
    expect(rows.map((c) => c.name)).toEqual([
      'logpatterns-mode',
      'logpatterns-mode-markdown',
      'logpatterns-baseline',
      'logpatterns-baseline-type',
      'logpatterns-baseline-line',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
    expect(fieldMessage('board.options.patternBaseline.invalid')).toBe('Choose a listed baseline.');
  });

  it('the save text: an old server refuses mode and patternBaseline', () => {
    const spec = fixture('v33-log-patterns.json') as BoardSpec;
    for (const pointer of ['/panels/0/vis/options/mode', '/panels/1/vis/options/patternBaseline']) {
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support saved log display options yet',
      );
    }
  });
});

// unit:board-spec-field-style (#565; T28-001, T28-008, T11-016): board spec v34, the field-style
// version.
describe('unit:board-spec-field-style (TS)', () => {
  it("the v34 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v34-field-style.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (fields_test.go v34CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'e6c6717a0ef60c0e3272b832499886f69baadb51b09f38e4cca6c48e5ea4b0a6',
    );
    expect(checkBoardSpec(fixture('v33-log-patterns.json') as BoardSpec)).toEqual([]);
  });

  it('style rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('fieldstyle-'));
    expect(rows.map((c) => c.name)).toEqual([
      'fieldstyle-on-stat',
      'fieldstyle-in-defaults',
      'fieldstyle-colour-by',
      'fieldstyle-tooltip',
      'fieldstyle-unknown',
      'fieldstyle-type',
      'fieldstyle-empty',
      'fieldstyle-order',
      'fieldstyle-dependent',
      'fieldstyle-parent-in-panel',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses a style', () => {
    const spec = fixture('v34-field-style.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/fields/overrides/0/set/style',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support a style per series yet');
  });
});

// unit:board-spec-pie-style (T22 §6.5.3, T11-016): board spec v35, the pie-style version.
describe('unit:board-spec-pie-style (TS)', () => {
  it("the v35 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v35-pie-style.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (piestyle_test.go v35CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      'c74c54c8b0450c969ab39290dcf283afecf671b233057d75c1362777327ff001',
    );
    expect(checkBoardSpec(fixture('v34-field-style.json') as BoardSpec)).toEqual([]);
  });

  it('pie style rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('piestyle-'));
    expect(rows.map((c) => c.name)).toEqual([
      'piestyle-value',
      'piestyle-type',
      'piestyle-barchart',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses a pie style', () => {
    const spec = fixture('v35-pie-style.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/options/pieStyle',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support these style options yet');
  });
});

// unit:board-spec-table-fields (T28 §6, T28-008, T11-016): board spec v36, the table-fields version.
describe('unit:board-spec-table-fields (TS)', () => {
  it("the v36 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v36-table-fields.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (tablefields_test.go v36CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '3971ba82fffa485e2c9beca8a725a89840bccd7a3ad6624fc9ef65703223e480',
    );
    expect(checkBoardSpec(fixture('v35-pie-style.json') as BoardSpec)).toEqual([]);
  });

  it('table field rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('tablefields-'));
    expect(rows.map((c) => c.name)).toEqual([
      'tablefields-limits',
      'tablefields-line-only',
      'tablefields-defaults',
      'tablefields-order',
      'tablefields-date-on-line',
      'tablefields-date-on-stat',
      'tablefields-date-of-panel',
      'tablefields-date-suffix',
      'tablefields-unknown',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
      for (const f of c.fields) {
        expect(messages, f.message_key).toHaveProperty(`field.${f.message_key}`);
      }
    }
  });

  it('the save text: an old server refuses the fields of a table', () => {
    const spec = fixture('v36-table-fields.json') as BoardSpec;
    expect(
      saveFieldMessage(spec, {
        pointer: '/panels/0/vis/fields',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support field overrides yet');
  });
});

// unit:board-spec-min-step (T11-016, ADR-0092): board spec v37, the min-step version.
describe('unit:board-spec-min-step (TS)', () => {
  it("the v37 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v37-min-step.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (minstep_test.go v37CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '4b61e8b421c49f5eb5b5d887f965f0ab78780c05a5d582e995ce760e0732a086',
    );
    expect(checkBoardSpec(fixture('v36-table-fields.json') as BoardSpec)).toEqual([]);
  });

  it('min-step rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('minstep-'));
    expect(rows.map((c) => c.name)).toEqual([
      'minstep-intervals',
      'minstep-steps',
      'minstep-type',
      'minstep-null',
      'minstep-widget',
      'minstep-expression',
      'minstep-order',
      'minstep-variable-query',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
    for (const key of ['board.query.dataInterval.invalid', 'board.panel.minStep.invalid'])
      expect(fieldMessage(key)).toBe(
        'Enter a time from 15s to 1d, such as 30s, 1m or 1h, or one variable, such as $res',
      );
  });

  it('the save text: an old server refuses a minimum step and a data interval', () => {
    const spec = fixture('v37-min-step.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/minStep',
      '/panels/0/query/dataInterval',
      '/sections/0/panels/0/query/dataInterval',
      '/panels/1/queries/0/dataInterval',
    ])
      expect(saveFieldMessage(spec, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support a minimum step or a data interval yet',
      );
  });
});

// unit:board-spec-all-listed (T11-016, SRF-017): board spec v38, the all-listed version.
describe('unit:board-spec-all-listed (TS)', () => {
  it("the v38 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v38-all-listed.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (alllisted_test.go v38CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '44d6b289226a657be6090a2c5ccc5f7654bc7767d23e4611fe484b7c904d7f90',
    );
    expect(checkBoardSpec(fixture('v37-min-step.json') as BoardSpec)).toEqual([]);
  });

  it('all-listed rows match the server, and their keys have en-GB text', () => {
    const rows = cases.filter((c) => c.name.startsWith('alllisted-'));
    expect(rows.map((c) => c.name)).toEqual([
      'alllisted-conflict',
      'alllisted-without-all',
      'alllisted-value',
      'alllisted-constant',
      'alllisted-type',
      'alllisted-order',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
    for (const rule of ['conflict', 'forbidden', 'invalid'])
      expect(fieldMessage(`board.variable.allMode.${rule}`)).not.toBe(
        fieldMessage('board.nothing'),
      );
  });

  it('the save text: an old server refuses All as the listed values', () => {
    expect(
      saveFieldMessage(fixture('v38-all-listed.json') as BoardSpec, {
        pointer: '/variables/0/allMode',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support All as the values in the list yet');
  });
});

// unit:board-spec-tile-fields (T28 §6, T28-008, T11-016): board spec v39, the tile-fields version.
describe('unit:board-spec-tile-fields (TS)', () => {
  it("the v39 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v39-tile-fields.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (tilefields_test.go v39CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '98435c6013cecc214bdd6cf4106091e44a79b7b5bc24ec9bded2b2505d4ec6eb',
    );
    expect(checkBoardSpec(fixture('v38-all-listed.json') as BoardSpec)).toEqual([]);
  });

  it('every cell of the property table matches the server', () => {
    const rows = cases.filter((c) => c.name.startsWith('tilefields-'));
    expect(rows.map((c) => c.name)).toEqual([
      'tilefields-gauge',
      'tilefields-bullet',
      'tilefields-bargauge',
      'tilefields-barchart',
      'tilefields-pie',
      'tilefields-date',
      'tilefields-limits',
      'tilefields-bad-unit-on-bars',
    ]);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
  });

  it('the save text: an old server refuses the fields of a gauge', () => {
    expect(
      saveFieldMessage(fixture('v39-tile-fields.json') as BoardSpec, {
        pointer: '/panels/0/vis/fields',
        messageKey: 'board.json.unknownKey',
      }),
    ).toBe('This server does not support field overrides yet');
  });
});

// unit:board-spec-description (VIZ-152, T11-016): board spec v40, the description version.
describe('unit:board-spec-description (TS)', () => {
  it("the v40 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v40-description.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (description_test.go v40CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '9e39c78fdcdb9a2c8f6858f8aab40980f9742fd8e3c77cbbb2c44c9f50d70c4b',
    );
    expect(checkBoardSpec(fixture('v39-tile-fields.json') as BoardSpec)).toEqual([]);
  });

  it('every refusal is the server’s', () => {
    const rows = cases.filter((c) => c.name.startsWith('description-'));
    expect(rows).toHaveLength(8);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
  });

  it('the save text: an old server refuses a description', () => {
    const x = fixture('v40-description.json') as BoardSpec;
    for (const pointer of ['/panels/0/description', '/sections/1/panels/2/description'])
      expect(saveFieldMessage(x, { pointer, messageKey: 'board.json.unknownKey' })).toBe(
        'This server does not support panel descriptions yet',
      );
    expect(fieldMessage('board.panel.description.invalid')).toBe(
      'Use 1 to 2,000 characters, without control characters',
    );
  });
});

// unit:board-spec-legend (VIZ-057, T22-019, T11-016): board spec v41, the legend-table version.
describe('unit:board-spec-legend (TS)', () => {
  it("the v41 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v41-legend.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (legend_test.go v41CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '94769a0d12c954358086ee995147e6d01a609bc768ebab2644011359b8e2506b',
    );
  });

  it('every refusal is the server’s, and has its text', () => {
    const rows = cases.filter((c) => c.name.startsWith('legend-v41-'));
    expect(rows).toHaveLength(14);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
    expect(fieldMessage('board.legend.columns.invalid')).toBe(
      'Choose 1 to 4 of Min, Mean, Max and Last',
    );
    expect(fieldMessage('board.legend.sort.invalid')).toBe(
      'Sort by Name, Min, Mean, Max or Last, up or down',
    );
  });

  it('the save text: an old server refuses each new setting by name', () => {
    const x = fixture('v41-legend.json') as BoardSpec;
    const says = (pointer: string): string =>
      saveFieldMessage(x, { pointer, messageKey: 'board.json.unknownKey' });
    const now = 'This server does not support this legend setting yet';
    // A table's place, its columns and a sort, a list's too, in a section and out of one.
    for (const at of [
      '/panels/0/vis/legend/placement',
      '/panels/0/vis/legend/columns',
      '/panels/0/vis/legend/sort',
      '/panels/2/vis/legend/sort',
      '/sections/0/panels/0/vis/legend/placement',
    ])
      expect(says(at), at).toBe(now);
    // A server that has no lists at all.
    const list = 'This server does not support list legends yet';
    expect(says('/panels/2/vis/legend/placement')).toBe(list);
    expect(says('/panels/2/vis/legend/value')).toBe(list);
    expect(
      saveFieldMessage(x, {
        pointer: '/panels/2/vis/legend/mode',
        messageKey: 'board.legend.mode.invalid',
      }),
    ).toBe(list);
  });
});

// unit:board-spec-colour (T28-004, T11-016): board spec v42, the field-colour version.
describe('unit:board-spec-colour (TS)', () => {
  it("the v42 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v42-colour.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (colour_test.go v42CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '5100ae7917fd6e78dbb98b98103769d4632d258bae2ac6fd6f9b6982efee1f82',
    );
  });

  it('every refusal is the server’s, and has its text', () => {
    const rows = cases.filter((c) => c.name.startsWith('colour-v42-'));
    expect(rows).toHaveLength(19);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
    expect(fieldMessage('board.fields.colour.invalid')).toBe('Choose one of the colours');
  });

  it('the save text: an old server refuses a colour by name, wherever it is', () => {
    const x = fixture('v42-colour.json') as BoardSpec;
    for (const pointer of [
      '/panels/0/vis/fields/overrides/2/set/colour',
      '/panels/1/vis/fields/defaults/colour',
      '/sections/0/panels/0/vis/fields/overrides/0/set/colour',
    ])
      expect(saveFieldMessage(x, { pointer, messageKey: 'board.json.unknownKey' }), pointer).toBe(
        'This server does not support a colour of its own yet',
      );
  });
});

// unit:board-spec-mappings (VIZ-141, T28-005, T11-016): board spec v43, the field-mappings version.
describe('unit:board-spec-mappings (TS)', () => {
  it("the v43 fixture is valid, and its canonical form is the server's, an empty list too", () => {
    const x = fixture('v43-mappings.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    expect(c).toContain('"mappings":[]');
    // The Go suite (mappings_test.go v43CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '289a6f59105675e9dde8c8286864b60a154cb03e93d380b6670626508c13e29f',
    );
  });

  it('every refusal is the server’s, and has its text', () => {
    const rows = cases.filter((c) => c.name.startsWith('mappings-v43-'));
    expect(rows).toHaveLength(46);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
    expect(fieldMessage('board.fields.mappings.count')).toBe('Set at most 32 value mappings');
    expect(fieldMessage('board.fields.mappings.invalid')).toBe('This value mapping is not valid');
  });

  it('is refused on every kind that takes fields for the same reasons', () => {
    const c = cases.find((x) => x.name === 'mappings-v43-text-blank');
    for (const kind of FIELD_KINDS) {
      const spec = structuredClone(c?.spec) as BoardSpec;
      const vis = spec.panels[0]?.vis as { kind: string };
      vis.kind = kind;
      expect(
        checkBoardSpec(spec).map((f) => f.messageKey),
        kind,
      ).toEqual(['board.fields.mappings.invalid']);
    }
  });
});

// unit:board-spec-field-thresholds (VIZ-140, T28-003, T27-003, T11-016): board spec v44, the field-thresholds version.
describe('unit:board-spec-field-thresholds (TS)', () => {
  it("the v44 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v44-field-thresholds.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (fieldthresholds_test.go v44CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '5eca73682ec7789bfd671a39e6a804c9bf3023b99f227018afd34f03fbdac953',
    );
  });

  it('every refusal is the server’s, and has its text', () => {
    const rows = cases.filter((c) => c.name.startsWith('thresholds-v44-'));
    expect(rows).toHaveLength(29);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
    expect(fieldMessage('board.thresholds.mode.invalid')).toBe('Choose Values or Percent');
    expect(fieldMessage('board.thresholds.value.invalid')).toBe('Use a percent from 0 to 100');
  });

  it('percent is of the kinds that have limits, and its own of those with fields to judge', () => {
    const at = (kind: DataVisKind, vis: object): string[] =>
      checkBoardSpec({
        ...(fixture('v44-field-thresholds.json') as BoardSpec),
        panels: [
          {
            id: 'p-1',
            title: 'A',
            grid: { x: 0, y: 0, w: 6, h: 8 },
            query: { lang: 'promql', text: 'up' },
            vis: { kind, ...vis } as BoardSpec['panels'][number]['vis'],
          },
        ],
      }).map((f) => f.messageKey);
    const t = { direction: 'above', steps: [{ value: 80, state: 'failing', label: '' }] };
    const own = (x: object) => ({
      fields: { overrides: [{ match: { by: 'name', name: 'a' }, set: { thresholds: x } }] },
    });
    for (const kind of FIELD_KINDS as readonly DataVisKind[]) {
      const judged = ['stat', 'gauge', 'bullet', 'bargauge'].includes(kind);
      const p = { ...t, mode: 'percent' };
      const no = ['board.json.unknownKey'];
      expect(at(kind, { thresholds: t }), kind).toEqual([]);
      expect(at(kind, { thresholds: p }), kind).toEqual(judged ? [] : no);
      expect(at(kind, own(t)), kind).toEqual(judged || kind === 'table' ? [] : no);
      expect(at(kind, own(p)), kind).toEqual(judged ? [] : no);
    }
  });
});

// unit:board-spec-colour-by-value (T28-004, T11-016): board spec v45, the colour-by-value version.
describe('unit:board-spec-colour-by-value (TS)', () => {
  it("the v45 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v45-colour-by-value.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (colourvalue_test.go v45CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '5c44a4015a33283ca0c9cb5dd0d46a4c965be5d38a925e21452245007592b084',
    );
  });

  it('every refusal is the server’s', () => {
    const rows = cases.filter((c) => c.name.startsWith('colour-v45-'));
    expect(rows).toHaveLength(9);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
  });

  it('by value is of a bar gauge alone, in its defaults and in an override', () => {
    const at = (kind: DataVisKind, fields: object): number =>
      checkBoardSpec({
        ...(fixture('v45-colour-by-value.json') as BoardSpec),
        panels: [
          {
            id: 'p-1',
            title: 'A',
            grid: { x: 0, y: 0, w: 6, h: 8 },
            query: { lang: 'promql', text: 'up' },
            vis: { kind, fields } as BoardSpec['panels'][number]['vis'],
          },
        ],
      }).length;
    const colour = { mode: 'value' };
    for (const kind of FIELD_KINDS as readonly DataVisKind[]) {
      const none = kind === 'bargauge' ? 0 : 1;
      expect(at(kind, { defaults: { colour } }), kind).toBe(none);
      expect(
        at(kind, { overrides: [{ match: { by: 'name', name: 'a' }, set: { colour } }] }),
        kind,
      ).toBe(none);
    }
  });
});

// unit:board-spec-text-variable (T11-016, SRF-017): board spec v46, the text version.
describe('unit:board-spec-text-variable (TS)', () => {
  it("the v46 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v46-text-variable.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (textvariable_test.go v46CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '919396f327cf971a1dcac0174bddefc7746194ca385fea7a2c3365149a0adb09',
    );
    expect(checkBoardSpec(fixture('v45-colour-by-value.json') as BoardSpec)).toEqual([]);
  });

  it('text rows match the server', () => {
    const rows = cases.filter((c) => c.name.startsWith('text-'));
    expect(rows).toHaveLength(13);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
  });

  it('200 code points are counted without the doubled $', () => {
    for (const d of [`$$${'x'.repeat(199)}`, 'é'.repeat(200), '$$__all', ' ']) {
      const v = { name: 'q', label: '', kind: 'text' as const, default: [d] };
      expect(checkBoardSpec({ title: 'B', variables: [v], panels: [], sections: [] })).toEqual([]);
    }
  });
});

// unit:board-spec-shown (VIZ-153, T11-016): board spec v47, the shown version.
describe('unit:board-spec-shown (TS)', () => {
  it("the v47 fixture is valid, and its canonical form is the server's", () => {
    const x = fixture('v47-shown.json') as BoardSpec;
    expect(checkBoardSpec(x)).toEqual([]);
    const c = canonicalJson(x);
    expect(JSON.parse(c)).toEqual(x);
    // The Go suite (shown_test.go v47CanonicalSHA256) holds the same hash: byte-equal forms.
    expect(createHash('sha256').update(c, 'utf8').digest('hex')).toBe(
      '42493d8117fbea70d99fee674b2f911fefcd06886c92a41d2d578d9b2dd6fde3',
    );
  });

  it('rows of a wrong choice match the server', () => {
    const rows = cases.filter((c) => c.name.startsWith('shown-'));
    expect(rows).toHaveLength(3);
    for (const c of rows) {
      expect(checkBoardSpec(c.spec), c.name).toEqual(
        c.fields.map((f) => ({ pointer: f.pointer, messageKey: f.message_key })),
      );
    }
  });
});
