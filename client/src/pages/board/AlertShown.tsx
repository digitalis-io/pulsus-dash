/**
 * The alert that a board was opened for (#793; #792 §4.4), by its address (`panel`, `alert`): its panel is
 * brought into view, out of a collapsed section too, its time is marked there, and a line over the board
 * leads back to the alert. Closing that takes the keys out of the address; an alert that can't be read
 * marks nothing.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, type JSX, type RefObject } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import type { BoardSpec } from '../../api/types';
import { ALERTS_POLL_MS, type AlertShown } from '../../alerts/boardAlerts';
import { ALERT_KEY, eventPath, PANEL_KEY, readAlertKey, refOf } from '../../alerts/history/address';
import { ta } from '../../alerts/t';
import { useApi } from '../../app/providers';
import { allPanels } from '../../boards/editorState';
import { marksTime } from '../../engine/canvas2d/layout';
import { formatMoment } from '../../i18n/format';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import styles from './AlertShown.module.css';
import { panelCard } from './panelCard';

export function useAlertShown(p: {
  readonly tenant: string;
  readonly spec: BoardSpec;
  /** The board's element: its panels mount later than it does. */
  readonly page: RefObject<HTMLElement | null>;
  readonly isCollapsed: (section: string) => boolean;
  readonly expand: (section: string) => void;
}): { readonly shown: AlertShown | null; readonly line: JSX.Element | null } {
  const { tenant, spec, page } = p;
  const api = useApi();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { search, rest, timeZone, anchorMs, manualEpoch } = useTimeContext();
  const get = (key: string): string | undefined => rest.find(([k]) => k === key)?.[1];
  const [key, panel] = [get(ALERT_KEY), get(PANEL_KEY)];
  const ref = readAlertKey(key);
  const { data: e, refetch } = useQuery({
    queryKey: ['alertShown', key],
    queryFn: ({ signal }) => (ref === null ? null : api.getAlertEvent(ref, undefined, signal)),
    enabled: ref !== null,
    retry: false,
    // One that is over stays as it is; one that runs is read again with the board's overlays.
    staleTime: ({ state }) => (state.data?.end === undefined ? 0 : Infinity),
    refetchInterval: ({ state }) =>
      state.data != null && state.data.end === undefined ? ALERTS_POLL_MS : false,
  });
  const refreshed = useRef(manualEpoch);
  useEffect(() => {
    if (refreshed.current === manualEpoch) return;
    refreshed.current = manualEpoch;
    void refetch();
  }, [manualEpoch, refetch]);
  const event = ref === null ? undefined : (e ?? undefined);
  const place = allPanels(spec).find((x) => x.panel.id === panel);
  const section = typeof place?.grid === 'number' ? spec.sections[place.grid]?.id : undefined;
  const target = ref === null || place === undefined ? null : place.panel.id;

  // Once for an address: later the page is the reader's.
  const done = useRef<string | null>(null);
  const { isCollapsed, expand } = p;
  useEffect(() => {
    const root = page.current;
    if (target === null || root === null || key === undefined) return undefined;
    const once = `${key} ${target}`;
    if (done.current === once) return undefined;
    if (section !== undefined && isCollapsed(section)) {
      expand(section);
      return undefined;
    }
    let seen: HTMLElement | null = null;
    const go = (): boolean => {
      const el = panelCard(root, target);
      if (el === null) return false;
      // A panel far from the view is a card without its chart (#652), which mounts as it comes near.
      if (el !== seen) el.scrollIntoView({ block: 'center' });
      seen = el;
      if (el.dataset['panelId'] === undefined) return false;
      done.current = once;
      el.focus({ preventScroll: true });
      return true;
    };
    if (go()) return undefined;
    // The grid is a chunk of its own.
    const mounts = new MutationObserver(() => {
      if (go()) mounts.disconnect();
    });
    mounts.observe(root, { childList: true, subtree: true });
    return () => {
      mounts.disconnect();
    };
  }, [page, target, key, section, isCollapsed, expand]);

  // By its content: the lanes are drawn again only when that changes.
  const said =
    event === undefined || target === null
      ? ''
      : JSON.stringify({
          panel: target,
          rule: event.rule.uid,
          fromMs: event.start,
          toMs: event.end ?? null,
        } satisfies AlertShown);
  const shown = useMemo(() => (said === '' ? null : (JSON.parse(said) as AlertShown)), [said]);
  if (event === undefined) return { shown: null, line: null };
  const moment = (ms: number): string => formatMoment(ms, anchorMs, timeZone);
  const { title } = event.rule;
  const kind = place?.panel.vis.kind ?? 'auto';
  const start = moment(event.start);
  const from = event.startsBefore ? ta('alerts.shown.before', { time: start }) : start;
  const line = (
    <div role="status" aria-label={ta('alerts.shown.name')} className={cx(styles['line'])}>
      <span className={cx(styles['what'])}>
        {event.end === undefined
          ? ta('alerts.shown.open', { title, from })
          : ta('alerts.shown.span', {
              title,
              from,
              to: formatMoment(event.end, event.start, timeZone),
            })}
      </span>
      {place === undefined ? (
        <span>{ta('alerts.shown.gone')}</span>
      ) : (
        // `auto` may become a kind that marks them.
        !marksTime(kind) && kind !== 'auto' && <span>{ta('alerts.shown.unmarked')}</span>
      )}
      <Link to={eventPath(tenant, refOf(event))} className={cx(styles['back'])}>
        {ta('alerts.shown.back')}
      </Link>
      <IconButton
        icon="x"
        aria-label={ta('alerts.shown.close')}
        onPress={() => {
          const kept = rest.filter(([k]) => k !== ALERT_KEY && k !== PANEL_KEY);
          void navigate({ pathname, search: contextSearchString(search, kept) }, { replace: true });
        }}
      />
    </div>
  );
  return { shown, line };
}
