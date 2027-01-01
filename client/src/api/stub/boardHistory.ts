/**
 * The stub's history of boards: what its boards went through since the page was opened (`StubEntry`, which
 * `StubApi` notes), and a made-up past of the seed's first board. What a save changed is worked out here, for the facts
 * that the stub's boards can have; the server's are in `spec/changes.go`.
 */
import type {
  BoardChange,
  BoardHistoryApi,
  BoardHistoryEvent,
  BoardRestore,
  BoardRestorePreview,
  BoardReturn,
  BoardReturned,
  BoardVersionInfo,
  BoardVersionList,
  DeletedBoard,
  DeletedBoardList,
} from '../boardHistory';
import { ApiError, type BoardSpec, type PanelSpec, type SaveResult } from '../types';

type Author = BoardVersionInfo['author'];

/** Where a board is. `titles`: the way to its folder in Shared. */
export interface StubPlace {
  readonly area: 'shared' | 'personal';
  readonly titles?: readonly string[];
}
interface Happened {
  readonly uid: string;
  /** The board's version: the one that was written, or the one it had. */
  readonly version: number;
  readonly at: string;
  readonly isPrivate: boolean;
}
export type StubEntry =
  | (Happened & {
      readonly kind: 'save';
      readonly spec: BoardSpec;
      readonly message?: string;
      readonly restoredFrom?: number;
    })
  | (Happened & { readonly kind: 'move'; readonly from: StubPlace; readonly to: StubPlace })
  | (Happened & { readonly kind: 'delete'; readonly from: StubPlace })
  | (Happened & { readonly kind: 'undelete'; readonly to: StubPlace });

/** What the history reads of the stub's boards. */
export interface StubBoards {
  readonly seed: readonly {
    readonly uid: string;
    readonly version?: number;
    readonly updatedAt: string;
    readonly spec: BoardSpec;
  }[];
  readonly journal: readonly StubEntry[];
  readonly person: Author;
  /** The board now, or as it was deleted. */
  head(
    uid: string,
  ): (Pick<BoardVersionList['board'], 'title' | 'version' | 'etag'> & { deleted: boolean }) | null;
  /** It is in the Personal area of a person. */
  isPrivate(uid: string): boolean;
  /** The file that a version was imported from. */
  importName(uid: string, version: number): Promise<string | undefined>;
  /** The last deleted first. */
  deleted(): readonly DeletedBoard[];
  bringBack(uid: string, how: BoardReturn): Promise<BoardReturned>;
  /** Saves it as a restore of version `from`. */
  restore(
    uid: string,
    etag: string,
    spec: BoardSpec,
    from: number,
    message?: string,
  ): Promise<SaveResult>;
}

const PAGE = 50;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

interface Placed {
  readonly p: PanelSpec;
  readonly section: string;
}
const placed = (s: BoardSpec): ReadonlyMap<string, Placed> =>
  new Map(
    [{ id: '', panels: s.panels }, ...s.sections.map(({ id, panels }) => ({ id, panels }))].flatMap(
      ({ id, panels }) => panels.map((p) => [p.id, { p, section: id }] as const),
    ),
  );

/** What is in both by its key, and what only one has. */
function gone<T>(a: readonly T[], b: readonly T[], key: (x: T) => string): readonly T[] {
  const there = new Set(b.map(key));
  return a.filter((x) => !there.has(key(x)));
}

function partsOf(a: Placed, b: Placed): NonNullable<BoardChange['parts']> {
  const { kind: kindA, thresholds: limitsA, fields: fieldsA, ...lookA } = a.p.vis;
  const { kind: kindB, thresholds: limitsB, fields: fieldsB, ...lookB } = b.p.vis;
  const asked = ({ p }: Placed) => ('query' in p || 'queries' in p ? [p.query, p.queries] : []);
  const all = [
    ['title', a.p.title === b.p.title],
    ['query', same(asked(a), asked(b))],
    ['kind', kindA === kindB],
    ['look', same(lookA, lookB)],
    ['thresholds', same(limitsA, limitsB)],
    ['fields', same(fieldsA, fieldsB)],
    ['description', a.p.description === b.p.description],
    ['section', a.section === b.section],
  ] as const;
  return all.filter(([, isSame]) => !isSame).map(([part]) => part);
}

