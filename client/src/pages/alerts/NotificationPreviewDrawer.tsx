/**
 * The rule editor's notification preview drawer (#709 §4.3, ALR-013, ALR-099): what a firing
 * would send, per contact point and integration, rendered by the server's delivery code. The
 * firing is one of the backtest's or, for a saved rule, a past notification of the last 7 days
 * (which keeps its contact point, renders its alerts as sent through the current templates, and
 * takes no unsaved edit). Each card draws the payload as its receiver would, or its raw bytes;
 * an entry past the answer's budget loads on its own. A non-modal right drawer; Escape or ×
 * closes it and returns the focus to the opener. Loaded lazily.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import {
  pastFirings,
  previewRequest,
  useNotificationPreview,
  type PreviewFiringChoice,
  type RuleMeta,
} from '../../alerts/notificationPreview';
import { ta } from '../../alerts/t';
import {
  isApiError,
  type AlertNotificationPreview,
  type AlertRule,
  type IntegrationRef,
  type PreviewDraft,
  type PreviewIntegration,
} from '../../api/types';
import { useApi } from '../../app/providers';
import { formatClockMs, formatLogTime } from '../../i18n/format';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { panelCard } from '../../kit/panelCard';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { useTimeZone } from '../../state/timeZone';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import { PreviewPayloadView } from './PreviewPayloads';
import styles from './NotificationPreviewDrawer.module.css';

export interface NotificationPreviewDrawerProps {
  readonly head: AlertRule | null;
  readonly dirty: boolean;
  /** The draft as the preview route plans it; null while it does not build. */
  readonly draft: PreviewDraft | null;
  readonly meta: RuleMeta;
  /** The backtest's firings, newest first. */
  readonly backtest: readonly PreviewFiringChoice[];
  readonly onClose: () => void;
}

type Mode = 'backtest' | 'past';
const ROUTED = '@routed';
const WEEK_MS = 7 * 24 * 3600 * 1000;

/** The status chip's state (its colour through stateEncoding), or none. */
function tone(s: PreviewIntegration['status'], fallback: boolean): State | null {
  if (s === 'failed' || s === 'too_large') return 'failing';
  if (s === 'as_sent' || fallback) return 'watch';
  if (s === 'rendered') return 'ok';
  return null;
}

/** A chip's classes: the chip and its state's encoding. */
function chip(state: State | null): string {
  return state === null ? cx(styles['chip']) : cx(styles['chip'], StateEncoding[state].className);
}

function choiceLabel(c: PreviewFiringChoice, tz: string): string {
  if (c.kind === 'job') {
    return ta('alerts.notifyPreview.pastChoice', {
      at: formatLogTime(c.atMs, tz).slice(0, 19),
      kind: c.integrationKind,
      cp: c.contactPoint,
    });
  }
  const labels = Object.entries(c.labels)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  return ta(
    c.endMs === null ? 'alerts.notifyPreview.openChoice' : 'alerts.notifyPreview.backtestChoice',
    {
      at: formatLogTime(c.startMs, tz).slice(0, 19),
      labels: labels === '' ? ta('alerts.notifyPreview.noLabels') : labels,
    },
  );
}

