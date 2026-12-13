/**
 * The rule editor (#528 §4; ALR-099, ALR-100, ALR-101, ALR-088): `alerts/rules/new` and
 * `alerts/rules/:uid`. The page holds the draft (`alerts/draft.ts`) against its saved base (dirty →
 * the leave guard and `beforeunload`), the texts each query last ran (the preview's), and the save
 * flows of §4.3: create (outcome unknown → no retry, Check Rules list; one Idempotency-Key per draft,
 * #629, so Create anyway of the same draft answers the rule it made), Save paused (#627 §4.2: the
 * same create with `?paused=true`, one write), save with `If-Match` (409 → load theirs or save
 * mine), Pause and Resume (the head's ETag moves, the draft is kept), pin through the pin route and
 * detach as a save of `links` only (`linkIntents.ts`; 409 → retried on the rule as it is now, at
 * most three more rounds) and delete. The backtest row (#627 §4.1, `RuleBacktest`) shows the rule's
 * backtest once its queries have run; a saved condition it cannot simulate shows the preview
 * instead. Errors of the client's checks and the server's `fields` share one summary and one target
 * map (§4.4). Mod+S saves. A rule managed from its source (#672, T11-019) shows its badge as a
 * banner, its fields are inert, its backtest is read-only, and Save, Delete, Pause, Resume, Pin,
 * Detach and Re-sync are off (Compare stays); a write refused as managed puts the badge's text in
 * the summary and reads the rule again, so a rule managed after it was opened locks too.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { Link, useBlocker, useLocation, useNavigate } from 'react-router';
import {
  draftFromExplore,
  draftFromSpec,
  emptyDraft,
  isDirty,
  OWNER_TEAM_KEY,
  specFromDraft,
  type QueryRef,
  type RuleDraft,
} from '../../alerts/draft';
import { newCreateKey } from '../../alerts/createKey';
import type { LinkIntent } from '../../alerts/links/pin';
import {
  candidateStepMs,
  fitsPreview,
  previewDraft,
  useRulePreviewRun,
} from '../../alerts/preview';
import { useRuleBacktest } from '../../alerts/useRuleBacktest';
import {
  isApiError,
  ReplayForbiddenError,
  RuleConflictError,
  RuleManagedError,
  type AlertRule,
  type FieldError,
} from '../../api/types';
import { managedLabel } from '../../alerts/managed';
import { useApi, useSession } from '../../app/providers';
import { t } from '../../i18n/t';
import { ta } from '../../alerts/t';
import { usePoliteAnnouncer } from '../../kit/announce';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { usePageTitle } from '../../shell/PageTitle';
import { useShellRoute } from '../../shell/useShellRoute';
import { useTimeContext } from '../../state/useTimeContext';
import { useIsLeaving } from '../../state/useLeaving';
import { isApplePlatform } from '../../theme/platform';
import { StateEncoding } from '../../theme/stateEncoding';
import pages from '../pages.module.css';
import styles from './Alerts.module.css';
import { ConditionBuilder } from './ConditionBuilder';
import { ErrorSummary, errorsByTarget, focusTarget } from './ErrorSummary';
import { LinkDriftDialog } from '../board/LinkDriftDialog';
import { runLinkIntent, type LinkNotice } from './linkIntents';
import { PinDialog } from './PinDialog';
import { ConflictDialog, DeleteDialog, LeaveGuard, UncertainCreate } from './RuleConflict';
import { RuleBacktest } from './RuleBacktest';
import { RulePreview } from './RulePreview';
import { RuleQueriesField } from './RuleQueriesField';
import { ManagedBadge } from './ManagedBadge';
import {
  BoardsCard,
  DetailsCard,
  NotificationsCard,
  RowsCard,
  RuleYamlCard,
} from './RuleSideCards';
import { SeriesMatcher } from './SeriesMatcher';
import { LinkChip } from './RulesPage';
import {
  clientChecks,
  navState,
  ownerTeamStored,
  textsOf,
  type EditorNavState,
  type Uncertain,
} from './ruleEditorState';

export function RuleEditorPage(): JSX.Element {
  const api = useApi();
  const { uid } = useShellRoute();
  const isNew = uid === undefined;
  const rule = useQuery({
    queryKey: ['alertRule', uid],
    queryFn: ({ signal }) => api.getAlertRule(uid ?? '', signal),
    enabled: !isNew,
    retry: false,
    staleTime: Infinity,
  });
  usePageTitle(isNew ? ta('alerts.editor.new') : (rule.data?.title ?? t('app.loading')));
  if (!isNew && rule.isPending) {
    return (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('app.loading')}
      </p>
    );
  }
  // Only a failed first load is the page's error: a later read that fails (after a refusal, #672)
  // keeps the editor and its draft, and says so inline.
  if (!isNew && rule.isError && rule.data === undefined) {
    const missing = isApiError(rule.error, 'notFound');
    return (
      <EmptyState title={ta(missing ? 'alerts.editor.notFound' : 'alerts.editor.loadFailed')}>
        <p className={cx(pages['muted'])}>{missing ? ta('alerts.editor.notFoundBody') : ''}</p>
      </EmptyState>
    );
  }
  return <RuleEditor key={uid ?? 'new'} initial={rule.data ?? null} />;
}

function RuleEditor({ initial }: { readonly initial: AlertRule | null }): JSX.Element {
  const api = useApi();
  const session = useSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { tenant } = useShellRoute();
  const { window: win } = useTimeContext();
  const root = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const announcer = usePoliteAnnouncer();
  const arrived = useMemo(() => navState(location.state), []); // eslint-disable-line react-hooks/exhaustive-deps

  const [head, setHead] = useState<AlertRule | null>(initial);
  // The rule as last read (#672): a refused write invalidates it, and a rule managed since it was
  // opened is read again with its managedBy.
  const live = useQuery({
    queryKey: ['alertRule', head?.uid],
    queryFn: ({ signal }) => api.getAlertRule(head?.uid ?? '', signal),
    enabled: head !== null,
    retry: false,
    staleTime: Infinity,
  });
  const [managedRefused, setManagedRefused] = useState(false);
  // A refusal as managed locks at once (review r1 #1): the 409 names no source, so until the rule
  // is read again the lock reads "Managed by its source".
  const managed =
    managedLabel((live.data ?? head)?.managedBy) ??
    (managedRefused ? { text: ta('alerts.managed.other'), propose: false } : null);
  const [draft, setDraft] = useState<RuleDraft>(() => {
    if (initial !== null) return draftFromSpec(initial.spec);
    const d = emptyDraft(tenant, session.defaultTenant, ownerTeamStored());
    return arrived.prefill === undefined ? d : draftFromExplore(d, arrived.prefill);
  });
  const [base, setBase] = useState<RuleDraft>(draft);
  const [runTexts, setRunTexts] = useState<Record<string, string>>(() =>
    initial !== null || arrived.prefill !== undefined ? textsOf(draft) : {},
  );
  const [saving, setSaving] = useState(false);
  /**
   * A pin, detach or create in flight: its answer replaces the draft (or leaves the page), so the
   * draft controls are inert and edits are refused until it settles (review r1 #3).
   */
  const [locked, setLocked] = useState(false);
  const lockedRef = useRef(false);
  const lock = (on: boolean): void => {
    lockedRef.current = on;
    setLocked(on);
  };
  const [submitted, setSubmitted] = useState(false);
  const [serverErrors, setServerErrors] = useState<readonly FieldError[]>([]);
  const [summaryTick, setSummaryTick] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState<AlertRule | null>(null);
  const [uncertain, setUncertain] = useState<Uncertain | null>(null);
  /**
   * Counts create attempts: the outcome-unknown panel is keyed on it, so a new attempt drops the
   * last search's answer (it says nothing of the new one) while the first attempt is kept
   * (review r3 R3-1).
   */
  const [attempts, setAttempts] = useState(0);
  /**
   * The draft's Idempotency-Key (#629): made at its first create and sent with every create of it.
   * Dropped when the server says it was sent with other content, so the next create is a new one.
   */
  const createKey = useRef<string | null>(null);
  const titleLockedRef = useRef(false);
  useEffect(() => {
    titleLockedRef.current = uncertain !== null;
  }, [uncertain]);
  const [pinOpen, setPinOpen] = useState(false);
  // A link's Compare or Re-sync dialog (#674 §4.4).
  const [linkDialog, setLinkDialog] = useState<{
    readonly board: string;
    readonly panel: string;
    readonly where: string;
    readonly view: 'compare' | 'resync';
  } | null>(null);
  const [linkNotice, setLinkNotice] = useState<LinkNotice>(null);
  // A pin whose outcome is not yet known (review r1 #1); null when none.
  const checking = linkNotice?.checking ?? null;
  const [deleting, setDeleting] = useState<{ error: string | null } | null>(null);
  const allowNav = useRef(false);
  /**
   * False once this editor is left (unmounted, or Discard changes confirmed): a create that
   * answers later still fills the cache but does not take the author back (review r5 R5-1).
   */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  /**
   * A late answer redirects only while this editor is mounted and the router, read live at that
   * moment, is neither elsewhere nor on its way elsewhere (review r8).
   */
  const isLeaving = useIsLeaving();
  const mayRedirect = (from: string): boolean => alive.current && !isLeaving(from);

  // The prefill and the saved version are read once; the history entry drops them (§3.5).
  useEffect(() => {
    if (arrived.saved !== undefined) {
      announcer.announce(
        ta(arrived.paused === true ? 'alerts.editor.savedPaused' : 'alerts.editor.saved', {
          n: arrived.saved,
        }),
      );
    }
    if (arrived.prefill !== undefined || arrived.saved !== undefined) {
      void navigate(
        { pathname: location.pathname, search: location.search },
        { replace: true, state: null },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);

  const dirty = isDirty(draft, base);
  const errors = useMemo(
    () => [...(submitted ? clientChecks(draft) : []), ...serverErrors],
    [submitted, draft, serverErrors],
  );
  const byTarget = useMemo(() => errorsByTarget(errors, draft), [errors, draft]);

  const draftRef = useRef(draft);
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const update = useCallback((patch: Partial<RuleDraft>) => {
    if (lockedRef.current) return;
    if (patch.title !== undefined && titleLockedRef.current) return;
    if (patch.queries !== undefined) {
      // A removed ref, or a ref added again, has run nothing: its last text goes (review r1 #4).
      const before = new Set(draftRef.current.queries.map((q) => q.ref));
      const after = new Set(patch.queries.map((q) => q.ref));
      const gone = new Set([
        ...[...before].filter((r) => !after.has(r)),
        ...[...after].filter((r) => !before.has(r)),
      ]);
      if (gone.size > 0) {
        setRunTexts((rt) =>
          Object.fromEntries(Object.entries(rt).filter(([r]) => !gone.has(r as QueryRef))),
        );
      }
    }
    setDraft((d) => {
      const next = { ...d, ...patch };
      // The condition's query is the draft's own: only the author changes it, and removing its
      // query falls back to the first one left (review r3 New 1). Nothing follows the last ref.
      const refs = next.queries.map((q) => q.ref);
      if (!refs.includes(next.condition.ref)) {
        return { ...next, condition: { ...next.condition, ref: refs[0] ?? 'A' } };
      }
      return next;
    });
  }, []);

  // The backtest (#627 §4.1): the run texts of every query, over 30 d (else 7 d or 1 d) ending when
  // the editor opened; the first link's board gives the Fired row.
  const binding = draft.tenant ?? session.defaultTenant;
  const runnable = draft.queries.every((q) => (runTexts[q.ref] ?? '') !== '');
  const backtestDraft = useMemo(
    () => (runnable ? previewDraft(draft, runTexts) : null),
    [runnable, draft, runTexts],
  );
  const firstLink = head?.spec.links?.[0];
  const bt = useRuleBacktest({
    draft,
    head,
    update,
    unit: undefined,
    fired: firstLink === undefined ? null : { board: firstLink.board },
    preview: backtestDraft,
    defaultSpan: 'widest',
    fetchUnsupported: false,
  });
  // The preview, only for a saved condition the backtest cannot simulate: on the page's window.
  const step = candidateStepMs(draft);
  const fits = step !== null && fitsPreview(win, step);
  const previewBody = bt.unsupported && fits ? backtestDraft : null;
  const preview = useRulePreviewRun(binding, previewBody, win);
  const previewTargets = useMemo(() => {
    // The backtest's refusal of the draft (or the preview's) targets its fields as a save's would.
    const e = preview.error ?? bt.run.error;
    if (!isApiError(e, 'invalid')) return new Map<string, string>();
    const fields = e.fields
      .filter((f) => f.pointer.startsWith('/draft'))
      .map((f) => ({ pointer: f.pointer.slice('/draft'.length), messageKey: f.messageKey }));
    return errorsByTarget(fields, draft);
  }, [preview.error, bt.run.error, draft]);
  const errorOf = useCallback(
    (key: string): string | null => byTarget.get(key) ?? previewTargets.get(key) ?? null,
    [byTarget, previewTargets],
  );

  useEffect(() => {
    if (summaryTick > 0) summaryRef.current?.focus();
  }, [summaryTick]);

  const onTenant = useCallback(
    (slug: string) => {
      if (lockedRef.current) return;
      setDraft((d) => {
        const rest: RuleDraft = { ...d };
        delete (rest as { tenant?: string }).tenant;
        return slug === session.defaultTenant ? rest : { ...rest, tenant: slug };
      });
    },
    [session.defaultTenant],
  );
  const onRun = useCallback((ref: QueryRef, text: string) => {
    if (lockedRef.current) return;
    setRunTexts((r) => ({ ...r, [ref]: text }));
  }, []);

  const rulesPath = { pathname: `/t/${tenant}/alerts/rules`, search: location.search };

  /** The saved rule as the new head; with `reset` the draft and base become its spec. */
  const accept = (r: AlertRule, reset: boolean): void => {
    setHead(r);
    // Saves, pins and detaches land here. To be tied to the issuing session once #60 lands
    // (sessions deferred: one fixed local principal, no sign-out).
    queryClient.setQueryData(['alertRule', r.uid], r);
    void queryClient.invalidateQueries({ queryKey: ['alertRules'] });
    if (reset) {
      const d = draftFromSpec(r.spec);
      setDraft(d);
      setBase(d);
      setRunTexts(textsOf(d));
    }
  };
  /**
   * The read that resolves an unresolved pin (review r1 #1) as the head. Editing is open while the
   * pin is unresolved (review r2 #1): a clean draft takes the whole head; a dirty one keeps every
   * edit and takes only the head's links (draft and base alike, so they add no change of their
   * own), while the head brings the version and ETag a save is checked against (409 → the
   * conflict dialog).
   */
  const reconcile = (r: AlertRule): void => {
    if (!dirty) {
      accept(r, true);
      return;
    }
    accept(r, false);
    const links = r.spec.links ?? [];
    setDraft((d) => ({ ...d, links }));
    setBase((b) => ({ ...b, links }));
  };
  // An unresolved pin (review r1 #1): a read of the rule that answers after the pin's (a refetch of
  // its query) becomes the head and resolves it.
  const acceptRef = useRef(reconcile);
  useEffect(() => {
    acceptRef.current = reconcile;
  });
  useEffect(() => {
    if (checking === null || live.data === undefined || live.dataUpdatedAt <= checking.since) {
      return;
    }
    acceptRef.current(live.data);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the read's answer resolves the pin
    setLinkNotice({ text: ta('alerts.boards.pinUnknown') });
  }, [checking, live.data, live.dataUpdatedAt]);

  /** A write refused as managed from its source (T11-019): said in the summary, the rule read again. */
  const refusedManaged = (): void => {
    setManagedRefused(true);
    setSummaryTick((n) => n + 1);
    if (head !== null) void queryClient.invalidateQueries({ queryKey: ['alertRule', head.uid] });
  };

  const failed = (e: unknown, create: Uncertain | null): void => {
    if (e instanceof RuleManagedError) {
      refusedManaged();
      return;
    }
    if (e instanceof RuleConflictError) {
      setConflict(e.current);
      return;
    }
    if (isApiError(e, 'invalid') && e.fields.length === 0) {
      // A refusal without fields (a 413: the body is too large, #527).
      setMessage(ta('alerts.editor.failed', { message: e.message }));
      return;
    }
    if (isApiError(e, 'invalid')) {
      setSubmitted(true);
      setServerErrors(e.fields);
      setSummaryTick((n) => n + 1);
      return;
    }
    if (isApiError(e, 'scopeDenied')) {
      setMessage(ta('alerts.editor.scopeDenied'));
      return;
    }
    if (e instanceof ReplayForbiddenError) {
      // The lost attempt was saved, but its rule can no longer be read (#527).
      setMessage(ta('alerts.savedHidden'));
      return;
    }
    if (
      create !== null &&
      isApiError(e, 'conflict') &&
      e.detail.hint?.['reason'] === 'idempotency_key_reused'
    ) {
      // An earlier create of this draft, with other content, may have been committed (#629).
      createKey.current = null;
      setUncertain((u) => u ?? create);
      setMessage(ta('alerts.editor.keyReused'));
      return;
    }
    if (isApiError(e, 'busy')) {
      const after = e.detail.hint?.['retryAfter'];
      setMessage(
        typeof after === 'string'
          ? ta('alerts.editor.busy', { s: after })
          : ta('alerts.editor.busyNow'),
      );
      return;
    }
    // A create whose answer was lost may have been committed (§4.3): never retried by itself.
    // An earlier unknown attempt stays the one searched for (review r2 R1-1).
    if (create !== null && !isApiError(e, 'notFound')) {
      setUncertain((u) => u ?? create);
      return;
    }
    setMessage(
      isApiError(e, 'unavailable')
        ? ta('alerts.editor.unavailable')
        : ta('alerts.editor.failed', { message: e instanceof Error ? e.message : String(e) }),
    );
  };

  const saveEdit = async (h: AlertRule, etag: string, d: RuleDraft): Promise<void> => {
    setSaving(true);
    try {
      const r = await api.saveAlertRule(h.uid, etag, specFromDraft(d));
      accept(r.rule, false);
      setBase(d);
      setSubmitted(false);
      setServerErrors([]);
      announcer.announce(
        r.changed
          ? ta('alerts.editor.saved', { n: r.rule.version })
          : ta('alerts.editor.noChanges'),
      );
    } catch (e) {
      failed(e, null);
    } finally {
      setSaving(false);
    }
  };

  /** A create of `d`; `paused` creates it paused in the same write (Save paused, #627 §4.2). */
  const create = async (d: RuleDraft, paused: boolean): Promise<void> => {
    const spec = specFromDraft(d);
    const attemptAt = Date.now();
    const from = location.pathname;
    setSaving(true);
    lock(true);
    setAttempts((n) => n + 1);
    // `uncertain` stays until a create succeeds: a refused or lost Create anyway says nothing of
    // the first attempt, so Save stays off (review r2 R1-1).
    try {
      createKey.current ??= newCreateKey();
      const r = await api.createAlertRule(
        spec,
        createKey.current,
        ...(paused ? [{ paused: true as const }] : []),
      );
      try {
        localStorage.setItem(OWNER_TEAM_KEY, spec.ownerTeam);
      } catch {
        // Storage is optional: the owner team is only a default.
      }
      // Kept after the author navigates away. Sessions are deferred (#60, one fixed local
      // principal, no sign-out); once they land, this write must be tied to the session that sent
      // the request and dropped when it has ended.
      // A replay (#629) is the first create's answer as it was: the rule is read afresh instead (it
      // may have been edited or deleted since; a deleted one is the page's not-found).
      if (r.replayed === true) queryClient.removeQueries({ queryKey: ['alertRule', r.uid] });
      else queryClient.setQueryData(['alertRule', r.uid], r);
      void queryClient.invalidateQueries({ queryKey: ['alertRules'] });
      if (!mayRedirect(from)) return;
      allowNav.current = true;
      void navigate(
        { pathname: `/t/${tenant}/alerts/rules/${r.uid}`, search: location.search },
        {
          replace: true,
          state: {
            saved: r.version,
            ...(paused ? { paused: true as const } : {}),
          } satisfies EditorNavState,
        },
      );
    } catch (e) {
      failed(e, { attemptAt, title: spec.title, paused });
    } finally {
      setSaving(false);
      lock(false);
    }
  };

  /** The client's checks of the draft; false (and the summary focused) when they refuse. */
  const checked = (): boolean => {
    const client = clientChecks(draft);
    if (client.length === 0) return true;
    setSubmitted(true);
    setServerErrors([]);
    setSummaryTick((n) => n + 1);
    return false;
  };

  const save = (): void => {
    // While a create's outcome is unknown only Create anyway posts again (§4.3, review r1 #1); a
    // managed rule takes no save (#672).
    if (saving || uncertain !== null || managed !== null) return;
    setMessage(null);
    if (!checked()) return;
    if (head === null) void create(draft, false);
    else void saveEdit(head, head.etag, draft);
  };
  /** Save paused (#627 §4.2): a new rule only, created paused in one write. */
  const savePaused = (): void => {
    if (saving || uncertain !== null || managed !== null || head !== null) return;
    setMessage(null);
    if (checked()) void create(draft, true);
  };
  /** Create anyway re-posts with the same key and the same paused flag (§4.2). */
  const createAnyway = (): void => {
    if (saving) return;
    setMessage(null);
    if (checked()) void create(draft, uncertain?.paused === true);
  };

  /** Pause or Resume (#616, #627 §4.2): the head's ETag moves; the draft and its base are kept. */
  const setPaused = async (h: AlertRule, paused: boolean): Promise<void> => {
    if (saving || lockedRef.current) return;
    setSaving(true);
    setMessage(null);
    try {
      const r = paused
        ? await api.pauseAlertRule(h.uid, h.etag)
        : await api.resumeAlertRule(h.uid, h.etag);
      accept(r.rule, false);
      announcer.announce(ta(paused ? 'alerts.editor.pausedNow' : 'alerts.editor.resumedNow'));
    } catch (e) {
      failed(e, null);
    } finally {
      setSaving(false);
    }
  };
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });

  // Mod+S saves (§4.5); inert while saving.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // The leave guard (§4.2).
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !allowNav.current && dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!dirty) return undefined;
    const onUnload = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [dirty]);

  /** Read the rule again for an unresolved pin: only the read, never the pin (review r1 #1). */
  const readAgain = async (): Promise<void> => {
    if (head === null || checking === null || saving) return;
    setSaving(true);
    try {
      reconcile(await api.getAlertRule(head.uid));
      setLinkNotice({ text: ta('alerts.boards.pinUnknown') });
    } catch {
      // Still unknown: the notice stays, and so does the block on pins and detaches.
      setLinkNotice({ text: ta('alerts.boards.pinChecking'), checking });
    } finally {
      setSaving(false);
    }
  };

  /** A pin or detach (§4.3, `runLinkIntent`): the draft is locked until it settles. */
  const runIntent = async (intent: LinkIntent, boardTitle: string): Promise<void> => {
    // An unresolved pin (its answer and the read after it lost) runs nothing more (review r1 #1).
    if (head === null || dirty || saving || checking !== null) return;
    setSaving(true);
    lock(true);
    setLinkNotice(null);
    try {
      setLinkNotice(
        await runLinkIntent(
          {
            api,
            tenant,
            head,
            accept,
            refusedManaged,
            managedText: () => managed?.text ?? ta('alerts.managed.other'),
            announce: (text) => {
              announcer.announce(text);
            },
            invalidate: (queryKey) => {
              void queryClient.invalidateQueries({ queryKey });
            },
          },
          intent,
          boardTitle,
        ),
      );
    } finally {
      setSaving(false);
      lock(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (head === null) return;
    const from = location.pathname;
    setSaving(true);
    try {
      await api.deleteAlertRule(head.uid, head.etag);
      // See create: to be tied to the issuing session once #60 lands.
      queryClient.removeQueries({ queryKey: ['alertRule', head.uid] });
      void queryClient.invalidateQueries({ queryKey: ['alertRules'] });
      // Left while the delete was in flight: the author's destination stands (review r6 R6-1).
      if (!mayRedirect(from)) return;
      allowNav.current = true;
      void navigate(rulesPath);
    } catch (e) {
      if (e instanceof RuleManagedError) refusedManaged();
      setDeleting({
        error:
          e instanceof RuleConflictError
            ? ta('alerts.editor.deleteConflict')
            : e instanceof RuleManagedError
              ? (managed?.text ?? ta('alerts.managed.other'))
              : ta('alerts.editor.failed', { message: e instanceof Error ? e.message : String(e) }),
      });
    } finally {
      setSaving(false);
    }
  };

  const savedSpec = head?.spec ?? null;
  const linkCount = savedSpec?.links?.length ?? 0;
  const blocked =
    managed !== null
      ? managed.text
      : head === null
        ? ta('alerts.boards.newFirst')
        : checking !== null
          ? ta('alerts.boards.pinChecking')
          : dirty
            ? ta('alerts.boards.saveFirst')
            : null;
  const notes = managedRefused && managed !== null ? [managed.text] : [];
  const mod = isApplePlatform(navigator) ? '⌘' : 'Ctrl';

  return (
    <div ref={root} className={cx(styles['editor'])} data-rule-editor="">
      <div className={cx(styles['editorHead'])}>
        <LinkChip count={linkCount} />
        <span className={cx(styles['version'])}>
          {head === null
            ? ta('alerts.editor.unsaved')
            : ta('alerts.editor.version', { n: head.version, who: head.updatedBy.name })}
        </span>
        {head?.paused === true && (
          <span
            className={cx(styles['chip'], styles['chipState'], StateEncoding.unknown.className)}
            data-paused-chip=""
          >
            {ta('alerts.editor.pausedChip')}
          </span>
        )}
        <span className={cx(styles['spacer'])} />
        {head !== null && (
          <MenuTrigger>
            <IconButton icon="ellipsis" aria-label={ta('alerts.editor.menu')} />
            <Popover placement="bottom end">
              <Menu aria-label={ta('alerts.editor.menu')}>
                <MenuItem
                  id={head.paused ? 'resume' : 'pause'}
                  isDisabled={managed !== null || saving || locked}
                  onAction={() => {
                    void setPaused(head, !head.paused);
                  }}
                >
                  {ta(head.paused ? 'alerts.editor.resume' : 'alerts.editor.pause')}
                </MenuItem>
                <MenuItem
                  id="delete"
                  isDisabled={managed !== null}
                  onAction={() => {
                    setDeleting({ error: null });
                  }}
                >
                  {ta('alerts.editor.delete')}
                </MenuItem>
              </Menu>
            </Popover>
          </MenuTrigger>
        )}
      </div>
      {managed !== null && (
        <div className={cx(styles['managedBanner'])} data-managed-banner="">
          <ManagedBadge label={managed} />
        </div>
      )}
      {live.isRefetchError && (
        <p className={cx(styles['hint'])} role="status" data-reload-failed="">
          {ta('alerts.editor.reloadFailed')}
        </p>
      )}
      {(errors.length > 0 || notes.length > 0) && (
        <ErrorSummary
          ref={summaryRef}
          notes={notes}
          errors={errors}
          draft={draft}
          onGo={(key) => {
            focusTarget(root.current, key);
          }}
        />
      )}
      {uncertain !== null && (
        <UncertainCreate
          key={attempts}
          title={uncertain.title}
          attemptAt={uncertain.attemptAt}
          tenant={tenant}
          search={location.search}
          busy={saving}
          onCreateAnyway={createAnyway}
        />
      )}
      <div
        className={cx(styles['editorGrid'])}
        inert={locked}
        aria-busy={locked}
        data-locked={locked ? '' : undefined}
      >
        <div
          className={cx(styles['mainCol'])}
          inert={managed !== null}
          data-managed={managed === null ? undefined : ''}
        >
          <RuleQueriesField
            draft={draft}
            binding={binding}
            tenants={session.tenants.map((x) => x.slug)}
            defaultTenant={session.defaultTenant}
            runTexts={runTexts}
            onRun={onRun}
            onChange={update}
            onTenant={onTenant}
            errorOf={errorOf}
          />
          <ConditionBuilder draft={draft} onChange={update} errorOf={errorOf} />
          {arrived.prefill !== undefined && (
            <SeriesMatcher
              {...(arrived.prefill.entityId === undefined
                ? {}
                : { entityId: arrived.prefill.entityId })}
              {...(arrived.prefill.series === undefined
                ? {}
                : { labels: arrived.prefill.series.labels })}
              keep={draft.keep}
              onKeep={(keep) => {
                update({ keep });
              }}
            />
          )}
        </div>
        <div className={cx(styles['sideCol'])}>
          {/* With the main column, the managed rule's locked controls (#672 §4.3). */}
          <div
            className={cx(styles['managedLock'])}
            inert={managed !== null}
            data-managed={managed === null ? undefined : ''}
          >
            <DetailsCard
              draft={draft}
              onChange={update}
              errorOf={errorOf}
              titleLocked={uncertain !== null}
            />
            <RowsCard draft={draft} onChange={update} errorOf={errorOf} />
            <NotificationsCard
              notify={draft.notify}
              onNotify={(notify) => {
                update({ notify });
              }}
            />
          </div>
          <BoardsCard
            tenant={tenant}
            spec={savedSpec}
            head={head}
            blocked={blocked}
            managed={managed !== null}
            busy={saving}
            errorOf={errorOf}
            onPin={() => {
              setPinOpen(true);
            }}
            onDetach={(board, panel, where) => {
              void runIntent({ kind: 'detach', board, panel }, where.split(' › ')[0] ?? board);
            }}
            onDetachAll={() => {
              void runIntent({ kind: 'detachAll' }, '');
            }}
            onCompare={(board, panel, where) => {
              setLinkDialog({ board, panel, where, view: 'compare' });
            }}
            onResync={(board, panel, where) => {
              setLinkDialog({ board, panel, where, view: 'resync' });
            }}
            notice={
              linkNotice === null ? null : (
                <p className={cx(styles['linkNotice'])} role="status">
                  {linkNotice.text}
                  {linkNotice.checking !== undefined && (
                    <Button
                      variant="ghost"
                      isDisabled={saving}
                      onPress={() => {
                        void readAgain();
                      }}
                    >
                      {ta('alerts.boards.readAgain')}
                    </Button>
                  )}
                  {linkNotice.again !== undefined && (
                    <Button
                      variant="ghost"
                      onPress={() => {
                        const again = linkNotice.again;
                        if (again !== undefined) void runIntent(again, '');
                      }}
                    >
                      {ta(
                        linkNotice.again.kind === 'pin'
                          ? 'alerts.boards.pinAgain'
                          : 'alerts.boards.detachAgain',
                      )}
                    </Button>
                  )}
                </p>
              )
            }
          />
          <RuleYamlCard head={head} />
        </div>
        <div className={cx(styles['previewRow'])}>
          <RuleBacktest
            bt={bt}
            title={draft.title}
            severity={draft.severity}
            readOnly={managed !== null || locked}
          />
          {bt.unsupported && (
            <RulePreview
              draft={draft}
              data={preview.data}
              error={
                step !== null && !fits ? new Error(ta('alerts.preview.tooLong')) : preview.error
              }
              fetching={preview.fetching}
              runnable={runnable}
              candidateStepMs={step}
            />
          )}
        </div>
      </div>
      <footer className={cx(styles['footer'])} data-rule-footer="">
        <p className={cx(styles['footerMessage'])} role="status">
          {message ??
            (locked
              ? ta('alerts.editor.locked')
              : saving
                ? ta('alerts.editor.saving')
                : head === null
                  ? ta('alerts.editor.draftNew')
                  : dirty
                    ? ta('alerts.editor.draftDirty')
                    : ta('alerts.editor.draftClean', { n: head.version }))}
        </p>
        <Link to={rulesPath} className={cx(styles['secondaryLink'])}>
          {ta('alerts.editor.cancel')}
        </Link>
        {head === null && (
          <Button
            isDisabled={saving || uncertain !== null || managed !== null}
            onPress={savePaused}
          >
            {ta('alerts.editor.savePaused')}
          </Button>
        )}
        <Button
          variant="primary"
          isDisabled={saving || uncertain !== null || managed !== null}
          onPress={save}
          aria-keyshortcuts={isApplePlatform(navigator) ? 'Meta+S' : 'Control+S'}
        >
          {ta('alerts.editor.save')}
          <kbd className={cx(styles['kbd'])} aria-hidden="true">
            {ta('alerts.editor.saveHint', { mod })}
          </kbd>
        </Button>
      </footer>
      <div className={cx(styles['srOnly'])} aria-live="polite">
        {announcer.text}
      </div>
      {conflict !== null && (
        <ConflictDialog
          current={conflict}
          busy={saving}
          onClose={() => {
            setConflict(null);
          }}
          onLoad={() => {
            accept(conflict, true);
            setConflict(null);
          }}
          onSaveMine={() => {
            const c = conflict;
            setConflict(null);
            void saveEdit(c, c.etag, draft);
          }}
        />
      )}
      {linkDialog !== null && head !== null && (
        <LinkDriftDialog
          uid={head.uid}
          {...linkDialog}
          resyncBlocked={blocked}
          onResynced={(r, message) => {
            accept(r, true);
            announcer.announce(message);
          }}
          onClose={() => {
            setLinkDialog(null);
          }}
        />
      )}
      {pinOpen && savedSpec !== null && (
        <PinDialog
          tenant={tenant}
          spec={savedSpec}
          {...(head?.managedBy === undefined ? {} : { managedBy: head.managedBy })}
          onCancel={() => {
            setPinOpen(false);
          }}
          onPin={(target, boardTitle) => {
            setPinOpen(false);
            void runIntent({ kind: 'pin', target }, boardTitle);
          }}
        />
      )}
      {deleting !== null && (
        <DeleteDialog
          busy={saving}
          error={deleting.error}
          onClose={() => {
            setDeleting(null);
          }}
          onDelete={() => void remove()}
        />
      )}
      {blocker.state === 'blocked' && (
        <LeaveGuard
          onKeep={() => {
            blocker.reset();
          }}
          onDiscard={() => {
            alive.current = false;
            blocker.proceed();
          }}
        />
      )}
    </div>
  );
}