export function stubChanges(from: BoardSpec, to: BoardSpec): BoardChange[] {
  const out: BoardChange[] = [];
  if (from.title !== to.title)
    out.push({ what: 'title', did: 'changed', from: from.title, to: to.title });
  const id = (x: { readonly id: string }): string => x.id;
  for (const s of gone(from.sections, to.sections, id))
    out.push({ what: 'section', did: 'removed', id: s.id, name: s.title });
  for (const s of gone(to.sections, from.sections, id))
    out.push({ what: 'section', did: 'added', id: s.id, name: s.title });
  const [a, b] = [placed(from), placed(to)];
  for (const [k, { p }] of a)
    if (!b.has(k)) out.push({ what: 'panel', did: 'removed', id: k, name: p.title });
  for (const [k, { p }] of b)
    if (!a.has(k)) out.push({ what: 'panel', did: 'added', id: k, name: p.title });
  let moved = 0;
  for (const [k, now] of b) {
    const was = a.get(k);
    if (was === undefined) continue;
    const parts = partsOf(was, now);
    if (parts.length === 0) {
      if (!same(was.p.grid, now.p.grid)) moved += 1;
      continue;
    }
    const panel = { what: 'panel', did: 'changed', id: k, name: now.p.title } as const;
    const isBoth = parts.includes('title') && parts.includes('kind');
    const titles = { from: was.p.title, to: now.p.title };
    if (isBoth) out.push({ ...panel, parts: ['title'], ...titles });
    out.push({
      ...panel,
      parts: isBoth ? parts.filter((x) => x !== 'title') : parts,
      ...(parts.includes('kind')
        ? { from: was.p.vis.kind, to: now.p.vis.kind }
        : parts.includes('title')
          ? titles
          : {}),
    });
  }
  const name = (v: { readonly name: string }): string => v.name;
  const [varsA, varsB] = [from.variables ?? [], to.variables ?? []];
  for (const v of gone(varsA, varsB, name))
    out.push({ what: 'variable', did: 'removed', id: v.name, name: v.name });
  for (const v of gone(varsB, varsA, name))
    out.push({ what: 'variable', did: 'added', id: v.name, name: v.name });
  for (const v of varsB) {
    const was = varsA.find((x) => x.name === v.name);
    if (was !== undefined && !same(was, v))
      out.push({ what: 'variable', did: 'changed', id: v.name, name: v.name });
  }
  const setting = (what: 'time' | 'refresh' | 'zone', x?: string, y?: string): void => {
    if (x === y) return;
    const did = x === undefined ? 'added' : y === undefined ? 'removed' : 'changed';
    out.push({
      what,
      did,
      ...(x === undefined ? {} : { from: x }),
      ...(y === undefined ? {} : { to: y }),
    });
  };
  const range = (s: BoardSpec) =>
    s.time === undefined ? undefined : `${s.time.from} ${s.time.to}`;
  setting('time', range(from), range(to));
  setting('refresh', from.refresh, to.refresh);
  setting('zone', from.timeZone, to.timeZone);
  const [tagsA, tagsB] = [from.tags ?? [], to.tags ?? []];
  const off = tagsA.filter((x) => !tagsB.includes(x)).length;
  const on = tagsB.filter((x) => !tagsA.includes(x)).length;
  if (off + on > 0)
    out.push({
      what: 'tags',
      did: off === 0 ? 'added' : on === 0 ? 'removed' : 'changed',
      n: off + on,
    });
  if (moved > 0) out.push({ what: 'layout', did: 'changed', n: moved });
  if (out.length === 0 && !same(from, to)) out.push({ what: 'other', did: 'changed' });
  return out;
}

interface Version {
  /** Without who sees it: that is as the board is now. */
  readonly info: Omit<BoardVersionInfo, 'others'>;
  readonly spec: BoardSpec;
}
interface Past {
  readonly versions: readonly Version[];
  readonly events: readonly BoardHistoryEvent[];
}

const person = (id: string, name: string): Author => ({ kind: 'user', id, name });
const ADA = person('u-ada', 'Ada Admin');
const BEN = person('u-ben', 'Ben Lindqvist');
const CY = person('u-cy', 'Cy Moreau');
const MINA = person('u-mina', 'Mina Sato');

const DAY = 24 * 60;
const extra = (id: string, title: string, text: string, x: number): PanelSpec => ({
  id,
  title,
  grid: { x, y: 18, w: 6, h: 8 },
  query: { lang: 'promql', text },
  vis: { kind: 'line' },
});
const HOSTS = [
  extra('p-8', 'CPU usage', 'avg(rate(host_cpu_busy[5m]))', 0),
  extra('p-9', 'Memory in use', 'sum by (host) (host_memory_used_bytes)', 6),
];
const withHosts = (s: BoardSpec): BoardSpec => ({ ...s, panels: [...s.panels, ...HOSTS] });
const without = (s: BoardSpec, ...ids: string[]): BoardSpec => ({
  ...s,
  panels: s.panels.filter((p) => !ids.includes(p.id)),
});
function edit(s: BoardSpec, id: string, f: (p: PanelSpec) => object): BoardSpec {
  const each = (p: PanelSpec): PanelSpec => (p.id === id ? { ...p, ...f(p) } : p);
  return {
    ...s,
    panels: s.panels.map(each),
    sections: s.sections.map((x) => ({ ...x, panels: x.panels.map(each) })),
  };
}

