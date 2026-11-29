/**
 * A state timeline segment in the Inspector (T21-009, T25 §5): the part under the pointer is the
 * value ("At <time>"; a member of "other (n)" reads "(in other)"), and "Shown as" names what is
 * drawn there, suffixed "(reduced: n parts)" on a reduction mark, whose member runs and texts are
 * listed per T25-011 (the first 8, then "+k more" through the panel's `resolveMembers`).
 */
import type { Unit } from '../engine/api';
import { formatClockMs, formatTime, formatValue } from '../i18n/format';
import { t } from '../i18n/t';
import { StateEncoding, type State } from '../theme/stateEncoding';
import type { MemberSection } from './members';
import type { InspectorFact, InspectorModel, StateInspectorTarget } from './types';

const CROSSED: readonly State[] = ['watch', 'degraded', 'failing'];

/** The selected part's text, "(in other)" for a member of "other (n)". */
export const partText = (s: StateInspectorTarget['selected']): string =>
  s.inOther ? t('inspector.state.inOther', { text: s.text }) : s.text;

/** "Shown as": the drawn text, with "(reduced: n parts)" on a reduction mark. */
export const shownAs = (g: StateInspectorTarget): string =>
  g.reason === 'reduced'
    ? t('inspector.state.reduced', { text: g.displayed.text, n: g.parts })
    : g.displayed.text;

export function stateBody(
  g: StateInspectorTarget,
  unit: Unit,
  tz: string,
  title: string,
  labels: readonly (readonly [string, string])[],
): Omit<InspectorModel, 'heading' | 'members' | 'pivots' | 'query' | 'actions'> {
  const s = g.selected;
  const primary = partText(s);
  const range = (from: number, to: number): string =>
    `${formatClockMs(from, tz)} – ${formatClockMs(to, tz)}`;
  const facts: InspectorFact[] = [
    { label: t('inspector.fact.shownAs'), value: shownAs(g) },
    {
      label: t('inspector.fact.at', { time: formatClockMs(g.atMs, tz) }),
      value: range(s.fromMs, s.toMs),
    },
    {
      label: t('inspector.fact.raw'),
      value: s.value === null ? t('state.noData') : formatValue(s.value, unit),
    },
  ];
  if (s.state !== null) {
    facts.push({ label: t('inspector.fact.state'), value: t(StateEncoding[s.state].label) });
  }
  facts.push({ label: t('inspector.fact.run'), value: range(g.run.fromMs, g.run.toMs) });
  if (g.run.mixed) {
    facts.push({
      label: t('inspector.fact.values'),
      value: g.run.distinct.map((v) => formatValue(v, unit)).join(', '),
    });
  }
  facts.push({ label: t('inspector.fact.samples'), value: String(g.run.samples) });
  facts.push({ label: t('inspector.fact.seriesKey'), value: g.seriesKey });
  return {
    subheading: formatClockMs(g.atMs, tz),
    primary,
    primaryKind: 'value',
    primaryState: s.state !== null && CROSSED.includes(s.state) ? s.state : null,
    facts,
    labels,
    extraLabels: [],
    announce: t('inspector.announce', { title, value: primary, time: formatTime(g.atMs, tz) }),
    copyValue: s.value === null ? '' : String(s.value),
  };
}

/** The member lists of what is drawn (T25-011); null for a run with one text. */
export function stateMembers(g: StateInspectorTarget): MemberSection | null {
  const d = g.displayed;
  if (d.memberCount === 0 && d.textCount <= 1) return null;
  const complete = d.texts.length === d.textCount && d.members.length === d.memberCount;
  return {
    texts: { shown: d.texts, count: d.textCount },
    runs: d.memberCount === 0 ? null : { shown: d.members, count: d.memberCount },
    resolve: complete ? null : { panelId: g.panelId, runId: d.runId },
    next: null,
  };
}
