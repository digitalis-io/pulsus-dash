/**
 * What the alert's rule queried around it (#792 §4.2): the rule's own version, planned as the evaluator
 * plans it, with this alert alone on it: its line, its time in the lane and behind the series, its own
 * series set off, and on the time axis when people were told and when somebody acknowledged it.
 */
import { useId, useMemo, useRef, type JSX } from 'react';
import { useNavigate } from 'react-router';
import { isApiError, type AlertEventDetail, type AlertEventRef } from '../../../api/types';
import { ruleOf } from '../../../alerts/history/address';
import { overlayOf } from '../../../alerts/history/eventText';
import { idOf, type Message, type Messages } from '../../../alerts/history/eventMessages';
import { th } from '../../../alerts/history/t';
import { useEventSeries } from '../../../alerts/history/useEvent';
import { alertModel } from '../../../alerts/overlays';
import { ChartFrame, type PressClaim } from '../../../charts/ChartFrame';
import { useView3dSlot, View3dSlotContext } from '../../../charts/view3dSlot';
import type { EventMarker, FrameSummary } from '../../../engine/api';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { View3dTool } from '../../../panels/View3DButton';
import { printTimeExpr } from '../../../state/timeExpr';
import { useTimeContext } from '../../../state/useTimeContext';
import { LINEAR } from '../../../vis/axes';
import { distinctPlan } from '../../../vis/distinctColours';
import { panelUnits } from '../../../vis/units';
import { AlertLayer, useUnitFormat } from '../../board/AlertLayer';
import { PanelNotices } from '../../board/PanelNotices';
import styles from './Event.module.css';

const HOUR = 3_600_000;
/**
 * The most messages marked on the time axis: the newest, and the first of those that the list holds, which
 * is when people first knew once it holds them all. The page says when there are more.
 */
const MARKS = 20;

/** The marks, and how many messages have one when not all do. */
function marksOf(
  items: readonly Message[],
  whole: boolean,
  ackedAt: number | undefined,
): { readonly events: readonly EventMarker[]; readonly more: number | null } {
  const delivered = items.filter((m) => m.outcome === 'delivered');
  const all = delivered.length <= MARKS;
  const marked = all ? delivered : [...delivered.slice(0, MARKS - 1), ...delivered.slice(-1)];
  const mark = (id: string, atMs: number, title: string): EventMarker => ({
    id,
    atMs,
    title,
    endMs: null,
    kind: 'annotation',
  });
  return {
    events: [
      // When people were told: a message can be made hours before it gets through.
      ...marked.map((m) =>
        mark(idOf(m), m.finishedAt ?? m.at, th('event.mark.sent', { name: m.contactPoint.name })),
      ),
      ...(ackedAt === undefined ? [] : [mark('ack', ackedAt, th('event.mark.acked'))]),
    ],
    more: marked.length > 0 && !(all && whole) ? marked.length : null,
  };
}

const NO_MESSAGES: readonly Message[] = [];

const tooLong = (e: unknown): boolean =>
  isApiError(e, 'invalid') && e.fields.some((f) => f.messageKey === 'range.too_long');

