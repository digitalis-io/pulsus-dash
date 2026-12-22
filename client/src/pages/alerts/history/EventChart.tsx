/**
 * What the alert's rule queried around it (#792 §4.2): the rule's own version, planned as the evaluator
 * plans it, with this alert alone on it: its line, its time in the lane and behind the series, its own
 * series set off, and on the time axis when people were told and when somebody acknowledged it.
 */
import { useId, useMemo, useRef, type JSX } from 'react';
import { useNavigate } from 'react-router';
import {
  isApiError,
  type AlertEventDetail,
  type AlertEventMessages,
  type AlertEventRef,
} from '../../../api/types';
import { ruleOf } from '../../../alerts/history/address';
import { overlayOf } from '../../../alerts/history/eventText';
import { th } from '../../../alerts/history/t';
import { useEventSeries } from '../../../alerts/history/useEvent';
import { alertModel } from '../../../alerts/overlays';
import { ChartFrame } from '../../../charts/ChartFrame';
import { useView3dSlot, View3dSlotContext } from '../../../charts/view3dSlot';
import type { EventMarker, FrameSummary } from '../../../engine/api';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { View3dTool } from '../../../panels/View3DButton';
import { printTimeExpr } from '../../../state/timeExpr';
import { useTimeContext } from '../../../state/useTimeContext';
import { LINEAR } from '../../../vis/axes';
import { framePlan } from '../../../vis/framePlan';
import { panelUnits } from '../../../vis/units';
import { AlertLayer, useUnitFormat } from '../../board/AlertLayer';
import styles from './Event.module.css';

const HOUR = 3_600_000;
/** The most messages marked on the time axis. */
const MARKS = 20;

const tooLong = (e: unknown): boolean =>
  isApiError(e, 'invalid') && e.fields.some((f) => f.messageKey === 'range.too_long');

export function EventChart(p: {
  readonly e: AlertEventDetail;
  readonly at: AlertEventRef;
  /** The page's range; null until it has one. */
  readonly window: { readonly fromMs: number; readonly toMs: number } | null;
  readonly tenant: string;
  readonly messages: AlertEventMessages | null;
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
    const { series, stepMs, completeness } = data;
    const f = framePlan(
      'line',
      { kind: 'series', source: 'range', series, stepMs, completeness },
      { isolatedKey: null, title: th('event.chart.of', { rule: e.rule.title }), units },
    );
    if (f.spec?.kind !== 'line' || model === null) return f;
    return { ...f, spec: { ...f.spec, alerts: model.underlay } };
  }, [data, units, model, e.rule.title]);
  const marks = JSON.stringify([
    ...(messages?.items ?? [])
      .filter((m) => m.outcome === 'delivered')
      .slice(-MARKS)
      .map((m) => ({
        id: `${m.job} ${String(m.startsAt)}`,
        atMs: m.at,
        title: th('event.mark.sent', { name: m.contactPoint.name }),
      })),
    ...(e.ackedAt === undefined
      ? []
      : [{ id: 'ack', atMs: e.ackedAt, title: th('event.mark.acked') }]),
  ]);
  const events = useMemo(
    () =>
      (JSON.parse(marks) as Pick<EventMarker, 'id' | 'atMs' | 'title'>[]).map((m): EventMarker => ({
        ...m,
        endMs: null,
        kind: 'annotation',
      })),
    [marks],
  );
  const page = ruleOf(p.tenant, e);
  const overlay = useMemo(
    () =>
      model === null
        ? undefined
        : (s: FrameSummary) => (
            <AlertLayer
              model={model}
              summary={s}
              scale={LINEAR}
              panelId="event"
              onOpenRule={() => {
                if (page !== null) void navigate(page);
              }}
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
  } else if (error !== null) {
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
