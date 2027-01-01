/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkDraft,
  draftFromExplore,
  draftFromSpec,
  emptyDraft,
  isDirty,
  specFromDraft,
  type ConditionType,
  type RuleDraft,
} from './draft';
import { previewDraft } from './preview';
import type { AlertRuleSpec } from './spec';

/** `wire/fixtures/alert-rule-spec/` (vitest runs in `client/`). */
const FIXTURES = join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-spec');

function fixture(name: string): AlertRuleSpec {
  const v = JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as
    AlertRuleSpec | { raw: string };
  // valid-text.json holds its spec as the text it was sent as.
  return 'raw' in v ? (JSON.parse(v.raw) as AlertRuleSpec) : v;
}

const VALID = ['valid-standalone.json', 'valid-linked.json', 'valid-text.json'];

describe('draft round trip (#528 §3.2, ALR-099)', () => {
  for (const name of VALID) {
    it(name, () => {
      const s = fixture(name);
      const d = draftFromSpec(s);
      expect(checkDraft(d)).toEqual([]);
      expect(specFromDraft(d)).toEqual(s);
      expect(isDirty(d, draftFromSpec(s))).toBe(false);
    });
  }

  it('keeps loaded empty values through a title-only save (review r1 #2)', () => {
    const s: AlertRuleSpec = {
      ...fixture('valid-standalone.json'),
      labels: { team: '', env: 'prod' },
      annotations: { summary: '', runbook_url: 'https://runbooks.example/x' },
    };
    const d = draftFromSpec(s);
    expect(specFromDraft(d)).toEqual(s);
    const edited = specFromDraft({ ...d, title: 'Renamed' });
    expect(edited).toEqual({ ...s, title: 'Renamed' });
    expect(edited.labels).toEqual({ team: '', env: 'prod' });
    expect(edited.annotations).toEqual({ summary: '', runbook_url: 'https://runbooks.example/x' });
    // A new rule's untouched placeholder rows are still not saved.
    const fresh = emptyDraft('demo', 'demo', 'payments');
    expect(specFromDraft({ ...fresh, title: 'New' })).not.toHaveProperty('annotations');
  });

  it('keeps the data interval of a query and of an expression (#888 A3d)', () => {
    const base = fixture('valid-standalone.json');
    const s: AlertRuleSpec = {
      ...base,
      queries: base.queries.map((q, i) => (i === 1 ? q : { ...q, scrapeMs: 60_000 })),
    };
    const d = draftFromSpec(s);
    expect(checkDraft(d)).toEqual([]);
    expect(specFromDraft({ ...d, title: 'Renamed' })).toEqual({ ...s, title: 'Renamed' });
    // The preview and the backtest send it too, and only where it is set.
    expect(previewDraft(d).queries.map((q) => q.scrapeMs)).toEqual([60_000, undefined, 60_000]);
    expect(previewDraft(d).queries[1]).not.toHaveProperty('scrapeMs');
    expect(isDirty(d, draftFromSpec(base))).toBe(true);
  });

  it('keeps a default member that was present', () => {
    for (const noData of ['alert', 'ignore']) {
      const s: AlertRuleSpec = { ...fixture('valid-standalone.json'), noData };
      const back = specFromDraft(draftFromSpec(s));
      expect(back.noData).toBe(noData);
      expect(back).toEqual(s);
    }
  });
});

/** The draft of `valid-standalone.json` typed into an empty draft, as AC1 does. */
function typedStandalone(): RuleDraft {
  const d = emptyDraft('demo', 'demo', '');
  const s = fixture('valid-standalone.json');
  return {
    ...d,
    title: 'Checkout 5xx ratio',
    ownerTeam: 'payments',
    queries: [
      { ref: 'A', kind: 'query', text: s.queries[0]?.text ?? '' },
      { ref: 'B', kind: 'query', text: s.queries[1]?.text ?? '' },
      { ref: 'C', kind: 'expression', text: 'A / B' },
    ],
    condition: { ...d.condition, type: 'threshold', ref: 'C', op: 'above', value: '0.02' },
    for: '5m',
    severity: 'SEV2',
    labels: [
      { name: 'env', value: 'prod', fixed: false },
      { name: 'team', value: 'payments', fixed: false },
    ],
    // Carried verbatim (the fixture's bound variables; the editor never edits them).
    keep: { vars: { env: [] }, varAll: { env: 'prod-.+' } },
  };
}

