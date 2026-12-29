/**
 * Re-sync from the client (#674 §3.3; ALR-096 AC 2, r1 #1–#3, r2 #1, r3 #1): the spec the server
 * saves, the preview drafts, the paired read of drift and head, and the conditional re-sync with
 * its automatic retry only when the preview still holds.
 */
import { describe, expect, it, vi } from 'vitest';
import { ApiError, RuleConflictError, type AlertRule, type LinkDrift } from '../../api/types';
import type { AlertRuleSpec } from '../spec';
import {
  PAIR_TRIES,
  readLinkPair,
  resyncedSpec,
  resyncLink,
  specPreviewDraft,
  everyValueUnfit,
  unboundInterval,
  type LinkApi,
  type LinkPair,
} from './resync';

const H = `sha256:${'11'.repeat(32)}`;
const H2 = `sha256:${'22'.repeat(32)}`;

const SPEC: AlertRuleSpec = {
  title: 'p99',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [
    {
      ref: 'A',
      lang: 'promql',
      text: 'rate(x[5m])',
      rate: '1m',
      planStepMs: 60_000,
      scrapeMs: 60_000,
    },
    { ref: 'D', lang: 'promql', text: 'up' },
  ],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
  links: [
    {
      board: 'b-1',
      panel: 'p-1',
      refs: ['A'],
      origin: true,
      source: { boardVersion: 42, queryHash: `sha256:${'00'.repeat(32)}` },
    },
  ],
};

function drift(
  o: { etag?: string; v?: number; hash?: string; state?: LinkDrift['link']['state'] } = {},
): LinkDrift {
  const state = o.state ?? 'drifted';
  return {
    etag: o.etag ?? '7',
    link: {
      board: 'b-1',
      panel: 'p-1',
      state,
      ...(state === 'drifted' ? { drift: 'panel' as const } : {}),
      ...(state === 'unlinked' ? { reason: 'panelRemoved' as const } : {}),
    },
    boardVersion: o.v ?? 43,
    source: { boardVersion: 42, queryHash: `sha256:${'00'.repeat(32)}` },
    ruleHash: `sha256:${'00'.repeat(32)}`,
    panelHash: o.hash ?? H,
    refs: [
      {
        ref: 'A',
        rule: { lang: 'promql', text: 'rate(x[5m])' },
        panel: { lang: 'promql', text: 'rate(x[1m])' },
        same: false,
      },
      { ref: 'B', panel: { lang: 'promql', text: 'rate(y[1m])' }, same: false },
    ],
  };
}

const head = (version: number, spec: AlertRuleSpec = SPEC): AlertRule =>
  ({ uid: 'r-1', version, etag: String(version), spec, linkStatus: [] }) as unknown as AlertRule;

