// unit:log-page box (SRF-081, T09-019): what is done with each word, and what stays.
import { describe, expect, it } from 'vitest';
import type { KnownFields } from '../../editor/lang/logql/box';
import { editQuery } from '../../editor/lang/logql/edit';
import { knownLabels } from './choices';
import { insteadOfText, planBox } from './planBox';

const KNOWN: KnownFields = {
  complete: true,
  level: { field: 'detected_level', source: 'metadata', parsers: [] },
  fields: [
    { name: 'status', source: 'line', parsers: ['json'], type: 'int', lines: 9, values: [] },
    {
      name: 'detected_level',
      source: 'metadata',
      parsers: [],
      type: 'string',
      lines: 9,
      values: [],
    },
  ],
};

const plan = (
  text: string,
  known: KnownFields | null = KNOWN,
  labelsOnly = false,
  q = '{app="x"}',
) => {
  const p = planBox(text, known, labelsOnly);
  if (p.kind === 'query') return p.text;
  const r = editQuery(q, p.edits);
  return {
    q: r.ok ? r.text : r.reason,
    rest: p.rest,
    said: p.notices.map((n) => n.text),
    waits: p.waits,
  };
};

describe('unit:log-page box', () => {
  it('uses what it understands and empties itself', () => {
    expect(plan('timeout status:500 level:error')).toEqual({
      q: '{app="x"} |= "timeout" | json | status="500" | detected_level=~"(?i)error|err"',
      rest: '',
      said: [],
      waits: false,
    });
    expect(plan(' {app="y"} |= "z" ')).toBe('{app="y"} |= "z"');
  });

  it('keeps what it asks about, and says why', () => {
    expect(plan('slow statuscode:ok status:')).toEqual({
      q: '{app="x"} |= "slow"',
      rest: 'statuscode:ok status:',
      said: [
        'There is no field statuscode. Did you mean status?',
        'Which status? Write a value after the colon.',
      ],
      waits: false,
    });
    const p = planBox('statuscode:ok', KNOWN);
    expect(p.kind === 'edits' && p.notices[0]).toMatchObject({
      near: ['status'],
      name: 'statuscode',
    });
    expect(plan('http://x/y')).toMatchObject({ q: '{app="x"} |= "http://x/y"', rest: '' });
  });

  it('waits with fields that aren’t known yet, not with words', () => {
    expect(plan('slow status:500', null)).toEqual({
      q: '{app="x"} |= "slow"',
      rest: 'status:500',
      said: [],
      waits: true,
    });
  });

  it('before any query takes labels, and waits with all other names', () => {
    const labels = knownLabels(['app', 'pod', 'level']);
    expect(plan('app:shop slow status:500 level:error http://x', labels, true, '')).toEqual({
      q: '{app="shop"} |= "slow" |= "http://x"',
      rest: 'status:500 level:error',
      said: ['“http://x” is searched for as text: it is an address or a path.'],
      waits: true,
    });
    expect(plan('slow', labels, true, '')).toMatchObject({ q: 'needs-label', waits: false });
  });

  it('puts the near field in place of a search for the text, and leaves its other texts', () => {
    const p = planBox('-statuscode:500', KNOWN);
    const n = p.kind === 'edits' ? p.notices[0] : undefined;
    if (n === undefined) throw new Error('nothing said');
    const run = (q: string) => {
      const r = editQuery(q, insteadOfText(q, n, 'status', KNOWN) ?? []);
      return r.ok ? r.text : r.reason;
    };
    expect(run('{app="x"} != "statuscode:500" |= "a"')).toBe(
      '{app="x"} |= "a" | json | status!="500"',
    );
    // Somebody took it away meanwhile.
    expect(run('{app="x"}')).toBe('{app="x"} | json | status!="500"');
  });

  it('without lines leaves alone what may be a field', () => {
    const none: KnownFields = { ...knownLabels(['app', 'pod']), noLines: true };
    expect(plan('slow pod:p1 status:500 level:error http://x', none)).toEqual({
      q: '{app="x", pod="p1"} |= "slow" |= "http://x"',
      rest: 'status:500 level:error',
      said: [
        expect.stringContaining('whether status is a field'),
        expect.stringContaining('whether level is a field'),
        '“http://x” is searched for as text: it is an address or a path.',
      ],
      waits: false,
    });
  });
});
