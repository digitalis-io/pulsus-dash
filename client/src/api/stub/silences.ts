/**
 * The stub's silences, in memory, over the stub's running alerts and its rules: they match, count, refuse and end as the server
 * does (`docs/server/silences.md`). None is there at the start. What a test needs beyond it is in `extra` and `failure`.
 */
import { fromSchedule, windowsIn } from '../../alerts/silences/when';
import {
  SilenceStaleError,
  type Silence,
  type SilenceChanged,
  type SilenceInput,
  type SilenceLabels,
  type SilencePage,
  type SilencePreview,
  type SilenceRef,
  type SilenceSaved,
  type SilenceSchedule,
  type SilenceScope,
  type SilencesApi,
  type SilenceState,
  type SilenceWindow,
} from '../silences';
import { ApiError, type AlertEvent } from '../types';
import type { StubEvents } from './events';
import type { StubRules } from './rules';

const MIN = 60_000;
const MAX_MUTE = 30 * 1440 * MIN + 120 * MIN;
const REASON = 'silence.reason';

type By = Silence['createdBy'];
interface Row {
  uid: string;
  etag: number;
  scope: SilenceScope;
  schedule: SilenceSchedule;
  reason: string;
  windows: SilenceWindow[];
  by: By;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  unreadable?: true;
}
export interface StubSilenceSeed extends SilenceInput {
  readonly uid: string;
  readonly schedule: SilenceSchedule;
  readonly reason: string;
  readonly by?: string;
  readonly unreadable?: true;
  /** Ended by hand at this time. */
  readonly endedAt?: number;
}

const refused = (messageKey: string, pointer: string): ApiError =>
  new ApiError('invalid', messageKey, { fields: [{ pointer, messageKey }] });
const conflict = (reason: string, hint: object = {}): ApiError =>
  new ApiError('conflict', reason, { detail: { hint: { reason, ...hint } } });

const fits = (s: SilenceScope, e: AlertEvent, boards: (rule: string) => readonly string[]) =>
  s.everything === true ||
  ((s.alerts?.some((a) => a.rule === e.rule.uid && a.instance === e.instance) ?? true) &&
    (s.rules?.includes(e.rule.uid) ?? true) &&
    (s.folders?.includes('root') ?? true) &&
    (s.boards?.some((b) => boards(e.rule.uid).includes(b)) ?? true) &&
    (s.conditions ?? []).every((c) => {
      const v = e.labels[c.label];
      if (v === undefined) return false;
      if (c.op === 'startsWith') return c.values.some((x) => v.startsWith(x));
      return c.values.includes(v) === (c.op === 'is');
    }));

export class StubSilences implements SilencesApi {
  private rows: Row[] = [];
  private made = 0;
  /** Laid over every preview. */
  extra: Partial<SilencePreview> = {};
  /** The next calls fail with it, by name. */
  readonly failure: Partial<Record<keyof SilencesApi, ApiError>> = {};
  /** What each write was sent, oldest first. */
  readonly sent: { readonly what: string; readonly body: unknown }[] = [];
  /** Titles of folders and boards, by `kind uid`. */
  titles: ReadonlyMap<string, string> = new Map([['folder root', 'Shared']]);
  boardsOf: (rule: string) => readonly string[] = () => [];

  constructor(
    private readonly now: () => number,
    private readonly events: StubEvents,
    private readonly rules: StubRules,
  ) {}

  /** Replaces all. */
  seed(rows: readonly StubSilenceSeed[]): void {
    this.rows = rows.map((r) => {
      const at = r.schedule.from ?? this.now();
      const base = this.row(r.uid, r, Math.min(at, this.now()));
      const windows = this.windowsOf(r.schedule, Math.min(at, this.now()));
      return {
        ...base,
        windows:
          r.endedAt === undefined
            ? windows
            : windows
                .filter((w) => w.start < (r.endedAt ?? 0))
                .map((w) => ({ ...w, end: r.endedAt ?? 0 })),
        by: { kind: 'user', name: r.by ?? 'Ada Okafor' },
        ...(r.unreadable === true ? { unreadable: true as const } : {}),
        ...(r.endedAt === undefined ? {} : { endedAt: r.endedAt }),
      };
    });
  }

