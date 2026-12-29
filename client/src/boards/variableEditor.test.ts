/**
 * `unit:variable-editor` (#300; SRF-017): the Edit-mode variable editor's pure steps. The problems
 * come from the client mirror of the spec rules (`checkVariables`), one key per field; a move that
 * would make a query use a later variable is refused; a kind change keeps only the keys the kind
 * takes; defaults are written with the `$` escape.
 */
import { describe, expect, it } from 'vitest';
import type { BoardVariable } from '../api/types';
import {
  decodeDefault,
  duplicateVariable,
  encodeDefault,
  linesOf,
  moveVariable,
  newVariable,
  variableProblems,
  withAllListed,
  withIncludeAll,
  withKind,
  withMulti,
} from './variableEditor';
import { MAX_VARIABLES } from './variablesSpec';

const NODE: BoardVariable = {
  name: 'node',
  label: 'Node',
  kind: 'query',
  query: { lang: 'promql', text: 'label_values(vars_uptime, instance)' },
  multi: true,
  includeAll: true,
  allValue: '.+',
  default: ['$__all'],
  sort: 'alphaAsc',
  refresh: 'timeChange',
};
const DISK: BoardVariable = {
  name: 'disk',
  label: 'Disk',
  kind: 'query',
  query: { lang: 'promql', text: 'label_values(disk{instance=~"$node"}, device)' },
  multi: false,
  includeAll: false,
  sort: 'none',
  refresh: 'load',
};
const ENV: BoardVariable = {
  name: 'env',
  label: 'Env',
  kind: 'custom',
  values: ['prod', 'dev'],
  multi: false,
  includeAll: false,
  sort: 'none',
};

describe('unit:variable-editor problems', () => {
  it('a valid list has none', () => {
    const p = variableProblems([NODE, DISK, ENV]);
    expect(p.list).toBeNull();
    expect(p.fields.map((m) => m.size)).toEqual([0, 0, 0]);
  });

  it('a later variable referenced by an earlier one: the order key under Query', () => {
    const p = variableProblems([DISK, NODE]);
    expect(p.fields[0]?.get('query')).toBe('board.variable.query.order');
    expect(p.fields[1]?.size).toBe(0);
  });

  it('a default not among a custom variable’s values: under Default', () => {
    const p = variableProblems([{ ...ENV, default: ['stage'] }]);
    expect(p.fields[0]?.get('default')).toBe('board.variable.default.invalid');
  });

  it('a missing required key is reported under its own field; a bad name under Name', () => {
    const rest: BoardVariable = { name: '1x', label: '', kind: 'custom', multi: false };
    const p = variableProblems([rest]);
    expect(p.fields[0]?.get('name')).toBe('board.variable.name.invalid');
    expect(p.fields[0]?.get('values')).toBe('board.variable.values.required');
    expect(p.fields[0]?.get('includeAll')).toBe('board.variable.includeAll.required');
    expect(p.fields[0]?.get('sort')).toBe('board.variable.sort.required');
  });

  it('a multi default over 65 536 bytes is too large; 201 entries are invalid', () => {
    const big = Array.from(
      { length: 200 },
      (_, i) => `${String(i).padStart(3, '0')}${'é'.repeat(196)}`,
    );
    expect(variableProblems([{ ...NODE, default: big }]).fields[0]?.get('default')).toBe(
      'board.variable.default.tooLarge',
    );
    const many = Array.from({ length: 201 }, (_, i) => `v${String(i)}`);
    expect(variableProblems([{ ...NODE, default: many }]).fields[0]?.get('default')).toBe(
      'board.variable.default.invalid',
    );
  });

  it('more than 32 variables is a list problem', () => {
    const vs = Array.from({ length: MAX_VARIABLES + 1 }, (_, i) => ({
      ...ENV,
      name: `v${String(i)}`,
    }));
    expect(variableProblems(vs).list).toBe('board.variables.tooMany');
  });
});