describe('AC1 spec (#528, ALR-099)', () => {
  it('types valid-standalone.json', () => {
    const d = typedStandalone();
    expect(checkDraft(d)).toEqual([]);
    const spec = specFromDraft(d);
    expect(spec).toEqual(fixture('valid-standalone.json'));
    expect(spec).not.toHaveProperty('links');
  });

  it('the empty draft', () => {
    const d = emptyDraft('demo', 'demo', 'payments');
    expect(d.lang).toBe('promql');
    expect(d.queries).toEqual([{ ref: 'A', kind: 'query', text: '' }]);
    expect(d.condition.type).toBe('threshold');
    expect(d.condition.ref).toBe('A');
    expect(d.condition.op).toBe('above');
    expect([d.interval, d.for, d.keepFiringFor]).toEqual(['1m', '5m', '0']);
    expect(d.severity).toBe('SEV3');
    expect([d.noDataAlert, d.error, d.notify]).toEqual([false, 'alert', true]);
    expect(specFromDraft({ ...d, title: 'x' })).not.toHaveProperty('noData');
    expect(d.annotations.map((r) => r.name)).toEqual(['summary', 'description', 'runbook_url']);
    expect(d.ownerTeam).toBe('payments');
    expect(d.tenant).toBeUndefined();
    expect(emptyDraft('other', 'demo', '').tenant).toBe('other');
  });

  it('is dirty once typed', () => {
    const base = emptyDraft('demo', 'demo', '');
    expect(isDirty(base, base)).toBe(false);
    expect(isDirty({ ...base, title: 'x' }, base)).toBe(true);
  });
});

describe('draft checks (#528 §3.2, ALR-099, ALR-100)', () => {
  const base = typedStandalone();
  const withValue = (value: string): RuleDraft => ({
    ...base,
    condition: { ...base.condition, value },
  });

  it('reads the threshold as a number', () => {
    expect(checkDraft(withValue(''))).toEqual([
      { pointer: '/condition/value', messageKey: 'alerts.number.required' },
    ]);
    expect(checkDraft(withValue('  '))).toEqual([
      { pointer: '/condition/value', messageKey: 'alerts.number.required' },
    ]);
    expect(checkDraft(withValue('abc'))).toEqual([
      { pointer: '/condition/value', messageKey: 'alerts.number.invalid' },
    ]);
    expect(checkDraft(withValue('0'))).toEqual([]);
    expect(specFromDraft(withValue('0')).condition).toEqual({
      type: 'threshold',
      ref: 'C',
      op: 'above',
      value: 0,
    });
  });

  it('checks label rows', () => {
    const d: RuleDraft = {
      ...base,
      labels: [
        { name: 'team', value: 'a', fixed: false },
        { name: 'team', value: 'b', fixed: false },
        { name: '', value: 'x', fixed: false },
      ],
    };
    expect(checkDraft(d)).toEqual([
      { pointer: '/labels/@1', messageKey: 'alerts.row.duplicate' },
      { pointer: '/labels/@2', messageKey: 'alerts.row.nameRequired' },
    ]);
  });

  it('drops empty rows', () => {
    const d: RuleDraft = {
      ...base,
      labels: [...base.labels, { name: '', value: '', fixed: false }],
    };
    expect(checkDraft(d)).toEqual([]);
    expect(specFromDraft(d).labels).toEqual({ env: 'prod', team: 'payments' });
  });

  const cond = (type: ConditionType, extra: Partial<RuleDraft['condition']>): RuleDraft => ({
    ...base,
    condition: { ...base.condition, type, ...extra },
  });

  it('writes the members each type needs', () => {
    expect(specFromDraft(cond('range', { op: 'outside', low: '1', high: '5' })).condition).toEqual({
      type: 'range',
      ref: 'C',
      op: 'outside',
      low: 1,
      high: 5,
    });
    expect(checkDraft(cond('range', { op: 'inside', low: '', high: 'x' }))).toEqual([
      { pointer: '/condition/low', messageKey: 'alerts.number.required' },
      { pointer: '/condition/high', messageKey: 'alerts.number.invalid' },
    ]);
    expect(
      specFromDraft(cond('change', { op: 'increase', by: '10', byMode: 'percent', over: '15m' }))
        .condition,
    ).toEqual({ type: 'change', ref: 'C', op: 'increase', by: 10, byMode: 'percent', over: '15m' });
    expect(checkDraft(cond('change', { op: 'decrease', by: '' }))).toEqual([
      { pointer: '/condition/by', messageKey: 'alerts.number.required' },
    ]);
    const nd = specFromDraft(cond('noData', { over: '10m', value: '' }));
    expect(nd.condition).toEqual({ type: 'noData', ref: 'C', over: '10m' });
    expect(nd.kind).toBe('absence');
    expect(specFromDraft(cond('threshold', { op: 'below' })).kind).toBe('threshold');
  });
});