  private row(uid: string, b: SilenceInput, at: number): Row {
    return {
      uid,
      etag: 1,
      scope: b.scope,
      schedule: b.schedule ?? { minutes: 60 },
      reason: b.reason ?? '',
      windows: [],
      by: { kind: 'local', name: 'Local' },
      createdAt: at,
      updatedAt: at,
    };
  }

  private fail(what: keyof SilencesApi): void {
    const e = this.failure[what];
    if (e !== undefined) throw e;
  }

  private windowsOf(s: SilenceSchedule, now: number): SilenceWindow[] {
    return windowsIn(fromSchedule(s, 'UTC'), now, now, now + 400 * 1440 * MIN);
  }

  private running(): AlertEvent[] {
    return this.events.events.filter((e) => e.end === undefined);
  }

  private rulesKnown(): Map<string, string> {
    const out = new Map(
      this.events.events.filter((e) => !e.rule.deleted).map((e) => [e.rule.uid, e.rule.title]),
    );
    for (const r of this.rules.list({}).items) out.set(r.uid, r.title);
    return out;
  }

  private cover(s: SilenceScope) {
    const items = this.running().filter((e) => fits(s, e, this.boardsOf));
    const all = this.rulesKnown();
    const isByPlace = s.conditions === undefined && s.alerts === undefined;
    const rules = new Set(items.map((e) => e.rule.uid));
    if (isByPlace) {
      for (const uid of all.keys()) {
        const e = { rule: { uid }, labels: {}, instance: '' } as unknown as AlertEvent;
        if (fits(s, e, this.boardsOf)) rules.add(uid);
      }
    }
    const isBroad =
      s.everything === true ||
      rules.size >= 25 ||
      (all.size >= 3 && rules.size * 2 >= all.size) ||
      items.length >= 50;
    return { items, rules: rules.size, isBroad };
  }

  private check(b: SilenceInput): SilenceWindow[] {
    const { scope } = b;
    if (Object.keys(scope).length === 0) throw refused('silence.scope.empty', '/scope');
    const known = this.rulesKnown();
    scope.rules?.forEach((uid, i) => {
      if (!known.has(uid)) throw refused('silence.unknown', `/scope/rules/${String(i)}`);
    });
    scope.conditions?.forEach((c, i) => {
      if (c.values.some((v) => v.includes('[redacted'))) {
        throw refused('silence.label.masked', `/scope/conditions/${String(i)}/values`);
      }
    });
    const windows = this.windowsOf(b.schedule ?? { minutes: 60 }, this.now());
    if (windows.length === 0) throw refused('silence.no_window', '/schedule');
    if (windows.some((w) => w.end - w.start > MAX_MUTE)) {
      throw refused('silence.too_long', '/schedule');
    }
    return windows;
  }

  private confirm(b: SilenceInput): void {
    const { items, rules, isBroad } = this.cover(b.scope);
    const need = this.extra.confirmRules ?? rules;
    if (b.confirmRules === undefined ? isBroad : b.confirmRules < need) {
      throw conflict('silence.confirm', { confirmRules: need, unsure: 0, alerts: items.length });
    }
  }

  private find(uid: string): Row {
    const r = this.rows.find((x) => x.uid === uid);
    if (r === undefined) throw new ApiError('notFound', 'silence not found');
    return r;
  }

  private windowNow(r: Row): SilenceWindow | undefined {
    return r.windows.find((w) => w.end > this.now());
  }

  private stateOf(r: Row): SilenceState {
    const w = this.windowNow(r);
    if (w === undefined) return 'ended';
    if (r.unreadable === true) return 'unreadable';
    return w.start <= this.now() ? 'active' : 'planned';
  }

  private refs(s: SilenceScope): SilenceRef[] {
    const rules = this.rulesKnown();
    const ref = (kind: SilenceRef['kind'], uid: string, title: string | undefined): SilenceRef =>
      title === undefined ? { kind, uid, missing: true } : { kind, uid, title };
    return [
      ...(s.alerts ?? []).map((a) => {
        const e = this.events.events.find(
          (x) => x.rule.uid === a.rule && x.instance === a.instance,
        );
        return {
          ...ref('alert', a.rule, e?.rule.title),
          instance: a.instance,
          ...(e === undefined ? {} : { labels: e.labels }),
        };
      }),
      ...(s.rules ?? []).map((u) => ref('rule', u, rules.get(u))),
      ...(s.folders ?? []).map((u) => ref('folder', u, this.titles.get(`folder ${u}`))),
      ...(s.boards ?? []).map((u) => ref('board', u, this.titles.get(`board ${u}`))),
    ];
  }

