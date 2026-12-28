/** unit:all-listed (SRF-017, #888 A3f): where `.+` may stand for a list that is too long to send. */
import { describe, expect, it } from 'vitest';
import { wideInPanel } from './wideLoader';
import { wideUse } from './wideUses';

describe('unit:all-listed: the whole value of a =~ matcher', () => {
  it.each<['promql' | 'logql', string, boolean]>([
    ['promql', 'up{pod=~"$pod"}', true],
    [
      'promql',
      "sum by (pod) (rate(x{a='1', pod=~'${pod}'}[$__rate_interval])) / y{pod=~`$pod`}",
      true,
    ],
    ['promql', 'label_values(up{pod=~"$pod"}, c)', true],
    ['promql', 'up{pod="$pod"}', false],
    ['promql', 'up{pod!~"$pod"}', false],
    ['promql', 'up{pod!="$pod"}', false],
    ['promql', 'up{pod=~"$pod:9100"}', false],
    ['promql', 'up{pod=~"a|$pod"}', false],
    ['promql', 'up{pod=~"$pod"} unless up{pod!~"$pod"}', false],
    ['promql', 'label_replace(up, "a", "$pod", "b", "")', false],
    ['promql', 'up # $pod', false],
    ['promql', 'topk($pod, up)', false],
    ['logql', '{pod=~"$pod"} |= "x"', true],
    ['logql', 'label_values({pod=~"$pod"}, c)', true],
    ['logql', 'label_values({pod!~"$pod"}, c)', false],
    ['logql', '{pod!~"$pod"}', false],
    ['logql', '{a="1"} |~ "$pod"', false],
    ['logql', '{a="1"} | json | pod=~"$pod"', false],
    ['logql', '{pod=~"$pod"} |~ "$pod"', false],
    // No use of it at all.
    ['promql', 'up{pod=~"$pods"}', true],
  ])('%s %s: %s', (lang, text, whole) => {
    expect(wideUse(lang, text, 'pod')).toBe(whole);
  });

  it('every query of the panel counts, and a setting of its step never allows it', () => {
    const refs = [
      { lang: 'promql', text: 'a{pod=~"$pod"}' },
      { lang: 'promql', text: 'b' },
    ] as const;
    expect(wideInPanel(wideUse, refs, '', 'pod')).toBe(true);
    expect(wideInPanel(wideUse, refs, '$pod', 'pod')).toBe(false);
    const one = [...refs, { lang: 'promql', text: 'c{pod!~"$pod"}' } as const];
    expect(wideInPanel(wideUse, one, '', 'pod')).toBe(false);
  });
});