describe('resyncedSpec and specPreviewDraft (#674 §3.3, r3 #1)', () => {
  it("copies each panel side's lang and text, appends missing refs, moves the source", () => {
    const next = resyncedSpec(SPEC, drift());
    expect(next.queries).toEqual([
      {
        ref: 'A',
        lang: 'promql',
        text: 'rate(x[1m])',
        rate: '1m',
        planStepMs: 60_000,
        scrapeMs: 60_000,
      },
      { ref: 'D', lang: 'promql', text: 'up' },
      { ref: 'B', lang: 'promql', text: 'rate(y[1m])' },
    ]);
    expect(next.links?.[0]?.source).toEqual({ boardVersion: 43, queryHash: H });
    expect(next.condition).toEqual(SPEC.condition);
    expect(next.title).toBe(SPEC.title);
  });

  // ADR-0092: B's data interval comes along, what the rule has keeps its own.
  it('a query it adds has the interval that the drift names; an unbound variable is refused', () => {
    const d = drift();
    const withB = (panel: object): LinkDrift => ({
      ...d,
      refs: d.refs.map((r) => ({
        ...r,
        panel: { ...(r.panel ?? { lang: 'promql', text: '' }), ...panel },
      })),
    });
    const scrapes = (x: LinkDrift, spec = SPEC) =>
      resyncedSpec(spec, x).queries.map((q) => [q.ref, q.scrapeMs]);
    const five = withB({ dataInterval: '5m', scrapeMs: 300_000 });
    expect(scrapes(five)).toEqual([
      ['A', 300_000],
      ['D', undefined],
      ['B', 300_000],
    ]);
    expect(specPreviewDraft(resyncedSpec(SPEC, five)).queries[2]?.scrapeMs).toBe(300_000);
    expect(unboundInterval(SPEC, five)).toBe(false);
    expect(resyncedSpec(SPEC, d).queries[2]).not.toHaveProperty('scrapeMs');
    const open = withB({ dataInterval: '$res' });
    expect(unboundInterval(SPEC, open)).toBe(true);
    // Bound, but to no duration: the panel has none either.
    expect(unboundInterval({ ...SPEC, vars: { res: ['auto'] } }, open)).toBe(false);
    // Of what is added or replaced, not of what stays (#883).
    const A = open.refs.slice(0, 1);
    expect(unboundInterval(SPEC, { ...open, refs: A })).toBe(true);
    expect(unboundInterval(SPEC, { ...open, refs: A.map((r) => ({ ...r, same: true })) })).toBe(
      false,
    );
  });

  // #888 A3f: `.+` watches other series there than the panel's values.
  it('every value of a variable, used otherwise than whole after it, is refused', () => {
    const d = drift();
    const all = (over: string): AlertRuleSpec => ({
      ...SPEC,
      vars: { pod: [] },
      varAll: { pod: over },
    });
    const to = (text: string, lang = 'promql', listedVars = ['pod']): LinkDrift => ({
      ...d,
      listedVars,
      refs: d.refs.map((r) => (r.ref === 'A' ? { ...r, panel: { lang, text } } : r)),
    });
    const refs = (spec: AlertRuleSpec, x: LinkDrift) => everyValueUnfit(resyncedSpec(spec, x), x);
    expect(refs(all('.+'), to('x{pod=~"$pod"}'))).toEqual([]);
    for (const text of ['x{pod!~"$pod"}', 'x{pod="$pod"}', 'x{pod=~"$pod:1"}'])
      expect(refs(all('.+'), to(text))).toEqual([0]);
    expect(refs(all('.+'), to('{a="1"} |~ "$pod"', 'logql'))).toEqual([0]);
    // In an expression, and in a query that the re-sync leaves.
    expect(refs(all('.+'), to('A / x{pod!~"$pod"}', 'expression'))).toEqual([0]);
    const left = all('.+');
    const queries = left.queries.map((q) => (q.ref === 'D' ? { ...q, text: 'x{pod!~"$pod"}' } : q));
    expect(refs({ ...left, queries }, { ...d, listedVars: ['pod'] })).toEqual([1]);
    // Where the board's All is the pattern `.+` itself, the panel sends it too.
    const every = { listedVars: [], everyVars: ['pod'] };
    expect(refs(all('.+'), { ...to('x{pod=~"$pod:.*"}'), ...every })).toEqual([]);
    expect(refs(all('.+'), { ...to('{a="1"} |~ "$pod"', 'logql'), ...every })).toEqual([]);
    // With another pattern, or with no such variable on the board, it sends something else (#883).
    for (const none of [{}, { everyVars: ['job'] }]) {
      expect(refs(all('.+'), { ...to('x{pod=~"$pod:.*"}', 'promql', []), ...none })).toEqual([0]);
      expect(refs(all('.+'), { ...to('x{pod=~"$pod"}', 'promql', []), ...none })).toEqual([]);
    }
    // But a query that the re-sync leaves is as it was.
    expect(refs({ ...left, queries }, d)).toEqual([]);
    // A pattern of its own, and values, mean the same on the panel.
    expect(refs(all('a.*'), to('x{pod!~"$pod"}'))).toEqual([]);
    expect(refs({ ...SPEC, vars: { pod: ['a'] } }, to('x{pod!~"$pod"}'))).toEqual([]);
  });

  it('raises an interval as the drift names it, and the expressions over it that are not linked', () => {
    const d = drift();
    const spec: AlertRuleSpec = {
      ...SPEC,
      queries: [...SPEC.queries, { ref: 'C', lang: 'expression', text: 'A * 2', scrapeMs: 60_000 }],
    };
    const C = (scrapeMs?: number) => ({
      ref: 'C' as const,
      rule: { lang: 'expression', text: 'A * 2', scrapeMs: 60_000 },
      panel: {
        lang: 'expression',
        text: 'A / B',
        ...(scrapeMs === undefined ? {} : { scrapeMs }),
      },
      same: false,
    });
    const after = (c: ReturnType<typeof C>) =>
      resyncedSpec(spec, { ...d, refs: [...d.refs, c] }).queries.find((q) => q.ref === 'C');
    expect(after(C(300_000))).toEqual({
      ref: 'C',
      lang: 'expression',
      text: 'A / B',
      scrapeMs: 300_000,
    });
    expect(after(C())?.scrapeMs).toBe(60_000);
    // A data query whose text is replaced (#883), and C over it, which this link doesn't have.
    const a = (panel: object) => ({
      ...d,
      refs: d.refs.map((r) => ({ ...r, panel: { lang: 'promql', text: 'z', ...panel } })),
    });
    const all = (x: LinkDrift, s = spec) => resyncedSpec(s, x).queries.map((q) => q.scrapeMs);
    expect(all(a({ dataInterval: '5m', scrapeMs: 300_000 }))).toEqual([
      300_000,
      undefined,
      300_000,
      300_000,
    ]);
    expect(all(a({ dataInterval: '1m' }))).toEqual([60_000, undefined, 60_000, undefined]);
    // C was set lower than its input by hand: nothing it reads is slower now.
    const low = spec.queries.map((q) => (q.ref === 'C' ? { ...q, scrapeMs: 30_000 } : q));
    expect(all(a({}), { ...spec, queries: low })[2]).toBe(30_000);
  });

  it('keeps each query its own language in the preview draft', () => {
    const d = drift();
    const logql = {
      ...d,
      refs: [
        {
          ref: 'A' as const,
          rule: { lang: 'promql', text: 'rate(x[5m])' },
          panel: { lang: 'logql', text: 'sum(rate({app="x"}[1m]))' },
          same: false,
        },
      ],
    };
    const after = specPreviewDraft(resyncedSpec(SPEC, logql));
    expect(after.queries.map((q) => [q.ref, q.lang])).toEqual([
      ['A', 'logql'],
      ['D', 'promql'],
    ]);
    expect(after.condition).toEqual({ ref: 'A' });
    expect(after.kind).toBe('threshold');
    expect(specPreviewDraft(SPEC).queries[0]).toEqual(SPEC.queries[0]);
  });
});