  private shown(r: Row): Silence {
    const state = this.stateOf(r);
    const window = this.windowNow(r);
    return structuredClone({
      uid: r.uid,
      etag: String(r.etag),
      state,
      reason: r.reason,
      ...(r.unreadable === true ? {} : { scope: r.scope, schedule: r.schedule }),
      ...(window === undefined ? {} : { window }),
      last: r.windows.at(-1)?.end ?? r.createdAt,
      muting: state === 'active' ? this.cover(r.scope).items.length : 0,
      refs: r.unreadable === true ? [] : this.refs(r.scope),
      createdAt: r.createdAt,
      createdBy: r.by,
      updatedAt: r.updatedAt,
      updatedBy: r.by,
      ...(r.endedAt === undefined ? {} : { endedAt: r.endedAt, endedBy: r.by }),
    });
  }

  private changed(r: Row, changed: boolean): SilenceChanged {
    const { uid, etag, state, window, last } = this.shown(r);
    return { uid, etag, state, last, changed, ...(window === undefined ? {} : { window }) };
  }

  private act<T>(what: keyof SilencesApi, body: unknown, f: () => T): Promise<T> {
    return Promise.resolve().then(() => {
      if (body !== undefined) this.sent.push({ what, body: structuredClone(body) });
      this.fail(what);
      return f();
    });
  }