/** One integration's card. */
function IntegrationCard(p: {
  readonly cp: string;
  readonly entry: PreviewIntegration;
  readonly load: (ref: IntegrationRef, signal: AbortSignal) => Promise<AlertNotificationPreview>;
}): JSX.Element {
  const tz = useTimeZone();
  const [raw, setRaw] = useState(false);
  const [loaded, setLoaded] = useState<{ entry: PreviewIntegration; at: number } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // The card is keyed by its preview's request: a load in flight when that request changes (the
  // card unmounts) is aborted, and its answer is never shown (review r1 #3).
  const inFlight = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      inFlight.current?.abort();
    },
    [],
  );
  const e = loaded?.entry ?? p.entry;
  const fallback = e.fallback !== null;
  const onLoad = (): void => {
    setLoadFailed(false);
    inFlight.current?.abort();
    const ctl = new AbortController();
    inFlight.current = ctl;
    p.load({ contactPoint: p.cp, uid: e.uid }, ctl.signal).then(
      (r) => {
        if (ctl.signal.aborted) return;
        const got = r.targets
          .find((t) => t.contactPoint?.uid === p.cp)
          ?.integrations.find((i) => i.uid === e.uid);
        if (got === undefined) setLoadFailed(true);
        else setLoaded({ entry: got, at: r.renderedAt });
      },
      () => {
        if (!ctl.signal.aborted) setLoadFailed(true);
      },
    );
  };
  return (
    <section className={cx(panelCard, styles['card'])} data-preview-card={`${p.cp}/${e.uid}`}>
      <header className={cx(styles['cardHead'])}>
        <span className={cx(styles['kind'])}>{e.kind}</span>
        <span className={cx(styles['uid'])}>{e.uid}</span>
        <span
          className={chip(tone(e.status, fallback))}
          data-tone={tone(e.status, fallback) ?? 'none'}
        >
          {ta(`alerts.notifyPreview.status.${e.status}`)}
        </span>
        {fallback && (
          <span className={chip('watch')} data-tone="watch">
            {ta('alerts.notifyPreview.fallback', { code: e.fallback ?? '' })}
          </span>
        )}
        {e.sent && <span className={chip(null)}>{ta('alerts.notifyPreview.sent')}</span>}
      </header>
      {e.stored !== null && e.status !== 'as_sent' && (
        <p className={cx(styles['muted'])}>
          {ta(e.stored.matches ? 'alerts.notifyPreview.matches' : 'alerts.notifyPreview.differs')}
        </p>
      )}
      {e.status === 'as_sent' && (
        <p className={cx(styles['note'])}>
          {ta('alerts.notifyPreview.asSent', { n: e.members ?? 0 })}
        </p>
      )}
      {e.status === 'withheld' && (
        <p className={cx(styles['note'])}>
          {ta('alerts.notifyPreview.withheld', { n: e.withheld })}
        </p>
      )}
      {e.status === 'too_large' && (
        <p className={cx(styles['note'])}>
          {ta('alerts.notifyPreview.tooLarge', { n: e.size ?? 0 })}
        </p>
      )}
      {e.status === 'failed' && e.reason !== null && (
        <p className={cx(styles['note'])}>
          {ta('alerts.notifyPreview.failed', { reason: e.reason })}
        </p>
      )}
      {e.status === 'deferred' && (
        <div className={cx(styles['row'])}>
          <p className={cx(styles['muted'])}>{ta('alerts.notifyPreview.deferred')}</p>
          <Button onPress={onLoad}>{ta('alerts.notifyPreview.load')}</Button>
          {loadFailed && (
            <p className={cx(styles['note'])}>{ta('alerts.notifyPreview.loadFailed')}</p>
          )}
        </div>
      )}
      {loaded !== null && (
        <p className={cx(styles['muted'])}>
          {ta('alerts.notifyPreview.separately', { at: formatClockMs(loaded.at, tz).slice(0, 8) })}
        </p>
      )}
      {e.errors.length > 0 && (
        <ul className={cx(styles['errors'], StateEncoding.failing.className)}>
          {e.errors.map((x, i) => (
            <li key={i}>
              {[
                x.template,
                x.code,
                x.line === undefined ? null : `${x.line}:${x.col ?? 0}`,
                x.message ?? null,
              ]
                .filter((v) => v !== null)
                .join(' · ')}
            </li>
          ))}
        </ul>
      )}
      {e.payload !== null && (
        <>
          <SegmentedControl
            label={ta('alerts.notifyPreview.view')}
            value={raw ? 'raw' : 'preview'}
            options={[
              { id: 'preview', label: ta('alerts.notifyPreview.preview') },
              { id: 'raw', label: ta('alerts.notifyPreview.raw') },
            ]}
            onChange={(v) => {
              setRaw(v === 'raw');
            }}
          />
          <PreviewPayloadView payload={e.payload} raw={raw} />
        </>
      )}
    </section>
  );
}