export function EventChart(p: {
  readonly e: AlertEventDetail;
  readonly at: AlertEventRef;
  /** The page's range; null until it has one. */
  readonly window: { readonly fromMs: number; readonly toMs: number } | null;
  readonly tenant: string;
  readonly messages: Messages | null;
  /** Shows the whole alert again; null when it does. */
  readonly onWhole: (() => void) | null;
}): JSX.Element {
  const { e, messages } = p;
  const id = useId();
  // Its button stands beside the title: over the plot it would lie on the marks' labels.
  const [view3d, slot] = useView3dSlot();
  const plot = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const { dispatch } = useTimeContext();
  const { data, error, fetching, retry } = useEventSeries(p.at, p.window);
  const rate = data?.planned.language === 'promql' && data.planned.rateApplied;
  const units = useMemo(() => panelUnits(undefined, 'line', rate), [rate]);
  const fmt = useUnitFormat(units.value);
  // Told anew every 5 s while it runs, mostly unchanged: the chart is drawn again only when it isn't.
  const rule = JSON.stringify(overlayOf(e));
  const model = useMemo(
    () => alertModel([JSON.parse(rule) as ReturnType<typeof overlayOf>], fmt, (r) => r.problemKeys),
    [rule, fmt],
  );
  const plan = useMemo(() => {
    if (data === null) return null;
    const { stepMs, completeness } = data;
    // Only so many series are drawn: this alert's own is always one of them.
    const own = data.series.filter((s) => s.key === e.seriesKey);
    const series = [...own, ...data.series.filter((s) => s.key !== e.seriesKey)];
    const f = distinctPlan(
      'line',
      { kind: 'series', source: 'range', series, stepMs, completeness },
      { isolatedKey: null, title: th('event.chart.of', { rule: e.rule.title }), units },
    );
    if (f.spec?.kind !== 'line' || model === null) return f;
    return { ...f, spec: { ...f.spec, alerts: model.underlay } };
  }, [data, units, model, e.rule.title, e.seriesKey]);
  // The query cache keeps what an answer didn't change: the marks are drawn again only when one did.
  const items = messages?.items ?? NO_MESSAGES;
  const whole = messages?.cursor === undefined;
  const { ackedAt } = e;
  const { events, more } = useMemo(() => marksOf(items, whole, ackedAt), [items, whole, ackedAt]);
  const page = ruleOf(p.tenant, e);
  const overlay = useMemo(
    () =>
      model === null
        ? undefined
        : (s: FrameSummary, claim: PressClaim) => (
            <AlertLayer
              model={model}
              summary={s}
              scale={LINEAR}
              panelId="event"
              claimRef={claim}
              opens={false}
              onOpenRule={
                page === null
                  ? null
                  : () => {
                      void navigate(page);
                    }
              }
            />
          ),
    [model, page, navigate],
  );

  let status: JSX.Element | null = null;
  if (error !== null && tooLong(error)) {
    status = (
      <>
        <p>{th('event.chart.tooLong')}</p>
        <Button
          onPress={() => {
            const at = (ms: number): string => printTimeExpr({ kind: 'absolute', ms });
            const start = Math.floor(e.start / 60_000) * 60_000;
            dispatch({ type: 'setRange', from: at(start - HOUR), to: at(start + 6 * HOUR) });
          }}
        >
          {th('event.chart.start')}
        </Button>
      </>
    );
  } else if (error !== null && data === null) {
    status = (
      <>
        <p>{th('event.chart.failed')}</p>
        <Button onPress={retry}>{th('history.retry')}</Button>
      </>
    );
  } else if (data !== null && data.series.length === 0) {
    status = <p>{th('event.chart.none')}</p>;
  }
  return (
    <section className={cx(styles['card'], styles['chart'])} aria-labelledby={id}>
      <div className={cx(styles['cardHead'])}>
        <h2 id={id}>{th('event.chart')}</h2>
        <span className={cx(styles['actions'])}>
          {status === null && error !== null && (
            <span role="status" className={cx(styles['quiet'])}>
              {th('event.chart.old')}{' '}
              <Button variant="ghost" onPress={retry}>
                {th('history.retry')}
              </Button>
            </span>
          )}
          {status === null && more !== null && (
            <span className={cx(styles['quiet'])}>{th('event.chart.marks', { n: more })}</span>
          )}
          {data !== null && <PanelNotices title={e.rule.title} completeness={data.completeness} />}
          {p.onWhole !== null && (
            <Button variant="ghost" onPress={p.onWhole}>
              {th('event.whole')}
            </Button>
          )}
          <View3dTool
            entry={status === null ? view3d : null}
            aria-label={t('panel.view3d', { title: e.rule.title })}
            origin={() => plot.current}
          />
        </span>
      </div>
      <div ref={plot} className={cx(styles['plot'])} aria-busy={fetching}>
        {status !== null ? (
          <div role="status" className={cx(styles['plotSays'])}>
            {status}
          </div>
        ) : plan?.spec != null && plan.data !== null ? (
          <View3dSlotContext.Provider value={slot}>
            <ChartFrame
              fill
              spec={plan.spec}
              data={plan.data}
              fetching={fetching}
              events={events}
              {...(overlay === undefined ? {} : { overlay })}
            />
          </View3dSlotContext.Provider>
        ) : (
          <p className={cx(styles['plotSays'])}>{th('event.chart.loading')}</p>
        )}
      </div>
    </section>
  );
}