/** The made-up past: each step with the minutes before the live version, and the board as it was before the step. */
const STEPS: readonly (readonly [
  version: number,
  ago: number,
  by: Author,
  more: Partial<BoardVersionInfo>,
  before: (s: BoardSpec) => BoardSpec,
])[] = [
  [
    14,
    0,
    ADA,
    {},
    (s) =>
      edit(s, 'p-1', () => ({
        query: { lang: 'promql', text: 'sum(rate(http_requests_total[1m]))' },
      })),
  ],
  [13, 28, ADA, { message: 'for the November release' }, (s) => without(s, 'p-2', 'p-3')],
  [12, 66, BEN, {}, (s) => edit(s, 'p-4', (p) => ({ vis: { ...p.vis, kind: 'line' } }))],
  [11, 70, BEN, {}, (s) => edit(s, 'p-4', () => ({ grid: { x: 0, y: 0, w: 6, h: 6 } }))],
  [
    10,
    73,
    BEN,
    {},
    (s) => edit(s, 'p-1', () => ({ vis: { kind: 'line', unit: { kind: 'none' } } })),
  ],
  [9, 76, BEN, {}, (s) => edit(s, 'p-1', () => ({ vis: { kind: 'line' } }))],
  [8, 78, BEN, {}, withHosts],
  [7, DAY - 430, CY, { source: 'restore', restoredFrom: 5 }, (s) => without(s, 'p-8', 'p-9')],
  [6, DAY - 421, CY, { message: 'tidy up' }, withHosts],
  [
    5,
    6 * DAY - 61,
    MINA,
    { source: 'import', importName: 'services-eu.json' },
    (s) => without(s, 'p-8', 'p-9'),
  ],
  [4, 8 * DAY - 110, CY, {}, (s) => ({ ...s, title: 'Services' })],
];

function madeUp(live: BoardSpec, updatedAt: string): Past {
  const at = (ago: number): string => new Date(Date.parse(updatedAt) - ago * 60_000).toISOString();
  const versions: Version[] = [];
  let spec = live;
  for (const [version, ago, author, more, before] of STEPS) {
    const older = before(spec);
    versions.push({
      spec,
      info: {
        version,
        createdAt: at(ago),
        author,
        schemaVersion: 1,
        private: false,
        source: 'ui',
        ...more,
        changes: { items: stubChanges(older, spec), more: 0 },
      },
    });
    spec = older;
  }
  const shared = at(10 * DAY + 16);
  versions.push({
    spec,
    info: { version: 3, createdAt: shared, author: CY, schemaVersion: 1, private: true },
  });
  return {
    versions,
    events: [
      {
        kind: 'move',
        version: 7,
        at: at(85),
        author: BEN,
        fromArea: 'shared',
        from: ['Platform'],
        toArea: 'shared',
        to: [],
      },
      {
        kind: 'undelete',
        version: 5,
        at: at(4 * DAY - 515),
        author: ADA,
        toArea: 'shared',
        to: ['Platform'],
      },
      {
        kind: 'delete',
        version: 5,
        at: at(4 * DAY - 500),
        author: CY,
        fromArea: 'shared',
        from: ['Platform'],
      },
      {
        kind: 'move',
        version: 3,
        at: shared,
        author: CY,
        fromArea: 'personal',
        toArea: 'shared',
        to: ['Platform'],
      },
    ],
  };
}

const place = (key: 'from' | 'to', p: StubPlace): Partial<BoardHistoryEvent> => ({
  [`${key}Area`]: p.area,
  ...(p.titles === undefined ? {} : { [key]: [...p.titles] }),
});

export class StubBoardHistory implements BoardHistoryApi {
  constructor(private readonly boards: StubBoards) {}

