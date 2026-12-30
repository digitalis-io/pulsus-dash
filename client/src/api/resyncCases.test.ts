/**
 * unit:alert-resync-cases (ALR-096, T16 §4.17): the cases that the server runs too (`TestResyncFixture`): what a
 * re-sync saves and what refuses it, in Compare and in the stub, and what Compare says besides. A case that Go answers
 * otherwise fails there, so Compare never refuses what the server saves, nor the other way round.
 */
import { describe, expect, it } from 'vitest';
import raw from '../../../wire/fixtures/json/alert-resync.json?raw';
import { resyncedSpec, resyncNotes, resyncRefusals } from '../alerts/links/resync';
import type { AlertRuleSpec, RuleQuery } from '../alerts/spec';
import { StubApi } from './StubApi';
import {
  ApiError,
  type BoardSpec,
  type BoardVariable,
  type FieldError,
  type LinkDrift,
} from './types';

interface Case {
  readonly name: string;
  readonly rule: Pick<AlertRuleSpec, 'queries' | 'vars' | 'varAll'> & {
    readonly fanOut?: { readonly variable: string; readonly label: string };
  };
  readonly refs: readonly string[];
  readonly variables: readonly {
    readonly name: string;
    readonly all?: string;
    readonly listed?: boolean;
    readonly typed?: boolean;
  }[];
  readonly panel: readonly (RuleQuery & { readonly dataInterval?: string })[];
  readonly refused: readonly FieldError[];
  readonly notes: readonly unknown[];
  readonly drift: Pick<LinkDrift, 'boardVars' | 'refs'>;
  readonly after: readonly RuleQuery[];
}
const CASES = JSON.parse(raw) as Case[];

const specOf = (c: Case, board: string): AlertRuleSpec =>
  ({
    title: 'case',
    ownerTeam: 'payments',
    kind: 'threshold',
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
    interval: '1m',
    for: '5m',
    severity: 'SEV2',
    ...c.rule,
    ...(c.rule.fanOut === undefined ? {} : { fanOut: { ...c.rule.fanOut, values: ['a'] } }),
    links: [
      {
        board,
        panel: 'p-1',
        refs: c.refs,
        origin: true,
        source: { boardVersion: 1, queryHash: `sha256:${'0'.repeat(64)}` },
      },
    ],
  }) as AlertRuleSpec;

const variable = (v: Case['variables'][number]): BoardVariable =>
  v.typed === true
    ? { name: v.name, label: v.name, kind: 'text', pattern: true }
    : {
        name: v.name,
        label: v.name,
        kind: 'custom',
        values: ['a', 'b'],
        multi: false,
        sort: 'none',
        includeAll: v.listed === true || v.all !== undefined,
        ...(v.listed === true ? { allMode: 'listed' } : {}),
        ...(v.all === undefined || v.all === '.*' ? {} : { allValue: v.all }),
      };

function boardOf(c: Case): BoardSpec {
  const [only] = c.panel;
  const query = only && Object.fromEntries(Object.entries(only).filter(([k]) => k !== 'ref'));
  return {
    title: 'Checkout',
    ...(c.variables.length === 0 ? {} : { variables: c.variables.map(variable) }),
    panels: [
      {
        id: 'p-1',
        title: 'p',
        grid: { x: 0, y: 0, w: 12, h: 8 },
        vis: { kind: 'line' },
        ...(c.panel.length === 1 ? { query } : { queries: c.panel }),
      },
    ],
    sections: [],
  } as unknown as BoardSpec;
}

describe('the re-sync cases', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('Compare: %s', (_, c) => {
    const spec = specOf(c, 'b-1');
    const drift = {
      ...c.drift,
      link: { board: 'b-1', panel: 'p-1', state: 'drifted' },
    } as LinkDrift;
    const after = resyncedSpec(spec, drift);
    expect(resyncRefusals(spec, after, drift)).toEqual(c.refused);
    expect(after.queries).toEqual(c.after);
    expect(resyncNotes(spec, after, drift)).toEqual(c.notes);
  });

  it.each(CASES.map((c) => [c.name, c] as const))('the stub: %s', async (_, c) => {
    const api = new StubApi();
    const b = await api.createBoard('demo', boardOf(c));
    const r = await api.createAlertRule(specOf(c, b.uid));
    const d = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
    expect({ boardVars: d.boardVars, refs: d.refs }).toEqual({
      boardVars: c.drift.boardVars,
      refs: c.drift.refs,
    });
    const out = await api
      .resyncAlertRuleLink(r.uid, r.etag, b.uid, 'p-1', {
        boardVersion: d.boardVersion ?? 0,
        panelHash: d.panelHash ?? '',
      })
      .then(
        (x) => x.rule.spec.queries,
        (e: unknown) => (e instanceof ApiError ? e.fields : e),
      );
    expect(out).toEqual(c.refused.length > 0 ? c.refused : c.after);
  });
});
