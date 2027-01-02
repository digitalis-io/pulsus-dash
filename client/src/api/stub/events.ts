/**
 * The stub's alert events (#792), in memory: listed, filtered and paged as the server does, without
 * its scan budget unless `budget` sets one. `head` is what the first page says beside its events.
 */
import { keyHash } from '../../dev/keyHash';
import {
  ApiError,
  type AlertEvent,
  type AlertEventDetail,
  type AlertEventMessages,
  type AlertEventPage,
  type AlertEventQuery,
  type AlertEventRef,
  type PreviewDraft,
  type RulePreview,
} from '../types';

const MIN = 60_000;
const HOUR = 60 * MIN;

/** An event that began `start`, with what a test changes. */
export function alertEvent(start: number, over: Partial<AlertEvent> = {}): AlertEvent {
  return {
    rule: { uid: 'checkout-p99', title: 'Checkout p99 latency', deleted: false },
    instance: 'a'.repeat(32),
    at: over.startsBefore === true && over.end !== undefined ? over.end - 1 : start,
    start,
    startsBefore: false,
    state: 'firing',
    severity: 'SEV2',
    value: '1.82',
    threshold: '1.5',
    ruleVersion: 1,
    silenced: false,
    isPlaceholder: false,
    labels: {},
    ...over,
  };
}

const rule = (uid: string, title: string, deleted = false) => ({ uid, title, deleted });
const id = (n: number): string => n.toString(16).padStart(32, '0');

/** The events of a fresh stub: a morning with an outage in it. */
function seeded(now: number): AlertEvent[] {
  const ago = (min: number): number => now - min * MIN;
  const checkout = rule('checkout-p99', 'Checkout p99 latency');
  const errors = rule('error-rate', 'Error rate over budget');
  const disk = rule('disk-full', 'Disk will be full in 4 hours');
  const queue = rule('queue-depth', 'Queue depth');
  const node = rule('node-up', 'Node is up', true);
  const pods = ['checkout-7d9f-x2k', 'checkout-7d9f-q8w', 'checkout-7d9f-m4z'];
  const at = (region: string, pod = 0) => ({
    service: 'checkout',
    region,
    pod: pods[pod] ?? '',
    cluster: `${region}-1`,
  });
  return [
    alertEvent(ago(4), { rule: errors, instance: id(1), severity: 'SEV1', labels: at('eu-west') }),
    alertEvent(ago(19), {
      rule: checkout,
      instance: id(2),
      severity: 'SEV1',
      labels: at('eu-west'),
    }),
    alertEvent(ago(23), {
      rule: checkout,
      instance: id(3),
      labels: at('eu-west', 1),
      ackedAt: ago(20),
    }),
    alertEvent(ago(31), {
      rule: queue,
      instance: id(4),
      state: 'nodata',
      severity: 'SEV3',
      labels: { service: 'orders', queue: 'invoices' },
    }),
    alertEvent(ago(38), {
      rule: disk,
      instance: id(5),
      severity: 'SEV3',
      end: ago(29),
      endedBy: 'resolved',
      ackedAt: ago(35),
      labels: { host: 'db-04', device: '/dev/nvme0n1' },
    }),
    alertEvent(ago(41), {
      rule: queue,
      instance: id(6),
      end: ago(30),
      endedBy: 'error',
      labels: { service: 'orders', queue: 'invoices' },
    }),
    alertEvent(ago(44), {
      rule: checkout,
      instance: id(7),
      severity: 'SEV4',
      end: ago(40),
      endedBy: 'paused',
      silenced: true,
      labels: at('us-east', 2),
    }),
    alertEvent(ago(52), {
      rule: node,
      instance: id(8),
      state: 'nodata',
      end: ago(38),
      endedBy: 'ruleDeleted',
      labels: { host: 'web-11' },
    }),
    alertEvent(ago(55), {
      rule: errors,
      instance: id(9),
      state: 'error',
      severity: 'SEV1',
      end: ago(51),
      endedBy: 'firing',
      isPlaceholder: true,
    }),
    alertEvent(now - 30 * HOUR, {
      rule: disk,
      instance: id(10),
      severity: 'SEV4',
      labels: { host: 'db-07', device: '/dev/sdb1' },
    }),
  ];
}

type Head = Omit<Partial<AlertEventPage>, 'items' | 'nextCursor' | 'etag'>;