  async list(uid: string, before?: number, signal?: AbortSignal): Promise<BoardVersionList> {
    const head = this.boards.head(uid);
    if (head === null) throw new ApiError('notFound', `board ${uid} not found`);
    const { versions, events } = await this.past(uid);
    signal?.throwIfAborted();
    const older = versions.filter((v) => before === undefined || v.info.version < before);
    const page = older.slice(0, PAGE);
    const more = older.length > page.length;
    const oldest = more ? (page.at(-1)?.info.version ?? 0) : 0;
    const isLive = (n: number): boolean =>
      (n === head.version && !head.deleted) ||
      events.some((e) => e.kind === 'move' && e.toArea === 'shared' && e.version === n);
    const isAlone = this.boards.isPrivate(uid);
    return structuredClone({
      board: { uid, ...head },
      items: page.map(({ info }) => ({
        ...info,
        others: !isAlone && (!info.private || isLive(info.version)),
      })),
      events: events.filter(
        (e) => e.version >= oldest && (before === undefined || e.version < before),
      ),
      more,
    });
  }

  /** The stub's rules stay as they are: none is named. */
  async previewRestore(uid: string, n: number, signal?: AbortSignal): Promise<BoardRestorePreview> {
    const { then, live } = await this.both(uid, n);
    signal?.throwIfAborted();
    const isSame = same(live.spec, then.spec);
    return structuredClone({
      version: n,
      same: isSame,
      private:
        !isSame && then.info.private && !this.boards.isPrivate(uid) && !(await this.seen(uid, n)),
      changes: { items: stubChanges(live.spec, then.spec), more: 0 },
      rules: { items: [], hidden: false },
    });
  }

  async restore(uid: string, n: number, etag: string, how: BoardRestore): Promise<SaveResult> {
    const { then } = await this.both(uid, n);
    if ((await this.previewRestore(uid, n)).private && how.showPrivate !== true)
      throw new ApiError('conflict', 'stub: the version was written in private', {
        detail: { hint: { reason: 'private' } },
      });
    return this.boards.restore(uid, etag, then.spec, n, how.message);
  }

  deleted(q: string, _cursor?: string, signal?: AbortSignal): Promise<DeletedBoardList> {
    signal?.throwIfAborted();
    const all = this.boards.deleted();
    const items = all.filter((b) => b.title.toLowerCase().includes(q.toLowerCase()));
    return Promise.resolve(structuredClone({ items }));
  }

  bringBack(uid: string, how: BoardReturn): Promise<BoardReturned> {
    return this.boards.bringBack(uid, how);
  }

  /** It was live when the board came to Shared. */
  private async seen(uid: string, n: number): Promise<boolean> {
    const { events } = await this.past(uid);
    return events.some((e) => e.kind === 'move' && e.toArea === 'shared' && e.version === n);
  }

  private async both(uid: string, n: number): Promise<{ then: Version; live: Version }> {
    const { versions } = await this.past(uid);
    const [live] = versions;
    const then = versions.find((v) => v.info.version === n);
    if (then === undefined || live === undefined || this.boards.head(uid)?.deleted !== false)
      throw new ApiError('notFound', `version ${String(n)} of ${uid} not found`);
    return { then, live };
  }

  /** Newest first. */
  private async past(uid: string): Promise<Past> {
    const { seed, journal, person: author } = this.boards;
    const from = seed.find((b) => b.uid === uid);
    const start: Past =
      from === undefined
        ? { versions: [], events: [] }
        : from.version !== undefined
          ? madeUp(from.spec, from.updatedAt)
          : {
              versions: [
                {
                  spec: from.spec,
                  info: {
                    version: 1,
                    createdAt: from.updatedAt,
                    author,
                    schemaVersion: 1,
                    private: false,
                    source: 'ui',
                  },
                },
              ],
              events: [],
            };
    const versions = [...start.versions];
    const events = [...start.events];
    for (const e of journal) {
      if (e.uid !== uid) continue;
      if (e.kind !== 'save') {
        events.unshift({
          kind: e.kind,
          version: e.version,
          at: e.at,
          author,
          ...('from' in e ? place('from', e.from) : {}),
          ...('to' in e ? place('to', e.to) : {}),
        });
        continue;
      }
      const prev = versions[0]?.spec;
      const importName = await this.boards.importName(uid, e.version);
      versions.unshift({
        spec: e.spec,
        info: {
          version: e.version,
          createdAt: e.at,
          author,
          schemaVersion: 1,
          private: e.isPrivate,
          source:
            importName !== undefined ? 'import' : e.restoredFrom !== undefined ? 'restore' : 'ui',
          ...(e.restoredFrom === undefined ? {} : { restoredFrom: e.restoredFrom }),
          ...(importName === undefined ? {} : { importName }),
          ...(e.message === undefined ? {} : { message: e.message }),
          ...(prev === undefined ? {} : { changes: { items: stubChanges(prev, e.spec), more: 0 } }),
        },
      });
    }
    return { versions, events };
  }
}
