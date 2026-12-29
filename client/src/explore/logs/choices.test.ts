// unit:log-page states: what is offered when a query can't be answered as it stands.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/types';
import {
  closed,
  knownLabels,
  knownOf,
  lastFilter,
  placeLabel,
  refusedFor,
  withoutField,
} from './choices';

describe('unit:log-page choices', () => {
  it('chooses a label that the query leaves open', () => {
    const labels = ['app', 'level', 'namespace', 'service_name', 'zone'];
    expect(placeLabel(labels, '')).toBe('service_name');
    expect(placeLabel(labels, '{service_name=~".+"}')).toBe('service_name');
    expect(placeLabel(labels, '{service_name=~"a|b"}')).toBe('service_name');
    expect(placeLabel(labels, '{service_name="a"}')).toBe('app');
    expect(placeLabel(['level', 'zone'], '')).toBe('zone');
    expect(placeLabel(['level'], '')).toBeNull();
  });

  it('knows a refusal that a shorter time doesn’t help', () => {
    const broad = (message: string, reason?: string) =>
      refusedFor(
        new ApiError(
          'tooBroad',
          message,
          reason === undefined ? {} : { detail: { hint: { reason } } },
        ),
      );
    expect(broad('x', 'too_many_streams')).toBe('streams');
    expect(broad('query too broad: resolved 100001 streams, exceeding the cap')).toBe('streams');
    expect(broad('the log lines are too large', 'lines_too_large')).toBe('size');
    expect(refusedFor(new ApiError('timeout', 'x'))).toBe('size');
    expect(refusedFor(new ApiError('queryInvalid', 'streams'))).toBeNull();
    expect(refusedFor(new Error('x'))).toBeNull();
  });

  it('finds the last filter that can go', () => {
    const last = (q: string) => {
      const r = lastFilter(q);
      return r && [r.chip.words, r.without];
    };
    expect(last('{app="x"} |= "a" | json | status="500"')).toEqual([
      'status is 500',
      '{app="x"} |= "a" | json',
    ]);
    expect(last('{app="x", pod="p"} | json')).toEqual(['pod is p', '{app="x"} | json']);
    expect(last('{app="x"}')).toBeNull();
    expect(last('sum(rate({app="x"}[5m]))')).toBeNull();
  });

  it('leaves out what is asked of one field', () => {
    const level = { name: 'l', source: 'metadata', parsers: [] } as const;
    expect(withoutField('{app="x"} | l="error" |= "y"', level)).toBe('{app="x"} |= "y"');
    // The only label has to stay.
    const app = { name: 'app', source: 'label', parsers: [] } as const;
    expect(withoutField('{app="x"}', app)).toBe('{app="x"}');
  });

  it('closes a selector', () => {
    expect(closed('{app="x"')).toBe('{app="x"}');
    expect(closed('{app="x" |= "y"')).toBe('{app="x"} |= "y"');
    expect(closed('{app="x"}')).toBeNull();
    expect(closed('{app="x')).toBeNull();
    expect(closed('timeout')).toBeNull();
  });

  it('knows the level only from the server', () => {
    expect(knownLabels(['app', 'level', 'detected_level']).fields.map((f) => f.name)).toEqual([
      'app',
    ]);
    expect(knownLabels(['app'])).not.toHaveProperty('level');
    const sample = { lines: 1, exact: true, reads: 1, missed: 0, partial: 0 };
    const answer = { sample, level: null, fields: [], moreFields: false };
    expect(knownOf(answer)).toEqual({ fields: [], complete: true });
    expect(knownOf({ ...answer, moreFields: true }).complete).toBe(false);
  });
});
