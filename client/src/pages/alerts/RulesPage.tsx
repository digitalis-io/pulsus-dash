/**
 * Alerts › Rules (#528 §3.5, §4.1; ALR-099, ALR-102): the organisation's rules, newest first, with
 * the search (`q`), the link facets (`link`: All, Linked, Standalone, each with its count) and New
 * rule on the first row; the Board, Team and Folder filters (`FilterCombo`, #529), the Kind and
 * Severity selects, the state select (`state`, #576 §4.6) and Clear filters on the second. The
 * filters live in the URL; `/` focuses the search. Pages follow the cursor on Show more. Each row
 * names its state (glyph, name and the count of instances in it, never colour alone), when it was
 * last evaluated, its condition kind, severity (glyph and text), its owner team, whether it is
 * standalone or linked to how many boards, its version and when it was saved. A rule managed from
 * its source says so after its title (#672: Managed by Git · Propose change). Export downloads the
 * rules the filters match as one canonical YAML file (ALR-103); Import opens the import dialog
 * (#682), which previews a YAML file and commits it.
 */
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useCan } from '../../app/can';
import { Fragment, useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { Link, useLocation } from 'react-router';
import {
  ExportTooBroadError,
  type AlertRuleListItem,
  type RuleLinkReason,
  type RuleListRequest,
  type RuleState,
} from '../../api/types';
import { useApi } from '../../app/providers';
import { preloadRoute } from '../../app/routeModules';
import { severityState } from '../../alerts/condition';
import { outsideText, stoppedText } from '../../alerts/dataStopped';
import { managedLabel } from '../../alerts/managed';
import { withTimeout } from '../../data/requestTimeout';
import { formatDate, formatRange, formatTime } from '../../i18n/format';
import { t } from '../../i18n/t';
import { ta } from '../../alerts/t';
import { HUES } from '../../alerts/hues';
import type { Target } from '../../alerts/silences/scope';
import { Bar, ChipRow } from '../../kit/Bar';
import { Button } from '../../kit/Button';
import { ButtonLink } from '../../kit/ButtonLink';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { inTextField } from '../../kit/inTextField';
import litRow from '../../kit/row.module.css';
import { Section } from '../../kit/Section';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { listTable } from '../../kit/table';
import { FilterField } from '../../shell/tree/FilterField';
import { usePageTitle } from '../../shell/PageTitle';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { stillOn, useRouterInstance } from '../../state/useLeaving';
import {
  NO_RULE_FILTER,
  RULE_KINDS,
  RULE_LINKS,
  RULE_LIST_KEYS,
  RULE_SEVERITIES,
  RULE_STATES,
  useRuleListParams,
  type RuleListParams,
} from '../../state/useRuleListParams';
import { useTimeContext } from '../../state/useTimeContext';
import { StateEncoding, type State } from '../../theme/stateEncoding';
import pages from '../pages.module.css';
import styles from './Alerts.module.css';
import { download } from './download';
import { FilterCombo } from './FilterCombo';
import { ImportDialog } from './ImportDialog';
import { useWidth } from './shared/useWidth';
import { relativeTime } from './shared/relativeTime';
import { ManagedBadge } from './ManagedBadge';
import { SilenceButton, SilenceDialog } from './silences/SilenceButton';

const NOTHING = (): void => undefined;

type LinkFacet = 'all' | (typeof RULE_LINKS)[number];

/** A severity as a glyph and its text in the severity's state (never colour alone). */
export function SeverityTag({ severity }: { readonly severity: string }): JSX.Element {
  const sev = (['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const).find((x) => x === severity);
  const e = StateEncoding[sev === undefined ? 'unknown' : severityState(sev)];
  return (
    <span className={cx(styles['sevTag'], e.className)} data-severity={severity}>
      <span aria-hidden="true">{e.glyph}</span>
      {severity}
    </span>
  );
}

/** Standalone or Linked, as text on a tinted chip. */
export function LinkChip({ count }: { readonly count: number }): JSX.Element {
  return count === 0 ? (
    <span className={cx(styles['chip'], styles['chipStandalone'])}>
      {ta('alerts.chip.standalone')}
    </span>
  ) : (
    <span className={cx(styles['chip'], styles['chipLinked'])}>{ta('alerts.chip.linked')}</span>
  );
}

/** The text of an unlinked reason (T16 Table 4.17a). */
const REASON_KEY = {
  boardDeleted: 'alerts.link.reason.boardDeleted',
  panelRemoved: 'alerts.link.reason.panelRemoved',
  refRemoved: 'alerts.link.reason.refRemoved',
  boardMissing: 'alerts.link.reason.boardMissing',
} as const satisfies Readonly<Record<RuleLinkReason, string>>;

/**
 * A list row's links (#529 §3.6, #579): ≠ Drifted when a link drifted, else Unlinked · ‹reason›
 * when one is unlinked, else Standalone, or Linked with the number of boards; a previous release
 * sends no board count (the row reads Linked) and no link state.
 */
export function LinkCell({
  links,
}: {
  readonly links: {
    readonly count: number;
    readonly boards?: number;
    readonly drifted?: number;
    readonly unlinked?: number;
    readonly reason?: RuleLinkReason;
  };
}): JSX.Element {
  if ((links.drifted ?? 0) > 0) {
    return (
      <span
        className={cx(styles['chip'], styles['chipState'], StateEncoding.watch.className)}
        data-link="drifted"
      >
        {ta('alerts.link.drifted')}
      </span>
    );
  }
  if ((links.unlinked ?? 0) > 0) {
    const reason = links.reason === undefined ? '' : ta(REASON_KEY[links.reason]);
    const text = ta('alerts.link.unlinked', { reason }).replace(/ · $/, '');
    return (
      <span
        className={cx(styles['chip'], styles['chipState'], StateEncoding.unknown.className)}
        data-link="unlinked"
        title={text}
      >
        {text}
      </span>
    );
  }
  if (links.count === 0) {
    return (
      <span className={cx(styles['chip'], styles['chipStandalone'])} data-link="standalone">
        {ta('alerts.chip.standalone')}
      </span>
    );
  }
  const text =
    links.boards === undefined
      ? ta('alerts.chip.linked')
      : links.boards === 1
        ? ta('alerts.link.boards.one')
        : ta('alerts.link.boards.other', { n: links.boards });
  return (
    <span className={cx(styles['chip'], styles['chipLinked'])} data-link="linked">
      {text}
    </span>
  );
}

/** The filters Clear filters removes (#529 §3.6). */
const CLEARED: Pick<RuleListParams, 'board' | 'team' | 'folder' | 'kind' | 'severity'> = {
  board: '',
  team: '',
  folder: '',
  kind: 'all',
  severity: 'all',
};

/** The health encoding of a rule state (T02-004): its glyph and colour, never colour alone. */
const RULE_STATE_HEALTH: Readonly<Record<RuleState, State>> = {
  normal: 'ok',
  pending: 'watch',
  firing: 'failing',
  resolved: 'ok',
  nodata: 'unknown',
  nolines: 'unknown',
  error: 'degraded',
  paused: 'unknown',
};

/**
 * A rule's state as a glyph, its name and the count of its instances in it (`■ firing · 3`). A
 * list item of a previous release's replica has no state: it is shown as unavailable (`—`).
 */
export function RuleStateTag({ rule }: { readonly rule: AlertRuleListItem }): JSX.Element {
  const state = RULE_STATES.find((s) => s === rule.state);
  if (state === undefined) {
    return (
      <span
        className={cx(styles['stateTag'])}
        data-rule-state=""
        title={ta('alerts.rules.stateUnavailable')}
      >
        —
      </span>
    );
  }
  const e = StateEncoding[RULE_STATE_HEALTH[state]];
  const name = ta(`alerts.state.${state}`);
  const n = state === 'normal' || state === 'nolines' ? 0 : (rule.counts?.[state] ?? 0);
  return (
    <span className={cx(styles['stateTag'], e.className)} data-rule-state={state}>
      <span aria-hidden="true">{e.glyph}</span>
      {n > 0 ? ta('alerts.rules.stateCount', { name, n }) : name}
    </span>
  );
}

/**
 * What is said below a rule of its missing data (T16-003), which the narrow state column has no room for: that the data of
 * alerts that fire has stopped, or that there is none now, and what is open outside of alerts that are over here. Null: nothing.
 */
export function dataNote(rule: AlertRuleListItem, nowMs: number, tz: string): string | null {
  const { state, dataStopped: stopped, openOutside } = rule;
  const says: string[] = [];
  if (state !== undefined && state !== 'paused') {
    if (stopped !== undefined) {
      const fires = (rule.counts?.firing ?? 0) + (rule.counts?.error ?? 0);
      const s = stoppedText(stopped, fires, nowMs, tz);
      says.push(`${s.charAt(0).toUpperCase()}${s.slice(1)}.`);
    } else if (rule.lastEvalStatus === 'noData' && rule.kind !== 'absence' && state !== 'nodata') {
      says.push(ta('alerts.rules.noDataNow'));
    }
  }
  if (openOutside !== undefined) says.push(outsideText(openOutside, nowMs, tz));
  return says.length === 0 ? null : says.join(' ');
}

/** The colour of a rule's row: of its state, `unknown` where it has none. */
function healthOf(rule: AlertRuleListItem): State {
  const state = RULE_STATES.find((s) => s === rule.state);
  return state === undefined ? 'unknown' : RULE_STATE_HEALTH[state];
}

/** How wide the page must be for each column that isn't always there, in px: those that say least go first. */
const ROOM = {
  kind: 1066,
  version: 1066,
  updated: 898,
  evaluated: 798,
  links: 686,
  team: 558,
  silence: 372,
} as const;
/** Below this the columns that stay are narrower, so that the title has a part of it. */
const NARROW = 446;
/** So much more is needed where a rule is managed from its source, as its badge stands beside the title. */
const BADGE = 87;
const LIMITS = [NARROW, ...Object.values(ROOM).flatMap((w) => [w, w + BADGE])];
/** The last limit that a width has reached: between two of them nothing changes. */
const atLimit = (width: number): number => Math.max(0, ...LIMITS.filter((l) => l <= width));

function kindLabel(kind: string): string {
  return kind === 'absence' ? ta('alerts.kind.absence') : ta('alerts.kind.threshold');
}

export function RulesPage(): JSX.Element {
  usePageTitle(ta('alerts.rules.title'));
  const api = useApi();
  const { tenant } = useShellRoute();
  const { search, rest, timeZone, anchorMs, manualEpoch } = useTimeContext();
  const { params, set } = useRuleListParams();
  const { q, link, board, team, folder, kind, severity, state } = params;
  const [text, setText] = useState(q);
  const mayWrite = useCan('alert.rule.write');
  const maySilence = useCan('alert.silence');
  const searchRef = useRef<HTMLInputElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const width = useWidth(page, Infinity, atLimit);
  /** What is being silenced: the dialog is the page's, as its row or its column may go meanwhile. */
  const [silencing, setSilencing] = useState<Target | null>(null);

  // `/` focuses the search (§4.5), outside text fields.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || inTextField(e.target)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // The search goes to the URL a moment after typing stops.
  const location = useLocation();
  /** Navigations this page made and has not seen arrive yet (the search write, the facets). */
  const own = useRef(0);
  const ownSet = useCallback(
    (p: Parameters<typeof set>[0], o: Parameters<typeof set>[1]): void => {
      own.current += 1;
      set(p, o);
    },
    [set],
  );
  const pending = useRef<number | null>(null);
  // A search is written only to the history entry it was typed on: the timer captures the
  // router's live location key when it is set and, when it fires, writes only if the router is
  // still on that entry with no navigation under way (Back, Forward, a link, another page). Any
  // other write is dropped (review r9 R5-2, r8 R7-1).
  const router = useRouterInstance();
  useEffect(() => {
    if (text === q) return undefined;
    const entry = router?.state.location.key ?? null;
    const id = window.setTimeout(() => {
      pending.current = null;
      if (!stillOn(router, entry)) return;
      ownSet({ q: Array.from(text.trim()).slice(0, 100).join('') }, { replace: true });
    }, 250);
    pending.current = id;
    return () => {
      window.clearTimeout(id);
      if (pending.current === id) pending.current = null;
    };
  }, [text, q, ownSet, router]);
  // Any location this page did not make (Back, Forward, a link, the time picker) is the URL's to
  // say: the input shows its `q` and a write still waiting from the previous entry is dropped,
  // even when both entries have the same `q` (review r5 R5-2). Keyed on the location's key.
  const seenKey = useRef(location.key);
  useEffect(() => {
    if (location.key === seenKey.current) return;
    seenKey.current = location.key;
    if (own.current > 0) {
      own.current -= 1;
      return;
    }
    if (pending.current !== null) {
      window.clearTimeout(pending.current);
      pending.current = null;
    }
    setText(q);
  }, [location.key, q]);

  const req: RuleListRequest = {
    ...(q === '' ? {} : { q }),
    ...(link === 'all' ? {} : { link }),
    ...(board === '' ? {} : { board }),
    ...(team === '' ? {} : { team }),
    ...(folder === '' ? {} : { folder }),
    ...(kind === 'all' ? {} : { kind: [kind] }),
    ...(severity === 'all' ? {} : { severity: [severity] }),
    ...(state === 'all' ? {} : { state: [state] }),
  };
  const filtered =
    board !== '' || team !== '' || folder !== '' || kind !== 'all' || severity !== 'all';
  const anyFilter = RULE_LIST_KEYS.some((k) => params[k] !== NO_RULE_FILTER[k]);
  const rules = useInfiniteQuery({
    queryKey: ['alertRules', req],
    queryFn: async ({ pageParam, signal }) => {
      // Bounded: every later refresh joins a read in flight, so one that never answers would end them.
      const page = await withTimeout(signal, (s) =>
        api.listAlertRules(pageParam === null ? req : { ...req, cursor: pageParam }, s),
      );
      // "Now" for its times: the time bar's anchor can be of another day (#820), and the query's
      // `dataUpdatedAt` is 0 while the last list stands in for a new filter's.
      return { ...page, readAt: Date.now() };
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    // A filter change keeps the last list until the new one answers (no flash).
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: 'always',
  });
  // Refresh now, an auto-refresh tick and a new range read every loaded page again (#820); the list
  // shown stays until then. A read in flight is not cut off.
  const { refetch } = rules;
  const moment = `${String(anchorMs)}|${String(manualEpoch)}`;
  const readFor = useRef(moment);
  useEffect(() => {
    if (readFor.current === moment) return;
    readFor.current = moment;
    void refetch({ cancelRefetch: false });
  }, [moment, refetch]);
  // When the list was read: its ages count from there, and nothing tells what happened since. Both
  // ends when a page was read a minute or more after another.
  const reads = rules.data?.pages.map((p) => p.readAt) ?? [];
  const readAt = (): string => {
    const [oldest, newest] = [Math.min(...reads), Math.max(...reads)];
    return newest - oldest < 60_000
      ? `${formatDate(oldest, timeZone)}, ${formatTime(oldest, timeZone)}`
      : formatRange(oldest, newest, timeZone);
  };
  const facets = rules.data?.pages[0]?.facets ?? null;
  // Export (#672 §4.3): the filters as the list sends them, one request at a time.
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportRules = async (): Promise<void> => {
    setExporting(true);
    setExportError(null);
    try {
      download(await api.exportAlertRules(req), 'alert-rules.yaml');
    } catch (e) {
      setExportError(
        e instanceof ExportTooBroadError
          ? e.reason === 'export.tooMany'
            ? ta('alerts.rules.exportTooMany', { count: e.count, max: e.max })
            : ta('alerts.rules.exportTooLarge')
          : ta('alerts.rules.failed'),
      );
    } finally {
      setExporting(false);
    }
  };
  // Import (#682 §4.5): the dialog (a fresh one per opening: `importRun` is its key), and what
  // the last commit wrote.
  const [importing, setImporting] = useState(false);
  const [importRun, setImportRun] = useState(0);
  const [imported, setImported] = useState<number | null>(null);
  const items: (AlertRuleListItem & { readonly readAt: number })[] =
    rules.data?.pages.flatMap((p) => p.items.map((r) => ({ ...r, readAt: p.readAt }))) ?? [];
  const badge = items.some((r) => managedLabel(r.managedBy) !== null) ? BADGE : 0;
  const has = (c: keyof typeof ROOM): boolean =>
    c === 'silence' ? maySilence && width >= ROOM[c] : width >= ROOM[c] + badge;
  const columns = 3 + Object.keys(ROOM).filter((c) => has(c as keyof typeof ROOM)).length;
  const n = (v: number | undefined): string => (v === undefined ? '' : String(v));
  const listKeys: readonly string[] = RULE_LIST_KEYS;
  const editorSearch = contextSearchString(
    search,
    rest.filter(([k]) => !listKeys.includes(k)),
  );

  let body: JSX.Element;
  if (rules.isPending) {
    body = (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('app.loading')}
      </p>
    );
  } else if (rules.isLoadingError) {
    body = (
      <div className={cx(styles['failed'])} role="alert">
        <p>{ta('alerts.rules.failed')}</p>
        <Button onPress={() => void rules.refetch()}>{ta('alerts.rules.retry')}</Button>
      </div>
    );
  } else if (items.length === 0) {
    body = !anyFilter ? (
      <EmptyState title={ta('alerts.rules.empty')}>
        <p className={cx(pages['muted'])}>{ta('alerts.rules.emptyBody')}</p>
      </EmptyState>
    ) : (
      <EmptyState title={ta('alerts.rules.none')} />
    );
  } else {
    body = (
      <Section
        hue={HUES.rules}
        title={ta('alerts.rules.title')}
        isPadded
        count={
          <>
            {items.length}
            {rules.hasNextPage && '+'} ·{' '}
            <span data-read-at="">{ta('alerts.rules.asOf', { time: readAt() })}</span>
          </>
        }
      >
        <div className={cx(styles['ruleRoom'])}>
          <table
            className={cx(listTable, styles['ruleTable'])}
            aria-label={ta('alerts.rules.title')}
            data-narrow={width < NARROW ? '' : undefined}
            data-few={has('version') ? undefined : ''}
            data-managed={badge > 0 ? '' : undefined}
          >
            <thead>
              <tr>
                <th scope="col" className={cx(styles['colTitle'])}>
                  {ta('alerts.rules.columns.title')}
                </th>
                <th scope="col" className={cx(styles['colState'])}>
                  {ta('alerts.rules.columns.state')}
                </th>
                {has('evaluated') && (
                  <th scope="col" className={cx(styles['colEvaluated'])}>
                    {ta('alerts.rules.columns.evaluated')}
                  </th>
                )}
                {has('kind') && (
                  <th scope="col" className={cx(styles['colKind'])}>
                    {ta('alerts.rules.columns.kind')}
                  </th>
                )}
                <th scope="col" className={cx(styles['colSeverity'])}>
                  {ta('alerts.rules.columns.severity')}
                </th>
                {has('team') && (
                  <th scope="col" className={cx(styles['colTeam'])}>
                    {ta('alerts.rules.columns.team')}
                  </th>
                )}
                {has('links') && (
                  <th scope="col" className={cx(styles['colLinks'])}>
                    {ta('alerts.rules.columns.links')}
                  </th>
                )}
                {has('version') && (
                  <th scope="col" className={cx(styles['colVersion'])}>
                    {ta('alerts.rules.columns.version')}
                  </th>
                )}
                {has('updated') && (
                  <th scope="col" className={cx(styles['colUpdated'])}>
                    {ta('alerts.rules.columns.updated')}
                  </th>
                )}
                {has('silence') && (
                  <th scope="col" className={cx(styles['colSilence'])}>
                    <span className={cx(styles['srOnly'])}>
                      {ta('alerts.rules.columns.silence')}
                    </span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {items.map((r) => {
                const ms = Date.parse(r.updatedAt);
                const note = dataNote(r, r.readAt, timeZone);
                const managed = managedLabel(r.managedBy);
                const title = (
                  <Link
                    to={{ pathname: `/t/${tenant}/alerts/rules/${r.uid}`, search: editorSearch }}
                    className={cx(pages['rowLink'])}
                    title={r.title}
                    onPointerEnter={() => {
                      preloadRoute('alertRule');
                    }}
                    onFocus={() => {
                      preloadRoute('alertRule');
                    }}
                  >
                    {r.title}
                  </Link>
                );
                const row = (
                  <tr
                    data-rule-row={r.uid}
                    data-health={healthOf(r)}
                    className={cx(StateEncoding[healthOf(r)].className)}
                  >
                    <td className={cx(styles['colTitle'], litRow['lit'])}>
                      {managed === null ? (
                        title
                      ) : (
                        // The badge's tooltip shows below the row (#672): the title ellipsizes inside
                        // this line instead of the cell clipping it.
                        <span className={cx(styles['titleManaged'])}>
                          {title}
                          <span className={cx(styles['rowManaged'])} data-managed="">
                            <ManagedBadge label={managed} />
                          </span>
                        </span>
                      )}
                    </td>
                    <td>
                      <RuleStateTag rule={r} />
                    </td>
                    {has('evaluated') &&
                      (r.lastEvalAt === undefined || r.state === undefined ? (
                        <td className={cx(styles['meta'])} data-last-eval="">
                          {r.state === undefined ? '—' : ta('alerts.rules.never')}
                        </td>
                      ) : (
                        <td
                          className={cx(styles['meta'])}
                          data-last-eval=""
                          title={`${formatDate(r.lastEvalAt, timeZone)}, ${formatTime(r.lastEvalAt, timeZone)}`}
                        >
                          {relativeTime(r.lastEvalAt, r.readAt, timeZone)}
                        </td>
                      ))}
                    {has('kind') && (
                      <td>
                        <span className={cx(styles['kindTag'])} data-kind={r.kind}>
                          {kindLabel(r.kind)}
                        </span>
                      </td>
                    )}
                    <td>
                      <SeverityTag severity={r.severity} />
                    </td>
                    {has('team') && (
                      <td
                        className={cx(styles['meta'], styles['mono'])}
                        data-owner-team=""
                        title={r.ownerTeam}
                      >
                        {r.ownerTeam ?? '—'}
                      </td>
                    )}
                    {has('links') && (
                      <td>
                        <LinkCell links={r.links} />
                      </td>
                    )}
                    {has('version') && (
                      <td className={cx(styles['meta'], styles['mono'])}>
                        {ta('alerts.rules.version', { n: r.version })}
                      </td>
                    )}
                    {has('updated') && (
                      <td
                        className={cx(styles['meta'])}
                        data-relative-time=""
                        title={`${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)} · ${r.updatedBy.name}`}
                      >
                        {relativeTime(ms, r.readAt, timeZone)}
                      </td>
                    )}
                    {has('silence') && (
                      <td className={cx(styles['colSilence'])}>
                        <SilenceButton
                          as="icon"
                          onOpen={setSilencing}
                          target={{ rule: { uid: r.uid, title: r.title }, labels: {} }}
                        />
                      </td>
                    )}
                  </tr>
                );
                return (
                  <Fragment key={r.uid}>
                    {row}
                    {note !== null && (
                      <tr
                        className={cx(styles['noteRow'], StateEncoding[healthOf(r)].className)}
                        data-rule-note={r.uid}
                        data-health={healthOf(r)}
                      >
                        <td colSpan={columns} className={cx(litRow['lit'])}>
                          {note}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {rules.hasNextPage && (
          <div className={cx(styles['more'])}>
            <Button
              isDisabled={rules.isFetchingNextPage}
              onPress={() => void rules.fetchNextPage()}
            >
              {ta('alerts.rules.more')}
            </Button>
          </div>
        )}
      </Section>
    );
  }

  return (
    <div ref={page} className={cx(pages['page'], styles['rulesPage'])} data-page="rules">
      <Bar
        label={ta('alerts.rules.actions')}
        chosen={
          <>
            <ChipRow>
              <div className={cx(styles['find'])}>
                <FilterField
                  ref={searchRef}
                  label={ta('alerts.rules.search')}
                  hint={ta('alerts.rules.searchHint')}
                  text={text}
                  count={null}
                  onText={setText}
                  onClear={() => {
                    setText('');
                  }}
                  onDown={NOTHING}
                  onEnter={NOTHING}
                />
              </div>
              <SegmentedControl<LinkFacet>
                label={ta('alerts.rules.facets')}
                value={link}
                options={[
                  {
                    id: 'all',
                    label: ta('alerts.rules.all', {
                      n: facets === null ? '' : facets.linked + facets.standalone,
                    }).trim(),
                  },
                  {
                    id: 'linked',
                    label: ta('alerts.rules.linked', { n: n(facets?.linked) }).trim(),
                  },
                  {
                    id: 'standalone',
                    label: ta('alerts.rules.standalone', { n: n(facets?.standalone) }).trim(),
                  },
                  {
                    id: 'unlinked',
                    label: ta('alerts.rules.unlinked', { n: n(facets?.unlinked) }).trim(),
                  },
                  {
                    id: 'drifted',
                    label: ta('alerts.rules.drifted', { n: n(facets?.drifted) }).trim(),
                  },
                ]}
                onChange={(v) => {
                  ownSet({ link: v }, { replace: false });
                }}
              />
            </ChipRow>
            <div data-rule-filters="">
              <ChipRow>
                <FilterCombo
                  field="board"
                  label={ta('alerts.rules.boardFilter')}
                  placeholder={ta('alerts.rules.allBoards')}
                  value={board}
                  onChange={(v) => {
                    ownSet({ board: v }, { replace: false });
                  }}
                />
                <FilterCombo
                  field="team"
                  label={ta('alerts.rules.teamFilter')}
                  placeholder={ta('alerts.rules.allTeams')}
                  value={team}
                  onChange={(v) => {
                    ownSet({ team: v }, { replace: false });
                  }}
                />
                <FilterCombo
                  field="folder"
                  label={ta('alerts.rules.folderFilter')}
                  placeholder={ta('alerts.rules.allFolders')}
                  value={folder}
                  onChange={(v) => {
                    ownSet({ folder: v }, { replace: false });
                  }}
                />
                <Select<RuleListParams['kind']>
                  isChip
                  label={ta('alerts.rules.kindFilter')}
                  value={kind}
                  options={[
                    { id: 'all', label: ta('alerts.rules.kindOption.all') },
                    ...RULE_KINDS.map((k) => ({
                      id: k,
                      label: ta(`alerts.rules.kindOption.${k}`),
                    })),
                  ]}
                  onChange={(v) => {
                    ownSet({ kind: v }, { replace: false });
                  }}
                />
                <Select<RuleListParams['severity']>
                  isChip
                  label={ta('alerts.rules.severityFilter')}
                  value={severity}
                  options={[
                    { id: 'all', label: ta('alerts.rules.severityOption.all') },
                    ...RULE_SEVERITIES.map((s) => ({
                      id: s,
                      label: `${StateEncoding[severityState(s)].glyph} ${s}`,
                    })),
                  ]}
                  onChange={(v) => {
                    ownSet({ severity: v }, { replace: false });
                  }}
                />
                <Select<'all' | RuleState>
                  isChip
                  label={ta('alerts.rules.stateFilter')}
                  value={state}
                  options={[
                    { id: 'all', label: ta('alerts.rules.stateOption.all') },
                    ...RULE_STATES.map((s) => ({
                      id: s,
                      label: ta(`alerts.rules.stateOption.${s}`),
                    })),
                  ]}
                  onChange={(v) => {
                    ownSet({ state: v }, { replace: false });
                  }}
                />
                {filtered && (
                  <Button
                    variant="ghost"
                    onPress={() => {
                      ownSet(CLEARED, { replace: false });
                    }}
                  >
                    <Icon name="x" />
                    {ta('alerts.rules.clearFilters')}
                  </Button>
                )}
              </ChipRow>
            </div>
          </>
        }
        actions={
          <>
            {mayWrite && (
              <Button
                variant="ghost"
                onPress={() => {
                  setImported(null);
                  setImportRun((n) => n + 1);
                  setImporting(true);
                }}
              >
                <Icon name="import" />
                {ta('alerts.import.open')}
              </Button>
            )}
            <Button
              variant="ghost"
              isDisabled={exporting}
              onPress={() => {
                void exportRules();
              }}
            >
              <Icon name="square-arrow-out-up-right" />
              {ta('alerts.rules.export')}
            </Button>
            {mayWrite && (
              <ButtonLink
                variant="primary"
                to={{ pathname: `/t/${tenant}/alerts/rules/new`, search: editorSearch }}
                onPointerEnter={() => {
                  preloadRoute('alertRule');
                }}
              >
                <Icon name="plus" />
                {ta('alerts.rules.new')}
              </ButtonLink>
            )}
          </>
        }
      />
      {silencing !== null && (
        <SilenceDialog
          target={silencing}
          returnTo={() => {
            const links = [
              ...(page.current?.querySelectorAll<HTMLElement>('[data-rule-row] a') ?? []),
            ];
            const own = links.find(
              (a) =>
                a.closest<HTMLElement>('[data-rule-row]')?.dataset['ruleRow'] ===
                silencing.rule.uid,
            );
            return own ?? links[0] ?? searchRef.current;
          }}
          onClose={() => {
            setSilencing(null);
          }}
        />
      )}
      <ImportDialog
        key={importRun}
        isOpen={importing}
        onOpenChange={setImporting}
        onImported={setImported}
      />
      {exportError !== null && (
        <p className={cx(styles['cardError'])} role="alert">
          {exportError}
        </p>
      )}
      {imported !== null && (
        <p className={cx(styles['hint'])} role="status">
          {ta('alerts.import.done', { n: imported })}
        </p>
      )}
      {rules.isError && !rules.isLoadingError && (
        <div className={cx(styles['failed'])} role="alert">
          <p>{ta('alerts.rules.failed')}</p>
          <Button onPress={() => void rules.refetch()}>{ta('alerts.rules.retry')}</Button>
        </div>
      )}
      {body}
    </div>
  );
}
