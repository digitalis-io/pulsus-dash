/**
 * The app's capabilities (T25-015; plan #216 Part 2a): what they gate is off until it ships.
 * Alerting is on (#527): the Inspector's Create alert opens an alert where its surface gives it
 * one. The Inspector's environment and the Board list's ranking caption (T24-023) read them.
 */
export const CAPABILITIES: Readonly<Record<'investigations' | 'alerting' | 'ai', boolean>> =
  Object.freeze({ investigations: false, alerting: true, ai: false });