/** A fake of the three routes: each answer taken in turn (the last repeats). */
function fake(o: {
  rules?: AlertRule[];
  drifts?: LinkDrift[];
  posts?: (() => Promise<{ rule: AlertRule; changed: boolean }>)[];
}) {
  const take = <T>(xs: T[], i: number): T => xs[Math.min(i, xs.length - 1)] as T;
  let r = 0;
  let d = 0;
  let p = 0;
  const api = {
    getAlertRule: vi.fn(() => Promise.resolve(take(o.rules ?? [head(7)], r++))),
    getAlertRuleLinkDrift: vi.fn(() => Promise.resolve(take(o.drifts ?? [drift()], d++))),
    resyncAlertRuleLink: vi.fn(() => {
      const f = take(o.posts ?? [], p++);
      return f();
    }),
  };
  return api as typeof api & LinkApi;
}

describe('readLinkPair (#674 §3.3, r1 #2)', () => {
  it('reads both again until the ETags are equal', async () => {
    const api = fake({ rules: [head(7), head(8)], drifts: [drift({ etag: '8' })] });
    const pair = await readLinkPair(api, 'r-1', 'b-1', 'p-1');
    expect([pair.head.etag, pair.drift.etag]).toEqual(['8', '8']);
    expect(api.getAlertRule).toHaveBeenCalledTimes(2);
  });

  it(`gives up after ${String(PAIR_TRIES)} tries`, async () => {
    const api = fake({ rules: [head(7)], drifts: [drift({ etag: '8' })] });
    await expect(readLinkPair(api, 'r-1', 'b-1', 'p-1')).rejects.toMatchObject({
      kind: 'unavailable',
    });
    expect(api.getAlertRule).toHaveBeenCalledTimes(PAIR_TRIES);
  });
});