export class StubEvents {
  events: AlertEvent[];
  head: Head = {};
  /** How many events one request looks at; past them it answers what it has, with a cursor. */
  budget = Infinity;
  /** Every question asked, oldest first. */
  readonly asked: AlertEventQuery[] = [];
  /** Thrown instead of an answer while set; the event's page's reads have their own. */
  failure: ApiError | null = null;
  readonly failures: Partial<Record<'event' | 'messages' | 'series' | 'ack', ApiError>> = {};
  /** What an event's page says beyond what the event does; its messages. */
  extra: Partial<AlertEventDetail> = {};
  told: AlertEventMessages = { items: [] };
  /** Changes what the series route answers. */
  series: ((p: RulePreview) => Partial<RulePreview>) | null = null;
  /** Each page of messages asked for. */
  readonly pages: string[] = [];
  /** Each read of an event's page and each ack, oldest first. */
  readonly read: string[] = [];

  constructor(private readonly now: () => number) {
    this.events = seeded(now());
  }

  reset(events: AlertEvent[], head: Head = {}): void {
    this.events = events;
    this.head = head;
  }

  /** `n` alerts that fire since a moment ago. */
  arrive(n: number): void {
    const since = this.now() - 1000;
    for (let i = 1; i <= n; i += 1) {
      const instance = id(1000 + i);
      if (this.events.some((e) => e.instance === instance)) continue;
      const of = { instance, labels: { pod: `new-${String(i)}` } };
      this.events = [alertEvent(since, of), ...this.events];
    }
  }

  private find(ref: AlertEventRef, what: 'event' | 'messages' | 'series'): AlertEvent {
    this.read.push(what);
    const failure = this.failures[what];
    if (failure !== undefined) throw failure;
    const e = this.events.find(
      (x) =>
        x.rule.uid === ref.rule &&
        x.instance === ref.instance &&
        (x.at === ref.at || (x.start <= ref.at && (x.end === undefined || ref.at < x.end))),
    );
    if (e === undefined) throw new ApiError('notFound', 'not found');
    return e;
  }

  detail(ref: AlertEventRef): AlertEventDetail {
    const e = this.find(ref, 'event');
    const row = (at: number, to: string, value?: string) => ({
      at,
      kind: 'state' as const,
      to: to as AlertEventDetail['log'][number]['to'],
      flagsBefore: [],
      flagsAfter: [],
      instance: e.instance,
      ruleVersion: e.ruleVersion,
      severity: e.severity,
      dataStatus: 'ok',
      labels: {},
      ...(value === undefined ? {} : { value }),
    });
    return structuredClone({
      ...e,
      lastEvalAt: this.now(),
      stale: false,
      canAck: !e.rule.deleted,
      ...(e.rule.deleted ? {} : { headVersion: 3 }),
      seriesKey: keyHash({ __name__: 'stub_metric', series: '0' }),
      summary: 'Checkout is slow for customers in the EU.',
      description: 'The payment pool is often the cause: look at its waiting requests first.',
      runbookUrl: new URL('/runbooks/checkout', window.location.href).href,
      condition: { type: 'threshold', ref: 'A', op: 'above', value: 75 },
      for: '5m',
      log: [
        ...(e.end === undefined || e.endedBy === 'ruleDeleted'
          ? []
          : [row(e.end, e.endedBy ?? 'normal', '1.21')]),
        ...(e.ackedAt === undefined
          ? []
          : [{ ...row(e.ackedAt, e.state), kind: 'flag' as const, flagsAfter: ['acked'] }]),
        row(e.start, e.state, e.value),
        row(e.start - 5 * MIN, 'pending', '1.61'),
      ],
      logTruncated: false,
      panels: [
        {
          board: { uid: 'svc-overview', title: 'Service overview' },
          panel: { id: 'p1', title: 'Latency' },
        },
      ],
      ...this.extra,
      etag: null,
    } as AlertEventDetail);
  }

