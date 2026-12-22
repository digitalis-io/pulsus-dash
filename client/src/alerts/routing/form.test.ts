/** What a route's form writes (#764 §4.1). */
import { describe, expect, it } from 'vitest';
import type { PolicyTree } from '../../api/types';
import { aboveOf, formOf, membersOf, newForm, type Group } from './form';

/** The JSON a form writes. */
const json = (over: Partial<ReturnType<typeof newForm>>, root = false): unknown =>
  JSON.parse(JSON.stringify(membersOf({ ...formOf({}), ...over }, root)));

describe('the route form (#764 §4.1)', () => {
  it('writes each grouping as the server reads it', () => {
    const groups: [Group, unknown][] = [
      ['same', undefined],
      ['incident', ['@incident']],
      ['rule', ['pulsus_rule_uid']],
      ['labels', ['service', 'cluster']],
      ['point', []],
      ['alert', ['...']],
    ];
    for (const [group, groupBy] of groups) {
      const written = json({ group, labels: 'service,  cluster ,' }) as { groupBy?: unknown };
      expect(written.groupBy, group).toEqual(groupBy);
      expect(formOf(groupBy === undefined ? {} : { groupBy: groupBy as string[] }).group).toBe(
        group,
      );
    }
    expect(formOf({ groupBy: ['service', 'cluster'] }).labels).toBe('service, cluster');
  });

  it('leaves an empty name and timing out, and keeps what was typed', () => {
    expect(json({})).toEqual({ matchers: [], continue: false });
    expect(
      json({ name: 'pay', groupWait: ' 1h30m ', continue: true, receiver: 'ops' }),
    ).toMatchObject({ name: 'pay', groupWait: '1h30m', continue: true, receiver: 'ops' });
  });

  it('never turns “these labels” without a label into one message per contact point', () => {
    expect(json({ group: 'labels', labels: ' , ' })).toMatchObject({ groupBy: [''] });
  });

  it('starts a new route with one message per incident', () => {
    expect(json(newForm())).toEqual({
      matchers: [{ name: '', op: '=', value: '' }],
      continue: false,
      groupBy: ['@incident'],
    });
  });

  it('writes the root without labels: the default contact point is no receiver', () => {
    expect(json({ receiver: null }, true)).toEqual({});
    expect(json({ receiver: 'ops', name: 'x', continue: true }, true)).toEqual({ receiver: 'ops' });
  });

  it('knows the settings above a route', () => {
    const t: PolicyTree = {
      groupWait: '20s',
      routes: [{ receiver: 'a', groupBy: [], routes: [{ ownerOfOrigin: true }] }],
    };
    expect(aboveOf(t, [])).toMatchObject({
      receiver: null,
      groupBy: ['alertname'],
      groupWait: '10s',
    });
    expect(aboveOf(t, [0, 0])).toMatchObject({
      receiver: 'a',
      groupBy: [],
      groupWait: '20s',
      repeatInterval: '4h',
      ownerOfOrigin: false,
    });
  });
});
