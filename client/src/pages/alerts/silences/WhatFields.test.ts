/** The order of the rules that a silence can name. */
import { expect, it } from 'vitest';
import { alertsFirst } from './WhatFields';

it('puts rules with an alert before those that only have no data', () => {
  const rule = (value: string, alerts: number | null) => ({ value, text: value, alerts });
  const order = alertsFirst([
    rule('a', 0),
    rule('b', null),
    rule('c', 2),
    rule('d', 0),
    rule('e', 1),
  ]);
  expect(order.map((r) => r.value)).toEqual(['c', 'e', 'a', 'b', 'd']);
});
