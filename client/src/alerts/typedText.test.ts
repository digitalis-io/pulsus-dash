/** unit:text-variable (#888; ALR-098, T16-034): a rule made on a panel with a text says which text it watches. */
import { describe, expect, it } from 'vitest';
import type { BoardVariable, DataPanelSpec } from '../api/types';
import { resolveVariables } from '../boards/resolveVariables';
import { ruleVarsOf } from './fromPanel';
import { checkRuleSpec } from './spec';
import { boundRows, typedSentence, typedTexts } from './typedText';

const LABELS = new Map([
  ['q', 'Search'],
  ['re', 're'],
]);
const DEFS: BoardVariable[] = [
  { name: 'q', label: 'Search', kind: 'text' },
  { name: 're', label: '', kind: 'text', pattern: true },
  { name: 'dc', label: '', kind: 'constant', values: ['eu'] },
];
const panel = (text: string, more: Partial<DataPanelSpec> = {}): DataPanelSpec => ({
  id: 'p-1',
  title: 'Errors for $q',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  query: { lang: 'logql', text },
  vis: { kind: 'line' },
  ...more,
});
const BOTH = panel('sum(rate({app="a",dc="$dc"} |= "$q" |~ "$re" [5m]))');
const RULE = {
  title: 'Errors',
  ownerTeam: 'web',
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'logql', text: BOTH.query?.text ?? '' }],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
  interval: '1m',
  for: '0',
  severity: 'SEV2',
};
const states = (address: Record<string, string>) =>
  resolveVariables(DEFS, new Map(Object.entries(address).map(([k, v]) => [k, [v]])), new Map());

/** The sentences, and the rule's rows, for what is typed. */
function made(address: Record<string, string>, p = BOTH) {
  const s = states(address);
  const values = new Map([...s].flatMap(([n, x]) => (x.kind === 'ready' ? [[n, x.value]] : [])));
  const keep = ruleVarsOf([p.query?.text ?? ''], values);
  return {
    keep,
    said: typedTexts(p, s, LABELS).map(typedSentence),
    rows: boundRows(keep).map((r) => r.text),
  };
}

describe('a rule on a text', () => {
  it('takes every text that the field takes, in any script', () => {
    for (const c of ['é', '時', '😀', '\\'])
      for (const n of [200, 201]) {
        const { keep } = made({ q: c.repeat(n), re: '' });
        // The field and the address hold 200 characters: a longer text is not one.
        expect(keep.vars?.['q']).toEqual([n === 200 ? c.repeat(200) : '']);
        expect(checkRuleSpec({ ...RULE, ...keep })).toEqual([]);
      }
  });

  it('binds the text of that moment and says so', () => {
    expect(made({ q: 'timeout', re: 'a|b' })).toEqual({
      keep: { vars: { dc: ['eu'], q: ['timeout'], re: [] }, varAll: { re: '(?:a|b)' } },
      said: [
        'Search: watches the text “timeout”. What is typed later isn’t watched.',
        're: watches the pattern “a|b”. What is typed later isn’t watched.',
      ],
      rows: ['dc = “eu”', 'q = “timeout”', 're matches “a|b”'],
    });
  });

  it('an empty text', () => {
    expect(made({})).toEqual({
      keep: { vars: { dc: ['eu'], q: [''], re: [] }, varAll: { re: '(?:)' } },
      said: [
        'Search: watches with an empty text. What is typed later isn’t watched.',
        're: watches with an empty text. What is typed later isn’t watched.',
      ],
      rows: ['dc = “eu”', 'q = empty text', 're = empty text'],
    });
  });

  it('a typed .+ is a text, not every value', () => {
    expect(made({ re: '.+' }).rows.at(-1)).toBe('re matches “.+”');
    const rows = (keep: object) => boundRows(keep).map((r) => r.text);
    expect(rows({ vars: { v: [] }, varAll: { v: '.+' } })).toEqual(['v = every value']);
    expect(rows({ vars: { v: [] }, varAll: { v: '.*' } })).toEqual(['v = every value']);
    expect(rows({ vars: { v: [] }, varAll: { v: 'a.*' } })).toEqual(['v matches “a.*”']);
  });

  it('several values, none, and a fan-out', () => {
    const rows = (keep: object) => boundRows(keep).map((r) => r.text);
    expect(rows({ vars: { v: ['a', 'b'] } })).toEqual(['v = “a”, “b”']);
    expect(rows({ vars: { v: [] } })).toEqual(['v = no value']);
    expect(rows({ vars: { v: [] }, fanOut: { variable: 'v', values: ['a'] } })).toEqual([
      'v = one alert per value',
    ]);
  });

  it('only the texts of the panel’s queries; a text can’t pass for other words', () => {
    expect(made({ q: 'x' }, panel('{app="a"}')).said).toEqual([]);
    expect(made({ q: 'a\u202Eb' }).rows).toContain('q = “a b”');
  });
});