  messages(
    ref: AlertEventRef,
    { limit, cursor }: { readonly limit: number; readonly cursor?: string },
  ): AlertEventMessages {
    this.find(ref, 'messages');
    const { items, ...rest } = this.told;
    // The cursor is the job of the last message before.
    const from = cursor === undefined ? 0 : items.findIndex((m) => m.job === cursor) + 1;
    const page = items.slice(from, from + limit);
    const more = from + limit < items.length ? page.at(-1)?.job : undefined;
    this.pages.push(`${String(limit)}${cursor === undefined ? '' : ` after ${cursor}`}`);
    return structuredClone({
      items: page,
      ...(more === undefined ? {} : { nextCursor: more }),
      ...(cursor === undefined ? rest : {}),
    });
  }

  draft(ref: AlertEventRef): PreviewDraft {
    this.find(ref, 'series');
    return {
      kind: 'threshold',
      queries: [{ ref: 'A', lang: 'promql', text: 'checkout_latency_p99' }],
      condition: { ref: 'A' },
      interval: '1m',
    };
  }

  setAck(ref: Pick<AlertEventRef, 'rule' | 'instance'>, since: number, acked: boolean): void {
    this.read.push(acked ? 'ack' : 'unack');
    if (this.failures.ack !== undefined) throw this.failures.ack;
    const e = this.events.find(
      (x) => x.rule.uid === ref.rule && x.instance === ref.instance && x.end === undefined,
    );
    if (e?.start !== since) throw new ApiError('conflict', 'the instance is in another run');
    this.events = this.events.map((x) => {
      if (x !== e) return x;
      const next = { ...x, ackedAt: this.now() };
      if (!acked) delete (next as AlertEvent).ackedAt;
      return next;
    });
  }

  list(q: AlertEventQuery, prior?: AlertEventPage): AlertEventPage {
    this.asked.push(q);
    if (this.failure !== null) throw this.failure;
    const to = q.to ?? this.now();
    const all = this.events
      .filter((e) => e.start < to && (e.end === undefined || e.end > q.from || e.start >= q.from))
      .sort((a, b) => Number(a.startsBefore) - Number(b.startsBefore) || b.start - a.start);
    const skip = q.cursor === undefined ? 0 : Number(q.cursor.split('|')[1]);
    const first =
      q.cursor === undefined ? 0 : all.findIndex((e) => idOf(e) === q.cursor?.split('|')[0]);
    const begin = first < 0 ? skip : first + (q.cursor === undefined ? 0 : 1);
    const items: AlertEvent[] = [];
    let i = begin;
    while (i < all.length && items.length < (q.limit ?? 50) && i - begin < this.budget) {
      const e = all[i] as AlertEvent;
      if (matches(e, q)) items.push(e);
      i += 1;
    }
    const last = all[i - 1];
    const more = i < all.length && last !== undefined;
    const page: Omit<AlertEventPage, 'etag'> = {
      items: structuredClone(items),
      ...(more ? { nextCursor: `${idOf(last)}|${String(i)}` } : {}),
      ...(more && items.length < (q.limit ?? 50) ? { searchedTo: last.start } : {}),
      ...(q.cursor === undefined
        ? {
            firingNow: this.events.filter((e) => e.state === 'firing' && e.end === undefined)
              .length,
            gaps: [],
            ...this.head,
          }
        : {}),
    };
    const etag = JSON.stringify(page);
    return prior?.etag === etag ? prior : { ...page, etag };
  }
}

const idOf = (e: AlertEvent): string => `${e.rule.uid}/${e.instance}/${String(e.at)}`;

function stateOf(e: AlertEvent): string {
  if (e.state !== 'firing') return e.state;
  if (e.end === undefined) return 'firing';
  return e.endedBy === 'resolved' ? 'resolved' : 'interrupted';
}

function matches(e: AlertEvent, q: AlertEventQuery): boolean {
  const text = q.q?.toLowerCase() ?? '';
  return (
    (q.state === undefined || q.state.some((s) => s === stateOf(e))) &&
    (q.severity === undefined || q.severity.includes(e.severity)) &&
    (q.rule === undefined || q.rule.includes(e.rule.uid)) &&
    // Here an alert's fingerprint is the first half of its instance's id.
    (q.fp === undefined || e.instance.startsWith(q.fp)) &&
    (q.labels ?? []).every((m) => {
      const [, name = '', op, value] = /^([^=]*?)(!?=)(.*)$/s.exec(m) ?? [];
      return (e.labels[name] === value) === (op === '=');
    }) &&
    (text === '' ||
      [e.rule.title, ...Object.values(e.labels)].some((v) => v.toLowerCase().includes(text)))
  );
}