describe('resyncLink (#674 §3.3, r1 #1, #3, r2 #1)', () => {
  const shown: LinkPair = { drift: drift(), head: head(7) };
  const saved = (v: number) => () =>
    Promise.resolve({ rule: head(v, { ...SPEC, title: `v${String(v)}` }), changed: true });
  const stale = (v: number) => () => Promise.reject(new RuleConflictError(head(v), null));
  const refused = (reason: string) => () =>
    Promise.reject(new ApiError('conflict', reason, { detail: { hint: { reason } } }));

  it('(a) 200 is saved, sent with the shown ETag and expect', async () => {
    const api = fake({ posts: [saved(8)] });
    const out = await resyncLink(api, 'r-1', 'b-1', 'p-1', shown);
    expect(out).toMatchObject({ kind: 'saved', changed: true, rule: { version: 8 } });
    expect(api.resyncAlertRuleLink).toHaveBeenCalledWith('r-1', '7', 'b-1', 'p-1', {
      boardVersion: 43,
      panelHash: H,
    });
  });

  it('(b) a stale ETag with the same panel hash and spec posts again with the new ETag', async () => {
    const api = fake({
      posts: [stale(8), saved(9)],
      rules: [head(8)],
      drifts: [drift({ etag: '8' })],
    });
    const out = await resyncLink(api, 'r-1', 'b-1', 'p-1', shown);
    expect(out).toMatchObject({ kind: 'saved', rule: { version: 9 } });
    expect(api.resyncAlertRuleLink).toHaveBeenNthCalledWith(2, 'r-1', '8', 'b-1', 'p-1', {
      boardVersion: 43,
      panelHash: H,
    });
  });

  it('(c) a stale ETag whose condition alone changed asks to confirm again', async () => {
    const moved = head(8, { ...SPEC, condition: { ...SPEC.condition, value: 2 } });
    const api = fake({ posts: [stale(8)], rules: [moved], drifts: [drift({ etag: '8' })] });
    const out = await resyncLink(api, 'r-1', 'b-1', 'p-1', shown);
    expect(out.kind).toBe('reconfirm');
    expect(out.kind === 'reconfirm' ? out.pair.head.version : 0).toBe(8);
    expect(api.resyncAlertRuleLink).toHaveBeenCalledTimes(1);
  });

  it('(d) panelChanged on a board save that left the panel alone posts with the new version', async () => {
    const api = fake({ posts: [refused('panelChanged'), saved(8)], drifts: [drift({ v: 44 })] });
    const out = await resyncLink(api, 'r-1', 'b-1', 'p-1', shown);
    expect(out.kind).toBe('saved');
    expect(api.resyncAlertRuleLink).toHaveBeenNthCalledWith(2, 'r-1', '7', 'b-1', 'p-1', {
      boardVersion: 44,
      panelHash: H,
    });
  });

  it('(e) panelChanged with another panel hash asks to confirm again', async () => {
    const api = fake({ posts: [refused('panelChanged')], drifts: [drift({ v: 44, hash: H2 })] });
    const out = await resyncLink(api, 'r-1', 'b-1', 'p-1', shown);
    expect(out.kind).toBe('reconfirm');
    expect(api.resyncAlertRuleLink).toHaveBeenCalledTimes(1);
  });

  it('(f) a stale ETag whose link is now in sync is the current head, unchanged', async () => {
    const api = fake({
      posts: [stale(8)],
      rules: [head(8)],
      drifts: [drift({ etag: '8', state: 'inSync' })],
    });
    const out = await resyncLink(api, 'r-1', 'b-1', 'p-1', shown);
    expect(out).toMatchObject({ kind: 'saved', changed: false, rule: { version: 8 } });
  });

  it('(g) unlinked', async () => {
    const api = fake({ posts: [refused('unlinked')], drifts: [drift({ state: 'unlinked' })] });
    const out = await resyncLink(api, 'r-1', 'b-1', 'p-1', shown);
    expect(out.kind).toBe('unlinked');
  });

  it('(h) a fifth conflict is thrown', async () => {
    const api = fake({ posts: [stale(7)], rules: [head(7)], drifts: [drift()] });
    await expect(resyncLink(api, 'r-1', 'b-1', 'p-1', shown)).rejects.toBeInstanceOf(
      RuleConflictError,
    );
    expect(api.resyncAlertRuleLink).toHaveBeenCalledTimes(5);
  });
});
