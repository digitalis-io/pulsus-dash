import { describe, expect, it } from 'vitest';
import { outsideText, type OpenOutside } from './dataStopped';

const NOW = Date.UTC(2027, 0, 1, 16);
const since = Date.UTC(2027, 0, 1, 13, 20);
const CLOSED = 'stays open until it is fine again or somebody closes it.';

describe('what an alert has open outside that is over here (T16-003)', () => {
  it.each<[OpenOutside, string]>([
    [
      { count: 1, since, at: ['pagerduty'] },
      `Data stopped at 13:20. The incident at PagerDuty ${CLOSED}`,
    ],
    [{ count: 1, at: ['jira'] }, `Its data stopped. The ticket in Jira ${CLOSED}`],
    [
      { count: 1, since, at: ['incidentio', 'jira'] },
      `Data stopped at 13:20. What it opened at incident.io, Jira ${CLOSED}`,
    ],
    [
      { count: 2, since, at: ['pagerduty'] },
      'The data of 2 alerts stopped, the first at 13:20. What they opened at PagerDuty stays open until they are fine again or somebody closes it.',
    ],
  ])('%j', (o, want) => {
    expect(outsideText(o, NOW, 'UTC')).toBe(want);
  });
});