describe('unit:variable-editor steps', () => {
  it('newVariable: the first free varN, a query variable with every required key', () => {
    const v = newVariable([{ ...ENV, name: 'var1' }]);
    expect(v.name).toBe('var2');
    expect(v.kind).toBe('query');
    expect(variableProblems([v]).fields[0]?.get('query')).toBe('board.variable.query.invalid');
    expect([...(variableProblems([v]).fields[0]?.keys() ?? [])]).toEqual(['query']);
  });

  it('duplicateVariable: a copy with a free name after the original', () => {
    const vs = duplicateVariable([NODE, ENV], 0);
    expect(vs.map((v) => v.name)).toEqual(['node', 'node_copy', 'env']);
    expect(vs[1]?.label).toBe('Node (copy)');
    expect(duplicateVariable(vs, 0).map((v) => v.name)).toEqual([
      'node',
      'node_copy2',
      'node_copy',
      'env',
    ]);
  });

  it('moveVariable: a move that keeps the order rule is taken', () => {
    const r = moveVariable([NODE, DISK, ENV], 2, 0);
    expect('variables' in r && r.variables.map((v) => v.name)).toEqual(['env', 'node', 'disk']);
  });

  it('moveVariable: a dependency moved after its user is refused, naming the user', () => {
    expect(moveVariable([NODE, DISK], 0, 1)).toEqual({ refused: 'disk' });
    expect(moveVariable([NODE, DISK], 1, 0)).toEqual({ refused: 'disk' });
  });

  it('withKind keeps only the keys the kind takes', () => {
    const c = withKind(NODE, 'custom');
    expect(c).not.toHaveProperty('query');
    expect(c).not.toHaveProperty('refresh');
    expect(c.multi).toBe(true);
    expect(c.values).toEqual([]);
    const k = withKind(ENV, 'constant');
    expect(Object.keys(k).sort()).toEqual(['kind', 'label', 'name', 'values']);
    expect(k.values).toEqual(['prod']);
    const q = withKind(ENV, 'query');
    expect(q.query).toEqual({ lang: 'promql', text: '' });
    expect(q.refresh).toBe('load');
    expect(q).not.toHaveProperty('values');
  });

  it('withIncludeAll off drops the All value and All from the default; withMulti off keeps one', () => {
    const off = withIncludeAll(NODE, false);
    expect(off.includeAll).toBe(false);
    expect(off).not.toHaveProperty('allValue');
    expect(off).not.toHaveProperty('default');
    const one = withMulti({ ...NODE, default: ['a', 'b'] }, false);
    expect(one.multi).toBe(false);
    expect(one.default).toEqual(['a']);
  });

  it('withAllListed: the values in the list have no pattern of their own (#888 A3f)', () => {
    const on = withAllListed(NODE, true);
    expect(on.allMode).toBe('listed');
    expect(on).not.toHaveProperty('allValue');
    expect(variableProblems([on]).fields[0]?.size).toBe(0);
    expect(withAllListed(on, false)).not.toHaveProperty('allMode');
    expect(withIncludeAll(on, false)).not.toHaveProperty('allMode');
    expect(withKind(on, 'custom').allMode).toBe('listed');
    expect(withKind(on, 'constant')).not.toHaveProperty('allMode');
  });

  it('a text keeps the first value as its text, and a list doesn’t keep the text', () => {
    const typed = withKind({ ...NODE, default: ['a', 'b'] }, 'text');
    expect(typed).toEqual({ name: 'node', label: 'Node', kind: 'text', default: ['a'] });
    expect(withKind(NODE, 'text')).toEqual({ name: 'node', label: 'Node', kind: 'text' });
    for (const kind of ['query', 'custom', 'constant'] as const) {
      const back = withKind({ ...typed, pattern: true }, kind);
      expect(back).not.toHaveProperty('default');
      expect(back).not.toHaveProperty('pattern');
    }
    expect(variableProblems([typed]).fields[0]?.size).toBe(0);
  });

  it('defaults use the $ escape: $__all is All, a literal $x is stored $$x', () => {
    expect(encodeDefault({ all: true, values: [] })).toEqual(['$__all']);
    expect(encodeDefault({ all: false, values: ['$x', 'y'] })).toEqual(['$$x', 'y']);
    expect(encodeDefault({ all: false, values: [] })).toBeUndefined();
    expect(decodeDefault({ ...NODE, default: ['$$x', 'y'] })).toEqual({
      all: false,
      values: ['$x', 'y'],
    });
    expect(decodeDefault(NODE)).toEqual({ all: true, values: [] });
    // The escaped literal `$__all` is a value, not All.
    expect(decodeDefault({ ...NODE, default: ['$$__all'] })).toEqual({
      all: false,
      values: ['$__all'],
    });
  });

  it('linesOf: one entry per non-empty line', () => {
    expect(linesOf('a\n\nb\n')).toEqual(['a', 'b']);
    expect(linesOf('')).toEqual([]);
  });
});
