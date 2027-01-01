// unit:logql-everything (T09-030): the query for everything in a query without a place, and out again.
import { describe, expect, it } from 'vitest';
import { editQuery, type Edit } from './edit';
import { inEverything } from './everything';

const ALL = '{service=~".+", service!="edge"}';
const label = (name: string) => ({ name, source: 'label', parsers: [] }) as const;
const text: Edit = { do: 'text', values: ['x'] };
const is = (name: string, ...values: string[]): Edit => ({
  do: 'only',
  field: label(name),
  values,
});
const not = (name: string, ...values: string[]): Edit => ({
  do: 'not',
  field: label(name),
  values,
});
const edit = (q: string, e: Edit | readonly Edit[], everything: string | undefined = ALL) => {
  const r = editQuery(q, e, { everything });
  if (!r.ok) return r.reason;
  // What the editor does is the same.
  let made = q;
  for (const s of r.splices.toReversed())
    made = made.slice(0, s.from) + s.insert + made.slice(s.to);
  expect(made).toBe(r.text);
  return r.text;
};

describe('unit:logql-everything', () => {
  it.each([
    ['', text, `${ALL} |= "x"`],
    ['  ', text, `${ALL} |= "x"`],
    ['{}', text, `${ALL} |= "x"`],
    ['{ app="" } | json', text, `{service=~".+", service!="edge", app="" } |= "x" | json`],
    ['|= "y"', text, `${ALL} |= "y" |= "x"`],
    ['!= "y" | json', not('app', 'a'), '{service=~".+", service!="edge", app!="a"} != "y" | json'],
    [ALL, text, `${ALL} |= "x"`],
    ['{app="a"} |= "y"', is('app'), `${ALL} |= "y"`],
    ['{app="a"}', not('app', 'a'), '{service=~".+", service!="edge", app!="a"}'],
  ])('%s has a place after an edit', (q, e, want) => {
    expect(edit(q, e)).toBe(want);
  });

  it.each([
    [ALL, is('app', 'a'), '{app="a"}'],
    ['', is('app', 'a'), '{app="a"}'],
    [`${ALL} |= "y"`, [is('app', 'a', 'b'), text], '{app=~"a|b"} |= "y" |= "x"'],
    [ALL, is('service', 'edge'), '{service="edge"}'],
    // A place that is not the one set for the person stays.
    ['{env="p", service!="edge"}', is('app', 'a'), '{env="p", service!="edge", app="a"}'],
    // No value is no place.
    [ALL, is('app', ''), '{service=~".+", service!="edge", app=""}'],
    [ALL, not('app', 'a'), '{service=~".+", service!="edge", app!="a"}'],
  ])('%s: the first label of its own takes its place', (q, e, want) => {
    expect(edit(q, e)).toBe(want);
  });

  it('what is set for the person can’t be all taken away, and a text that isn’t finished stays', () => {
    expect(edit(ALL, { do: 'remove', at: { from: 1, to: 14 } })).toBe('needs-label');
    expect(edit('{', text)).toBe('unfinished');
    expect(edit('count them', text)).toBe('by-hand');
  });

  it('without a query for everything a label is asked for', () => {
    for (const q of ['', '{}', '|= "y"']) {
      const r = editQuery(q, text);
      expect(r.ok ? r.text : r.reason).toBe('needs-label');
    }
  });

  it('puts it into a whole text', () => {
    expect(inEverything('|= "y"', ALL)).toBe(`${ALL} |= "y"`);
    expect(inEverything('{}', ALL)).toBe(ALL);
    expect(inEverything('{app="a"}', ALL)).toBeNull();
    expect(inEverything('{', ALL)).toBeNull();
  });
});