  list(q: {
    readonly state?: readonly SilenceState[];
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<SilencePage> {
    return this.act('list', undefined, () => {
      const states = q.state ?? ['active', 'planned', 'unreadable'];
      const all = this.rows
        .map((r) => this.shown(r))
        .filter((s) => states.includes(s.state))
        .sort(
          (a, b) =>
            Number(a.state === 'ended') - Number(b.state === 'ended') ||
            (a.state === 'ended' ? b.last - a.last : a.last - b.last),
        );
      const from = Number(q.cursor ?? 0);
      const to = from + (q.limit ?? 50);
      return {
        at: this.now(),
        items: all.slice(from, to),
        ...(to < all.length ? { nextCursor: String(to) } : {}),
      };
    });
  }

  get(uid: string): Promise<Silence> {
    return this.act('get', undefined, () => this.shown(this.find(uid)));
  }

  preview(body: SilenceInput): Promise<SilencePreview> {
    return this.act('preview', undefined, () => {
      const windows = this.check(body).slice(0, 5);
      const { items, rules, isBroad } = this.cover(body.scope);
      const n = (s: AlertEvent['state']): number => items.filter((e) => e.state === s).length;
      const warnings: SilencePreview['warnings'] = [];
      if (items.length === 0) warnings.push('nothingNow');
      if (isBroad) warnings.push('broad');
      const others = this.rows.filter((r) => r.uid !== body.uid && this.stateOf(r) === 'active');
      if (others.some((r) => items.some((e) => fits(r.scope, e, this.boardsOf)))) {
        warnings.push('overlaps');
      }
      return {
        covers: {
          alerts: items.length,
          rules,
          firing: n('firing'),
          pending: 0,
          nodata: n('nodata'),
          error: n('error'),
        },
        unsure: { count: 0, rules: [] },
        items: items.slice(0, 100).map((e) => ({
          rule: e.rule.uid,
          ruleTitle: e.rule.title,
          instance: e.instance,
          isPlaceholder: e.isPlaceholder,
          state: e.state,
          since: e.start,
          flags: [],
          dataStatus: 'ok' as const,
          severity: e.severity,
          labels: e.labels,
          annotations: {},
        })),
        windows,
        onTheirWay: 0,
        heldBack: 0,
        warnings,
        confirmRules: rules,
        ...this.extra,
      };
    });
  }

  private saved(r: Row, changed: boolean): SilenceSaved {
    const { onTheirWay = 0, unsure = { count: 0, rules: [] } } = this.extra;
    return { silence: this.shown(r), changed, onTheirWay, unsure };
  }

  create(body: SilenceInput): Promise<SilenceSaved> {
    return this.act('create', body, () => {
      const windows = this.check(body);
      if ((body.reason ?? '').trim().length < 3) throw refused(REASON, '/reason');
      if (this.rows.some((r) => r.uid === body.uid)) throw conflict('silence.uid.taken');
      this.confirm(body);
      this.made += 1;
      const now = this.now();
      const row = this.row(body.uid ?? `s-${String(this.made)}`, body, now);
      const schedule =
        body.schedule?.minutes === undefined
          ? row.schedule
          : { from: now, until: now + body.schedule.minutes * MIN };
      this.rows.push({ ...row, schedule, windows });
      return this.saved(this.find(row.uid), true);
    });
  }

  update(uid: string, etag: string, body: SilenceInput): Promise<SilenceSaved> {
    return this.act('update', body, () => {
      const r = this.find(uid);
      if (this.stateOf(r) === 'ended') throw conflict('silence.ended');
      if (etag !== String(r.etag)) throw new SilenceStaleError(this.shown(r));
      if ((body.reason ?? '').trim().length < 3) throw refused(REASON, '/reason');
      const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
      if (!same(body.scope, r.scope) || !same(body.schedule, r.schedule)) {
        const windows = this.check(body);
        this.confirm(body);
        if (!same(body.schedule, r.schedule)) {
          const [was, next] = [this.windowNow(r), windows[0]];
          const isOn = was !== undefined && was.start <= this.now();
          if (isOn && next !== undefined) windows[0] = { ...next, start: was.start };
          r.windows = windows;
        }
      }
      r.scope = body.scope;
      const minutes = body.schedule?.minutes;
      r.schedule =
        minutes === undefined
          ? (body.schedule ?? r.schedule)
          : { from: this.now(), until: this.now() + minutes * MIN };
      r.reason = body.reason ?? r.reason;
      r.etag += 1;
      r.updatedAt = this.now();
      return this.saved(r, true);
    });
  }

  end(uid: string, which: 'window' | 'all'): Promise<SilenceChanged> {
    return this.act('end', { uid, which }, () => {
      const r = this.find(uid);
      const now = this.now();
      if (this.stateOf(r) === 'ended') {
        if (which === 'window') throw conflict('silence.ended');
        return this.changed(r, false);
      }
      const w = this.windowNow(r);
      if (which === 'window' && (w === undefined || w.start > now)) {
        throw refused('silence.no_window', '/which');
      }
      r.windows = r.windows
        .map((x) => (x === w && x.start <= now ? { ...x, end: now } : x))
        .filter((x) => which === 'window' || x.end <= now);
      if (which === 'all') r.endedAt = now;
      r.etag += 1;
      return this.changed(r, true);
    });
  }

  extend(uid: string, etag: string, minutes: number): Promise<SilenceChanged> {
    return this.act('extend', { uid, etag, minutes }, () => {
      const r = this.find(uid);
      if (this.stateOf(r) === 'ended') throw conflict('silence.ended');
      if (etag !== String(r.etag)) throw new SilenceStaleError(this.shown(r));
      if (r.schedule.repeat !== undefined) throw conflict('silence.repeats');
      const [w] = r.windows.slice(-1);
      if (w === undefined) throw conflict('silence.ended');
      const end = w.end + minutes * MIN;
      if (end - w.start > MAX_MUTE) throw refused('silence.too_long', '/minutes');
      r.windows = [{ start: w.start, end }];
      r.schedule = { from: w.start, until: end };
      r.etag += 1;
      return this.changed(r, true);
    });
  }

  labels(name?: string, _signal?: AbortSignal, q = ''): Promise<SilenceLabels> {
    return this.act('labels', undefined, () => {
      const counts = new Map<string, number>();
      for (const e of this.running()) {
        const of = name === undefined ? Object.keys(e.labels) : [e.labels[name]];
        for (const v of of) if (v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      const items = [...counts]
        .map(([value, alerts]) => ({ value, alerts }))
        .filter((v) => v.value.toLowerCase().includes(q.toLowerCase()))
        .sort((a, b) => b.alerts - a.alerts || (a.value < b.value ? -1 : 1));
      return { items, truncated: false };
    });
  }
}
