/** The shared re-sync cases (`wire/fixtures`) as rules and boards, for the tests that run them. */
import type { AlertRuleSpec, RuleQuery } from '../alerts/spec';
import type { BoardSpec, BoardVariable, FieldError, LinkDrift } from './types';

export interface Case {
  readonly name: string;
  readonly rule: Pick<AlertRuleSpec, 'queries' | 'vars' | 'varAll'> & {
    readonly fanOut?: { readonly variable: string; readonly label: string };
    /** The ref of its condition. */
    readonly condition: string;
  };
  readonly refs: readonly string[];
  readonly variables: readonly {
    readonly name: string;
    readonly all?: string;
    readonly listed?: boolean;
    readonly typed?: boolean;
  }[];
  readonly panel: readonly (RuleQuery & { readonly dataInterval?: string })[];
  /** null: not refused, as Go writes it. */
  readonly refused: readonly FieldError[] | null;
  readonly notes: readonly unknown[];
  readonly drift: Pick<LinkDrift, 'boardVars' | 'refs'>;
  readonly after: readonly RuleQuery[];
}

export const specOf = (c: Case, board: string): AlertRuleSpec =>
  ({
    title: 'case',
    ownerTeam: 'payments',
    kind: 'threshold',
    interval: '1m',
    for: '5m',
    severity: 'SEV2',
    ...c.rule,
    condition: { type: 'threshold', ref: c.rule.condition, op: 'above', value: 1 },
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

export function boardOf(c: Case): BoardSpec {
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
