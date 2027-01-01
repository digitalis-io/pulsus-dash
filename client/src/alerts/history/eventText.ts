/** What the list and the page say of an alert event (#792 §4), from its data alone. */
import type { AlertEvent, AlertEventDetail, AlertRuleOverlay } from '../../api/types';
import type { State } from '../../theme/stateEncoding';
import type { PanelRule } from '../boardAlerts';
import type { Message } from './eventMessages';
import { overlayCondition, ruleChip } from '../ruleChip';
import { severityHealth, STATE_GLYPH } from '../stateMarks';
import { th, type HistoryMessageId } from './t';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Until so long after its end people can still be told of an alert. */
export const TOLD_LATE_MS = 10 * MIN;

/** `45 s`, `19 min`, `2 h 5 min`, `3 d 4 h`. */
export function lasted(ms: number): string {
  if (ms < MIN) return `${String(Math.max(0, Math.floor(ms / 1000)))} s`;
  const two = (a: number, au: string, b: number, bu: string): string =>
    `${String(a)} ${au}${b === 0 ? '' : ` ${String(b)} ${bu}`}`;
  if (ms < HOUR) return `${String(Math.floor(ms / MIN))} min`;
  if (ms < DAY) return two(Math.floor(ms / HOUR), 'h', Math.floor((ms % HOUR) / MIN), 'min');
  return two(Math.floor(ms / DAY), 'd', Math.floor((ms % DAY) / HOUR), 'h');
}

/** The health of an event's mark: its severity's while it fires, Unknown for no data and errors. */
export const healthOf = (e: AlertEvent): State =>
  e.state === 'firing' ? severityHealth(e.severity) : 'unknown';

/** Whether it ended by itself: nothing else is called resolved. */
export const recovered = (e: AlertEvent): boolean =>
  e.state === 'firing' && e.endedBy === 'resolved';

/** What ended it. A firing alert becomes normal at once only when its data was gone too long (T16-003). */
export const endText = (e: AlertEvent, by: NonNullable<AlertEvent['endedBy']>): string =>
  th(e.state === 'firing' && by === 'normal' ? 'history.end.gone' : `history.end.${by}`);

/** The event's state in a word: what it is, or what ended a firing one. */
export function stateWord(e: AlertEvent): { readonly glyph: string | null; readonly text: string } {
  const own = { glyph: STATE_GLYPH[e.state], text: th(`history.state.${e.state}`) };
  if (e.end === undefined || e.state !== 'firing' || e.endedBy === undefined) return own;
  return { glyph: recovered(e) ? '✓' : null, text: endText(e, e.endedBy) };
}

/** What cut no data or an error short: they have no recovery to claim, but a pause or a deletion is named. */
export const cutBy = (e: AlertEvent): string | null =>
  e.state !== 'firing' && (e.endedBy === 'paused' || e.endedBy === 'ruleDeleted')
    ? th(`history.end.${e.endedBy}`)
    : null;

/** `Alerts when > 75 for 5m`. */
export function conditionText(e: AlertEventDetail, fmt: (v: number) => string): string | null {
  if (e.condition === undefined) return null;
  const head = `⚠ ${e.severity} `;
  const condition = ruleChip(overlayCondition(e.condition), e.severity, '0', fmt).slice(
    head.length,
  );
  const wait = e.for ?? '0';
  return /^0[a-z]*$/.test(wait)
    ? th('event.condition', { condition })
    : th('event.condition.for', { condition, for: wait });
}

/** The runbook as a link: a web address that the redaction left as it was. */
export function runbookLink(e: AlertEventDetail): string | null {
  if (e.runbookUrl === undefined || e.runbookRedacted === true) return null;
  return /^https?:\/\/[^\s]+$/i.test(e.runbookUrl) ? e.runbookUrl : null;
}

type LogRow = AlertEventDetail['log'][number];
const FLAGS = ['acked', 'silenced', 'maintenance', 'flapping', 'stale'] as const;

/** What a row of the run says, or null when only its data changed. */
export function logText(e: AlertEventDetail, r: LogRow): string | null {
  if (r.kind === 'state') {
    if (r.at === e.end && e.endedBy !== undefined) return endText(e, e.endedBy);
    if (r.to === 'pending') return th('event.log.pending');
    return r.to === e.state ? th(`history.state.${e.state}`) : null;
  }
  const said = FLAGS.flatMap((f): string[] => {
    const [was, is] = [r.flagsBefore.includes(f), r.flagsAfter.includes(f)];
    if (was === is) return [];
    return [th(is ? `event.log.${f}` : (`event.log.un${f}` as HistoryMessageId))];
  });
  return said.length === 0 ? null : said.join(', ');
}

/**
 * What became of a message; only one that is known to have failed gets a cross. `unread`: it was being sent
 * and has not been read again since.
 */
export function outcomeOf(
  m: Message,
  unread = false,
): {
  readonly text: string;
  readonly glyph: '✓' | '✖' | null;
  readonly health: State | null;
} {
  if (m.outcome !== 'delivered' && m.mayHaveArrived === true) {
    return { text: th('event.outcome.unknown'), glyph: null, health: null };
  }
  switch (m.outcome) {
    case 'delivered':
      return { text: th('event.outcome.delivered'), glyph: '✓', health: 'ok' };
    case 'failed':
      return { text: th('event.outcome.failed'), glyph: '✖', health: 'failing' };
    case 'retrying':
      if (m.waitsFor !== undefined || unread) {
        const text = th(m.waitsFor === undefined ? 'event.outcome.unread' : 'event.outcome.waits');
        return { text, glyph: null, health: null };
      }
      return { text: th('event.outcome.retrying'), glyph: null, health: 'watch' };
    case 'expired':
      return { text: th(`event.outcome.${m.skipped ?? 'expired'}`), glyph: null, health: null };
  }
}

/** What the event's chart draws beside its series: this event alone, as a board draws its rule. */
export function overlayOf(e: AlertEventDetail): PanelRule {
  const pending = e.log.findLast((r) => r.kind === 'state' && r.to === 'pending' && r.at < e.start);
  const onset =
    e.state === 'firing' && !e.startsBefore ? [{ at: e.start, kind: 'onset' as const }] : [];
  const over =
    recovered(e) && e.end !== undefined ? [{ at: e.end, kind: 'resolved' as const }] : [];
  const rule: AlertRuleOverlay = {
    uid: e.rule.uid,
    title: e.rule.title,
    kind: '',
    for: e.for ?? '0',
    severity: e.severity as AlertRuleOverlay['severity'],
    paused: false,
    condition: e.condition ?? {},
    queryRefs: [],
    panels: [],
    state: e.state,
    counts: { total: 0, firing: 0, pending: 0, nodata: 0, error: 0, silenced: 0, maintenance: 0 },
    problem: 'exact',
    problemKeys: [e.seriesKey],
    spans: [
      ...(pending === undefined
        ? []
        : [{ from: pending.at, to: e.start, clipped: false, state: 'pending' as const }]),
      {
        from: e.start,
        // Nothing is known of it after the last evaluation, once those have stopped.
        to: e.end ?? (e.stale ? (e.lastEvalAt ?? null) : null),
        clipped: e.startsBefore,
        state: e.state,
      },
    ],
    steps: e.state === 'firing' ? [{ at: e.start, n: 1 }] : [],
    marks: [...onset, ...over],
    truncated: false,
  };
  return { rule, panel: { panel: '', refs: [], link: { state: 'inSync' } } };
}
