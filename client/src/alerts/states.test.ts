/** The panel badge (ALR-091, #526 §4.3): worst state, count, health and the drift mark. */
import { describe, expect, it } from 'vitest';
import { panelRule } from '../test/overlayFixtures';
import { orderRules, panelBadge, ruleStateText } from './states';

describe('panel badge', () => {
  it('reads the ALR-091 acceptance badges', () => {
    const firing = panelRule({ uid: 'r-1', state: 'firing', severity: 'SEV2' });
    const normal = panelRule({ uid: 'r-2', state: 'normal', severity: 'SEV1' });
    const b = panelBadge([firing, normal]);
    expect(b?.text).toBe('● Firing 2');
    expect(b?.health).toBe('degraded');
    expect(b?.filled).toBe(true);
    expect(b?.label).toBe('Alerts: Firing, 2 rules');

    const silenced = panelBadge([panelRule({ uid: 'r-1', state: 'silenced' }), normal]);
    expect(silenced?.text).toBe('● 🔇 Firing·Silenced 2');
    expect(silenced?.health).toBe('muted');
    expect(silenced?.filled).toBe(true);

    const one = panelBadge([panelRule({ state: 'normal' })]);
    expect(one?.text).toBe('○ Normal');
    expect(one?.health).toBe('muted');
    expect(one?.filled).toBe(false);
    expect(one?.label).toBe('Alerts: Normal, 1 rule');
    expect(panelBadge([])).toBeNull();

    const since = Date.UTC(2027, 0, 1);
    const stopped = panelBadge([panelRule({ state: 'firing', dataStopped: { count: 1, since } })]);
    expect(stopped?.text).toBe('● Firing ⊘');
    expect(stopped?.label).toBe('Alerts: Firing, 1 rule, data stopped');
  });

  it('takes the worst firing severity, unknown for error and no data, ≠ when drifted', () => {
    const sev = (s: 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4', uid: string) =>
      panelRule({ uid, state: 'firing', severity: s });
    expect(panelBadge([sev('SEV4', 'a'), sev('SEV1', 'b')])?.health).toBe('failing');
    expect(panelBadge([sev('SEV4', 'a')])?.health).toBe('watch');
    expect(panelBadge([sev('SEV3', 'a')])?.health).toBe('degraded');
    expect(panelBadge([panelRule({ state: 'error' })])?.health).toBe('unknown');
    expect(panelBadge([panelRule({ state: 'nodata' })])?.text).toBe('⊘ NoData');
    expect(panelBadge([panelRule({ state: 'nodata' })])?.health).toBe('unknown');
    expect(panelBadge([panelRule({ state: 'paused' })])?.text).toBe('⏸ Paused');
    const drifted = panelRule({
      panels: [{ panel: 'p-1', refs: ['A'], link: { state: 'drifted', drift: 'panel' } }],
    });
    const d = panelBadge([drifted]);
    expect(d?.drifted).toBe(true);
    expect(d?.label).toBe('Alerts: Normal, 1 rule, query changed');
  });

  it('orders by state, severity, title and uid; precedence of ALR-091', () => {
    const rs = [
      panelRule({ uid: 'e', state: 'normal', severity: 'SEV1', title: 'a' }),
      panelRule({ uid: 'd', state: 'maintenance', severity: 'SEV1', title: 'a' }),
      panelRule({ uid: 'c', state: 'firing', severity: 'SEV3', title: 'a' }),
      panelRule({ uid: 'b', state: 'firing', severity: 'SEV1', title: 'z' }),
      panelRule({ uid: 'a', state: 'firing', severity: 'SEV1', title: 'z' }),
      panelRule({ uid: 'f', state: 'error', severity: 'SEV4', title: 'a' }),
      panelRule({ uid: 'g', state: 'pending', severity: 'SEV4', title: 'a' }),
      panelRule({ uid: 'h', state: 'silenced', severity: 'SEV4', title: 'a' }),
      panelRule({ uid: 'i', state: 'nodata', severity: 'SEV4', title: 'a' }),
      panelRule({ uid: 'j', state: 'paused', severity: 'SEV4', title: 'a' }),
    ];
    expect(orderRules(rs).map((r) => r.rule.uid)).toEqual([
      'a',
      'b',
      'c',
      'f',
      'i',
      'g',
      'h',
      'd',
      'j',
      'e',
    ]);
    expect(ruleStateText('maintenance')).toEqual({ glyph: '🛠', name: 'In maintenance' });
    expect(ruleStateText('pending')).toEqual({ glyph: '◔', name: 'Pending' });
    expect(ruleStateText('error')).toEqual({ glyph: '✖', name: 'Error' });
  });
});