describe('Explore prefill (#528 §3.5)', () => {
  it('carries the query, the rate and the filters', () => {
    const d = draftFromExplore(emptyDraft('demo', 'demo', ''), {
      lang: 'logql',
      query: 'sum(count_over_time({app="x"}[1m]))',
      rate: 'off',
      filters: [{ label: 'job', value: 'checkout' }],
    });
    expect(d.lang).toBe('logql');
    expect(d.queries).toEqual([
      { ref: 'A', kind: 'query', text: 'sum(count_over_time({app="x"}[1m]))', rate: 'off' },
    ]);
    expect(d.keep.filters).toEqual([{ label: 'job', value: 'checkout' }]);
    expect(d.condition.ref).toBe('A');
  });
});

describe('SLO burn draft (#684 §3.4, ALR-100)', () => {
  const burnSpec = (
    JSON.parse(readFileSync(join(FIXTURES, 'slo-burn.json'), 'utf8')) as {
      valid: { spec: AlertRuleSpec }[];
    }
  ).valid[0]?.spec as AlertRuleSpec;

  it('draft round trip', () => {
    expect(burnSpec.condition.windows).toHaveLength(2);
    const d = draftFromSpec(burnSpec);
    expect(d.condition.type).toBe('sloBurn');
    expect(d.condition.objective).toBe('99.9');
    expect(d.condition.windows).toEqual([
      { long: '1h', short: '5m', factor: '14.4' },
      { long: '6h', short: '30m', factor: '6' },
    ]);
    expect(checkDraft(d)).toEqual([]);
    expect(specFromDraft(d)).toEqual(burnSpec);

    const threshold: RuleDraft = {
      ...d,
      condition: { ...d.condition, type: 'threshold', op: 'above', value: '0.02' },
    };
    const ts = specFromDraft(threshold);
    expect(ts.kind).toBe('threshold');
    expect(ts.condition).not.toHaveProperty('objective');
    expect(ts.condition).not.toHaveProperty('windows');
    expect(threshold.condition.windows).toEqual(d.condition.windows);

    const back: RuleDraft = {
      ...threshold,
      condition: { ...threshold.condition, type: 'sloBurn' },
    };
    expect(specFromDraft(back)).toEqual(burnSpec);
  });

  it('checks the burn numbers', () => {
    const d = draftFromSpec(burnSpec);
    const bad: RuleDraft = {
      ...d,
      condition: {
        ...d.condition,
        objective: '',
        windows: [{ long: '1h', short: '5m', factor: 'x' }],
      },
    };
    expect(checkDraft(bad)).toEqual([
      { pointer: '/condition/objective', messageKey: 'alerts.number.required' },
      { pointer: '/condition/windows/0/factor', messageKey: 'alerts.number.invalid' },
    ]);
  });
});