export default function NotificationPreviewDrawer(p: NotificationPreviewDrawerProps): JSX.Element {
  const api = useApi();
  const tz = useTimeZone();
  const titleId = useId();
  const ref = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<Mode>('backtest');
  const [pick, setPick] = useState(0);
  const [sendTo, setSendTo] = useState<string>(ROUTED);
  const { onClose } = p;
  useEffect(() => {
    ref.current?.focus();
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);
  const uid = p.head?.uid;
  const [now] = useState(() => Date.now());
  const past = useQuery({
    queryKey: ['alertNotifications', uid, 'preview'],
    queryFn: ({ signal }) =>
      api.listAlertNotifications(uid ?? '', { from: now - WEEK_MS, to: now }, signal),
    enabled: uid !== undefined && mode === 'past',
    staleTime: 30_000,
  });
  const cps = useQuery({
    queryKey: ['contactPoints'],
    queryFn: ({ signal }) => api.listContactPoints(signal),
    staleTime: 60_000,
  });
  const choices = useMemo(
    () => (mode === 'past' ? (past.data === undefined ? [] : pastFirings(past.data)) : p.backtest),
    [mode, past.data, p.backtest],
  );
  const choice = choices[Math.min(pick, choices.length - 1)];
  const contactPoint = mode === 'past' || sendTo === ROUTED ? null : sendTo;
  const req = useMemo(
    () =>
      choice === undefined
        ? null
        : previewRequest(p.head, p.dirty, p.draft, p.meta, choice, contactPoint),
    [choice, p.head, p.dirty, p.draft, p.meta, contactPoint],
  );
  const run = useNotificationPreview(req);
  const load = (ref: IntegrationRef, signal: AbortSignal): Promise<AlertNotificationPreview> => {
    if (choice === undefined) return Promise.reject(new Error('no firing'));
    const r = previewRequest(p.head, p.dirty, p.draft, p.meta, choice, contactPoint, ref);
    return r === null
      ? Promise.reject(new Error('no request'))
      : api.previewNotification(r, signal);
  };
  // The request's identity: a card's separately loaded entry belongs to it alone.
  const reqKey = req === null ? '' : JSON.stringify(req);
  const version = run.data?.policyVersion;
  const sendOptions = [
    {
      id: ROUTED,
      label:
        version === null || version === undefined
          ? ta('alerts.notifyPreview.routed')
          : ta('alerts.notifyPreview.routedV', { v: version }),
    },
    ...(cps.data?.items ?? []).map((c) => ({ id: c.uid, label: c.name })),
  ];
  const expired =
    isApiError(run.error, 'notFound') &&
    run.error.detail.hint?.['reason'] === 'notification_expired';
  return (
    <aside
      ref={ref}
      className={cx(styles['drawer'])}
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-notification-preview=""
    >
      <header className={cx(styles['head'])}>
        <h2 id={titleId} className={cx(styles['title'])}>
          {ta('alerts.notifyPreview.title')}
        </h2>
        <IconButton icon="x" aria-label={ta('alerts.notifyPreview.close')} onPress={onClose} />
      </header>
      <div className={cx(styles['controls'])}>
        <SegmentedControl
          label={ta('alerts.notifyPreview.firing')}
          value={mode}
          options={[
            { id: 'backtest', label: ta('alerts.notifyPreview.backtest') },
            { id: 'past', label: ta('alerts.notifyPreview.past'), isDisabled: p.head === null },
          ]}
          onChange={(m) => {
            setMode(m);
            setPick(0);
          }}
        />
        {choices.length > 0 ? (
          <Select
            label={ta('alerts.notifyPreview.which')}
            value={String(Math.min(pick, choices.length - 1))}
            options={choices.map((c, i) => ({ id: String(i), label: choiceLabel(c, tz) }))}
            onChange={(v) => {
              setPick(Number(v));
            }}
          />
        ) : (
          <p className={cx(styles['muted'])}>
            {ta(
              mode === 'past'
                ? past.isPending
                  ? 'alerts.notifyPreview.loadingPast'
                  : 'alerts.notifyPreview.noPast'
                : 'alerts.notifyPreview.noBacktest',
            )}
          </p>
        )}
        <Select
          label={ta('alerts.notifyPreview.sendTo')}
          value={mode === 'past' ? ROUTED : sendTo}
          options={sendOptions}
          isDisabled={mode === 'past'}
          onChange={setSendTo}
        />
        {mode === 'past' && (
          <p className={cx(styles['note'])}>{ta('alerts.notifyPreview.pastNote')}</p>
        )}
      </div>
      <div className={cx(styles['body'])} aria-busy={run.loading}>
        {run.loading && (
          <p className={cx(styles['muted'])} role="status">
            {ta('alerts.notifyPreview.updating')}
          </p>
        )}
        {expired && <p className={cx(styles['note'])}>{ta('alerts.notifyPreview.expired')}</p>}
        {run.error !== null && !expired && (
          <p className={cx(styles['note'])}>{ta('alerts.notifyPreview.error')}</p>
        )}
        {run.data !== null &&
          run.data.targets.map((t, i) => (
            <div key={`${t.contactPoint?.uid ?? '-'}/${i}`} className={cx(styles['target'])}>
              <h3 className={cx(styles['targetTitle'])}>
                {t.contactPoint === null ? ta('alerts.notifyPreview.missing') : t.contactPoint.name}
              </h3>
              {t.integrations.map((e) => (
                <IntegrationCard
                  key={`${reqKey}|${t.contactPoint?.uid ?? ''}/${e.uid}`}
                  cp={t.contactPoint?.uid ?? ''}
                  entry={e}
                  load={load}
                />
              ))}
            </div>
          ))}
        {run.data?.truncated === true && (
          <p className={cx(styles['muted'])}>{ta('alerts.notifyPreview.truncated')}</p>
        )}
      </div>
    </aside>
  );
}
