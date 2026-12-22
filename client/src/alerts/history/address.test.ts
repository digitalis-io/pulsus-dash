import { describe, expect, it } from 'vitest';
import { alertEvent } from '../../api/stub/events';
import { eventWindow, ruleOf } from './address';

const at = (iso: string): number => Date.parse(iso);
const NOW = at('2026-12-22T13:00:00Z');

describe("an event's range (#792 §3.5)", () => {
  it('leaves a quarter of its length on both sides, at least 10 min and at most a day', () => {
    const range = (start: string, end: string) =>
      eventWindow({ start: at(start), end: at(end) }, NOW);
    expect(range('2026-12-22T08:00:20Z', '2026-12-22T08:05:00Z')).toEqual({
      from: '2026-12-22T07:50:00.000Z',
      to: '2026-12-22T08:15:00.000Z',
    });
    expect(range('2026-12-22T02:00:00Z', '2026-12-22T06:00:00Z')).toEqual({
      from: '2026-12-22T01:00:00.000Z',
      to: '2026-12-22T07:00:00.000Z',
    });
    expect(range('2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z')).toEqual({
      from: '2026-10-31T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
    });
  });

  it('ends now while it runs, and never after now', () => {
    expect(eventWindow({ start: at('2026-12-22T12:41:00Z') }, NOW)).toEqual({
      from: '2026-12-22T12:31:00.000Z',
      to: 'now',
    });
    expect(
      eventWindow({ start: at('2026-12-22T12:41:00Z'), end: at('2026-12-22T12:58:00Z') }, NOW).to,
    ).toBe('now');
  });
});

it('a deleted rule has no page', () => {
  expect(ruleOf('demo', alertEvent(NOW))).toBe('/t/demo/alerts/rules/checkout-p99');
  expect(
    ruleOf('demo', alertEvent(NOW, { rule: { uid: 'x', title: 'X', deleted: true } })),
  ).toBeNull();
});
