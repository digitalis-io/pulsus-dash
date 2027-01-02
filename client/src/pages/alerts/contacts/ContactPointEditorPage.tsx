/**
 * The contact point editor (#763; ALR-060 to ALR-063): name, integrations, delivery, roles, health
 * and what uses it, on one page. The draft, with any typed secret, is this component's state and
 * nothing else's: it leaves in the save's body only, and the save's answer replaces it.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCan } from '../../../app/can';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { MenuTrigger } from 'react-aria-components';
import { Link, useLocation, useNavigate } from 'react-router';
import {
  ContactConflictError,
  isApiError,
  type ContactPoint,
  type ContactPointSummary,
} from '../../../api/types';
import { HUES } from '../../../alerts/hues';
import {
  checkDraft,
  draftOf,
  isUnsupported,
  MAX_INTEGRATIONS,
  newDraft,
  newIntegration,
  onlyMoved,
  opensIncidents,
  rebase,
  ROLES,
  sameDraft,
  settingsOf,
  toBody,
  type ContactDraft,
  type IntegrationDraft,
  type Role,
} from '../../../alerts/contacts/draft';
import {
  barsHeartbeat,
  mapErrors,
  roleError,
  withoutField,
  type ContactError,
} from '../../../alerts/contacts/errors';
import {
  isActive,
  randomId,
  sameValue,
  secretAt,
  type FormValue,
} from '../../../alerts/contacts/form';
import { incidentNames, KINDS, kindOf, type KindDef } from '../../../alerts/contacts/kinds';
import { needed, savedStatus } from '../../../alerts/contacts/secret';
import {
  belongsToExtras,
  refusedText,
  resultText,
  type TestText,
} from '../../../alerts/contacts/testResult';
import { tc, type ContactsMessageId } from '../../../alerts/contacts/t';
import { useApi } from '../../../app/providers';
import { formatDate, formatTime } from '../../../i18n/format';
import { t } from '../../../i18n/t';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { Bar, ChipRow } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ModalDialog } from '../../../kit/Dialog';
import { EmptyState } from '../../../kit/EmptyState';
import { Icon } from '../../../kit/Icon';
import { inTextField } from '../../../kit/inTextField';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';
import { TextField } from '../../../kit/TextField';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { useArrival } from '../../../state/useArrival';
import { useIsLeaving } from '../../../state/useLeaving';
import { useTimeContext } from '../../../state/useTimeContext';
import { relativeTime } from '../shared/relativeTime';
import { isApplePlatform } from '../../../theme/platform';
import pages from '../../pages.module.css';
import { FormSection } from '../shared/FormSection';
import { FormErrorSummary } from '../shared/FormErrorSummary';
import { KindIcon } from '../shared/KindIcon';
import { CONTACT_POINTS_KEY, useContactPoints } from '../shared/useContactPoints';
import { routesText, rulesText } from '../shared/UsedByList';
import { useUnsavedGuard } from '../shared/useUnsavedGuard';
import { ConflictDialog } from './ConflictDialog';
import styles from './Contacts.module.css';
import { DeleteContactPoint } from './DeleteContactPoint';
import { IntegrationCard, type TestRun } from './IntegrationCard';
import { MoveRole } from './MoveRole';
import { DeliveryCard, HealthCard, PROVISIONED, RolesCard, UsedByCard } from './SideCards';

/** What a create hands to the page of the new contact point, read once and cleared. */
interface Arrival {
  readonly saved?: number;
  /** The integration to send a test through. */
  readonly run?: string;
}

function arrivalOf(state: unknown): Arrival {
  return typeof state === 'object' && state !== null ? state : {};
}

/** The one provisioned contact point the operator may delete here (T19 §4.6). */
const HEARTBEAT_OWNER = 'provisioning:heartbeat';

const HTTPS = 'contact.url.https_required';
/** The refusals of a kept secret that only typing it again settles. */
const AGAIN: ReadonlySet<string> = new Set(['contact.secret.rebind_required', HTTPS]);

/** Focuses the first control of a field (`uid|pointer`), or the element itself; false: no such field. */
function focusField(root: HTMLElement | null, field: string): boolean {
  const at = root?.querySelector<HTMLElement>(`[data-field="${field}"]`);
  const control = at?.querySelector<HTMLElement>(
    'input:not([type="hidden"]):not(:disabled), textarea, button:not(:disabled)',
  );
  (control ?? at)?.focus();
  return at != null;
}

const reasonOf = (e: unknown): unknown => (isApiError(e) ? e.detail.hint?.['reason'] : undefined);

export function ContactPointEditorPage(): JSX.Element {
  const api = useApi();
  const { uid, tenant } = useShellRoute();
  const { search } = useTimeContext();
  const point = useQuery({
    queryKey: ['contactPoint', uid],
    queryFn: ({ signal }) => api.getContactPoint(uid ?? '', signal),
    enabled: uid !== undefined,
    retry: false,
    staleTime: Infinity,
    // Read afresh each time the page opens: an old version would only conflict.
    gcTime: 0,
  });
  usePageTitle(
    uid === undefined ? tc('contacts.editor.new') : (point.data?.name ?? t('app.loading')),
  );
  // The entry a create fills outlives `gcTime: 0`: it goes when the page does. A tick later, so an
  // effect replayed in development keeps it.
  const queryClient = useQueryClient();
  useEffect(
    () => () => {
      setTimeout(() => {
        queryClient.removeQueries({ queryKey: ['contactPoint', uid], type: 'inactive' });
      }, 0);
    },
    [queryClient, uid],
  );
  if (uid !== undefined && point.isPending) {
    return (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('app.loading')}
      </p>
    );
  }
  if (uid !== undefined && point.data === undefined) {
    const missing = isApiError(point.error, 'notFound');
    return (
      <EmptyState title={tc(missing ? 'contacts.editor.notFound' : 'contacts.editor.loadFailed')}>
        {missing && <p className={cx(pages['muted'])}>{tc('contacts.editor.notFoundBody')}</p>}
        <div className={cx(styles['line'])}>
          {!missing && (
            <Button onPress={() => void point.refetch()}>{tc('contacts.list.retry')}</Button>
          )}
          <Link
            className={cx(styles['link'])}
            to={{
              pathname: `/t/${tenant}/alerts/contact-points`,
              search: contextSearchString(search),
            }}
          >
            {tc('contacts.editor.back')}
          </Link>
        </div>
      </EmptyState>
    );
  }
  return <Editor key={uid ?? 'new'} initial={point.data ?? null} readAt={point.dataUpdatedAt} />;
}

function Editor({
  initial,
  readAt,
}: {
  readonly initial: ContactPoint | null;
  /** When `initial` was read: "now" for its health, which the time bar's anchor is not. */
  readonly readAt: number;
}): JSX.Element {
  const api = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { tenant } = useShellRoute();
  const { search, timeZone } = useTimeContext();
  const announcer = usePoliteAnnouncer();
  const isLeaving = useIsLeaving();
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  // How high the row over the page is, for the heads that stop below it.
  useLayoutEffect(() => {
    const el = bar.current;
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = (): void => {
      root.current?.style.setProperty('--bar-px', String(el.offsetHeight));
    };
    read();
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => {
      o.disconnect();
    };
  }, []);
  const summary = useRef<HTMLDivElement>(null);
  const list = useContactPoints();

  const [draft, setDraft] = useState<ContactDraft>(() =>
    initial === null ? newDraft() : draftOf(initial),
  );
  /** The draft without the user's changes. */
  const [clean, setClean] = useState(draft);
  /** The contact point before this page's last save: a secret it replaced says so. */
  const [before, setBefore] = useState<ContactPoint | null>(null);
  const [errors, setErrors] = useState<readonly ContactError[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(draft.integrations.length === 1 ? draft.integrations.map((i) => i.uid) : []),
  );
  const [advanced, setAdvanced] = useState<ReadonlySet<string>>(new Set());
  const [tests, setTests] = useState<Readonly<Record<string, TestRun>>>({});
  const [conflict, setConflict] = useState<ContactPoint | null>(null);
  const [deleting, setDeleting] = useState(false);
  /** The role being moved here, and who had it when that was asked. */
  const [moving, setMoving] = useState<{ role: Role; holder: ContactPointSummary } | null>(null);
  const [removing, setRemoving] = useState<IntegrationDraft | null>(null);
  const [refusedAsManaged, setRefusedAsManaged] = useState(false);
  /** Where the focus goes after the next render: the error summary, or a field (`uid|pointer`). */
  const [focus, setFocus] = useState<{ readonly field: string | null } | null>(null);

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const draftRef = useRef(draft);
  const cleanRef = useRef(clean);
  useEffect(() => {
    draftRef.current = draft;
    cleanRef.current = clean;
  });
  /** The saves started: a reload that answers after one is out of date. */
  const sends = useRef(0);
  /** Where the focus was when a save took the form. */
  const held = useRef<{ readonly el: HTMLElement; readonly field: string | undefined } | null>(
    null,
  );
  /** Raised by a save or a reload: a test's late answer is no longer about what is shown. */
  const generation = useRef(0);
  /** An earlier create that may have landed: its answer was lost or a 5xx. */
  const lostCreate = useRef(false);

  const { base } = draft;
  const managedBy = base?.managedBy?.startsWith(PROVISIONED) === true ? base.managedBy : null;
  const mayWrite = useCan('alert.contact.write');
  const managed = managedBy !== null || refusedAsManaged;
  const readOnly = managed || !mayWrite;
  // A role lost meanwhile keeps the changes (#60).
  const dirty = !managed && !sameDraft(draft, clean);
  const guard = useUnsavedGuard(dirty, tc('contacts.leave.body'));

  // First use (§4.2): without a default contact point nothing is delivered, so the first is one. That
  // is decided once, by the first list read here: a later one, read again on a return to the tab, may
  // hold this very contact point, and changes nothing in the form.
  const [rolesSet, setRolesSet] = useState(false);
  const preset =
    base === null &&
    list.data !== undefined &&
    !list.data.truncated &&
    !list.data.items.some((p) => p.isDefault && p.uid !== draft.uid);
  const [presetNow, setPresetNow] = useState(false);
  if (preset !== presetNow && base === null && !rolesSet) {
    setPresetNow(preset);
    const withDefault = (d: ContactDraft): ContactDraft => ({
      ...d,
      roles: { ...d.roles, isDefault: preset },
    });
    setDraft(withDefault);
    setClean(withDefault);
  }
  if (!rolesSet && list.isSuccess && list.isFetchedAfterMount) setRolesSet(true);

  /** Whose incidents and alerts stay open once the removed integrations are saved. */
  const left = incidentNames(
    (base?.integrations ?? []).filter((b) => !draft.integrations.some((i) => i.uid === b.uid)),
  );

  const usedBy = useQuery({
    queryKey: ['contactPointUsedBy', base?.uid],
    queryFn: ({ signal }) => api.contactPointUsedBy(base?.uid ?? '', signal),
    enabled: base !== null,
    refetchOnWindowFocus: 'always',
    retry: false,
  });

  /** The errors still on the page: not those of a removed card, a field no longer in the form or a refusal it caused. */
  const live = useMemo(
    () =>
      errors.filter((e) => {
        if (e.uid === null) return !barsHeartbeat(e.key) || opensIncidents(draft);
        const i = draft.integrations.find((x) => x.uid === e.uid);
        if (i === undefined) return false;
        const f = kindOf(i.kind)?.fields.find((x) => x.pointer === e.field || x.pair === e.field);
        return f === undefined || i.form === null || isActive(f, i.form);
      }),
    [errors, draft],
  );

  useEffect(() => {
    if (focus === null) return;
    if (focus.field === null) {
      summary.current?.focus();
      return;
    }
    focusField(root.current, focus.field);
  }, [focus]);

  // A save makes the form inert, and may replace the field it was called from: once the form is
  // free, a lost focus goes back to where it was, or to what took its place.
  const waiting = busy || conflict !== null;
  useEffect(() => {
    if (waiting || held.current === null) return;
    const { el, field } = held.current;
    held.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    if (el.isConnected && !el.matches(':disabled')) el.focus();
    else if (field === undefined || !focusField(root.current, field)) {
      focusField(root.current, '|/name');
    }
  });

  const go = (e: ContactError): void => {
    const { uid } = e;
    if (uid !== null) {
      setOpen((o) => new Set(o).add(uid));
      setAdvanced((a) => new Set(a).add(uid));
    }
    // The list of integrations has no control of its own but Add; a header error is on its row.
    const at = e.field === '/integrations' ? 'add' : (e.field ?? '');
    setFocus({ field: `${e.uid ?? ''}|${at}${at === '/headers' ? e.rest : ''}` });
  };

  /** Shows what must be corrected: opens the cards and moves the focus to the summary. */
  const refuse = (next: readonly ContactError[], focus = true): void => {
    // A kept secret that must be typed again becomes an empty field; for a kept URL that OAuth2
    // needs as https, the server only knows that it has not seen the scheme.
    const kept = (e: ContactError): boolean => {
      const form = draftRef.current.integrations.find((i) => i.uid === e.uid)?.form ?? {};
      return e.field !== null && secretAt(form, e.field).op === 'keep';
    };
    const again = next.filter((e) => AGAIN.has(e.key) && kept(e));
    setErrors(
      next.map((e) =>
        e.key === HTTPS && again.includes(e) ? { ...e, text: tc('contacts.error.httpsAgain') } : e,
      ),
    );
    const cards = next.flatMap((e) => (e.uid === null ? [] : [e.uid]));
    setOpen((o) => new Set([...o, ...cards]));
    setAdvanced((a) => new Set([...a, ...cards]));
    if (again.length > 0) {
      setDraft((d) => ({
        ...d,
        integrations: d.integrations.map((i) => {
          const field = again.find((e) => e.uid === i.uid)?.field;
          if (field == null || i.form === null) return i;
          const status = savedStatus(secretAt(i.form, field));
          return { ...i, form: { ...i.form, [field]: needed(status) } };
        }),
      }));
    }
    if (focus) setFocus({ field: null });
  };
  const refuseWhole = (text: string): void => {
    refuse([{ uid: null, field: null, rest: '', key: '', text, where: '' }]);
  };

  const change = (next: (d: ContactDraft) => ContactDraft, uid: string | null, field: string) => {
    if (busy) return;
    setMessage(null);
    setErrors((e) => withoutField(e, uid, field).filter((x) => x.uid !== uid || x.field !== null));
    setDraft(next);
  };
  const changeIntegration = (
    uid: string,
    field: string,
    next: (i: IntegrationDraft) => IntegrationDraft,
  ): void => {
    change(
      (d) => ({ ...d, integrations: d.integrations.map((i) => (i.uid === uid ? next(i) : i)) }),
      uid,
      field,
    );
  };
  const add = (k: KindDef): void => {
    const i = newIntegration(k);
    change((d) => ({ ...d, integrations: [...d.integrations, i] }), null, '/integrations');
    setOpen((o) => new Set(o).add(i.uid));
    setFocus({ field: `${i.uid}|${k.fields[0]?.pointer ?? ''}` });
  };
  const drop = (uid: string): void => {
    change((d) => ({ ...d, integrations: d.integrations.filter((i) => i.uid !== uid) }), uid, '');
    setRemoving(null);
    setFocus({ field: '|add' });
  };

  /** The contact point as saved or read becomes the draft; typed secrets go with the old one. */
  const accept = (cp: ContactPoint, was: ContactPoint | null, cache = true): ContactDraft => {
    const next = draftOf(cp);
    generation.current += 1;
    lostCreate.current = false;
    // Without a page to show it, an entry would outlive what others save.
    if (cache) {
      queryClient.setQueryData(['contactPoint', cp.uid], (old: ContactPoint | undefined) => ({
        ...cp,
        ...(cp.health === undefined && old?.health !== undefined ? { health: old.health } : {}),
      }));
    }
    void queryClient.invalidateQueries({ queryKey: CONTACT_POINTS_KEY });
    void queryClient.invalidateQueries({ queryKey: ['contactPointUsedBy', cp.uid] });
    setDraft(next);
    setClean(next);
    setBefore(was);
    setErrors([]);
    setMessage(null);
    setTests({});
    return next;
  };

  /**
   * A role moved here is stored at once: the answer is the base now, and what was typed stays
   * unsaved, with the role on, or the next save would clear it. When someone else changed more than
   * that, the base stays, so that the next save shows what changed.
   */
  const moved = (role: Role, cp: ContactPoint, from: string): void => {
    const on = (d: ContactDraft): ContactDraft => ({ ...d, roles: { ...d.roles, [role]: true } });
    const next = base !== null && onlyMoved(base, cp, role);
    setDraft((d) => on(next ? rebase(d, cp) : d));
    setClean((d) => (next ? draftOf(cp) : on(d)));
    setErrors((e) => withoutField(e, null, `/${role}`));
    setMessage(null);
    setMoving(null);
    // The button that asked is gone.
    setFocus({ field: `|/${role}` });
    void queryClient.invalidateQueries({ queryKey: CONTACT_POINTS_KEY });
    void queryClient.invalidateQueries({ queryKey: ['contactPointUsedBy', cp.uid] });
    announcer.announce(tc('contacts.move.done', { role: tc(`contacts.role.${role}`), from }));
  };

  const runTest = async (d: ContactDraft, uid: string): Promise<void> => {
    const tested = d.integrations.find((i) => i.uid === uid);
    if (d.base === null || tested === undefined) return;
    const { uid: point, version, delivery, integrations } = d.base;
    const mine = generation.current;
    const show = (text: TestText | null, newer: number | null): void => {
      setTests((r) => ({ ...r, [uid]: { text, version, tested, newer } }));
    };
    const current = (): boolean => alive.current && generation.current === mine;
    show(null, null);
    let text: TestText;
    try {
      const answer = await api.testIntegration(point, uid);
      if (current() && belongsToExtras(answer, settingsOf(tested))) {
        // The answer points into Advanced, which a first-time user has not opened.
        setOpen((o) => new Set(o).add(uid));
        setAdvanced((a) => new Set(a).add(uid));
      }
      text = resultText(answer, delivery.timeoutSeconds, settingsOf(tested));
    } catch (e) {
      text = refusedText(e);
      // Its pointers are positions in what was saved when the test was sent.
      if (current() && isApiError(e, 'invalid') && e.fields.length > 0) {
        // The form is free meanwhile: someone typing keeps their place, and the alert is announced.
        refuse(mapErrors(e.fields, integrations), !inTextField(document.activeElement));
      }
    }
    if (!current()) return;
    show(text, null);
    // The test sends what is stored: say so when someone else has stored something newer.
    try {
      const now = await api.getContactPoint(point);
      if (current() && now.version !== draftRef.current.base?.version) show(text, now.version);
    } catch {
      // Only the note is lost.
    }
  };

  /** Accepts a save's answer; returns the test to run once the form is free, if any. */
  const saved = (
    cp: ContactPoint,
    changed: boolean,
    test?: string,
  ): (() => Promise<void>) | undefined => {
    const from = location.pathname;
    const to = `/t/${tenant}/alerts/contact-points/${cp.uid}`;
    const here = alive.current && !isLeaving(from);
    const next = accept(cp, draftRef.current.base, here);
    if (from === to) {
      announcer.announce(
        changed ? tc('contacts.editor.saved', { n: cp.version }) : tc('contacts.editor.noChanges'),
      );
      return test === undefined ? undefined : () => runTest(next, test);
    }
    if (!here) return undefined;
    guard.allow();
    const state: Arrival = { saved: cp.version, ...(test === undefined ? {} : { run: test }) };
    void navigate({ pathname: to, search: location.search }, { replace: true, state });
    return undefined;
  };

  const failed = (e: unknown, d: ContactDraft): void => {
    if (e instanceof ContactConflictError) {
      setConflict(e.current);
      return;
    }
    const reason = reasonOf(e);
    const role = roleError(
      reason,
      (r) => list.data?.items.find((p) => p[r] && p.uid !== d.uid)?.name ?? null,
    );
    if (isApiError(e, 'invalid') && e.fields.length > 0)
      refuse(mapErrors(e.fields, d.integrations));
    else if (role !== null) {
      refuse([role]);
      void queryClient.invalidateQueries({ queryKey: CONTACT_POINTS_KEY });
    } else if (reason === 'secret_store_unconfigured') refuseWhole(tc('contacts.error.noKek'));
    else if (isApiError(e, 'internal')) refuseWhole(tc('contacts.error.unreadable'));
    else if (reason === 'contact_point_managed') setRefusedAsManaged(true);
    else if (isApiError(e, 'invalid')) setMessage(tc('contacts.editor.tooLarge'));
    else if (isApiError(e, 'forbidden')) setMessage(tc('contacts.editor.forbidden'));
    else if (isApiError(e, 'network')) setMessage(tc('contacts.editor.lost'));
    else {
      const text = e instanceof Error ? e.message : String(e);
      setMessage(tc('contacts.editor.failed', { message: text }));
    }
  };

  /**
   * A create under the client's own uid (§4.4): when its answer is lost the contact point is read
   * by that uid. At version 1 it holds what this page sent: one that an earlier, lost create made is
   * kept under the draft, which the user saves again. At any later version someone else has changed
   * it: a conflict, for the user to decide. A uid is given up only once the lookup says that no
   * contact point has it (a deleted one keeps its uid): after any other failure the first create may
   * have landed, and a new uid would store a second one (#798).
   */
  const create = async (d: ContactDraft, test?: string): Promise<void> => {
    let landed: ContactPoint;
    try {
      saved(await api.createContactPoint(toBody(d)), true, test);
      return;
    } catch (e) {
      const taken = reasonOf(e) === 'uid_taken';
      if (!taken && !isApiError(e, 'network')) {
        // A 5xx (`unknown`: a proxy's) may have stored it all the same.
        if ((['internal', 'unavailable', 'unknown'] as const).some((k) => isApiError(e, k)))
          lostCreate.current = true;
        throw e;
      }
      try {
        landed = await api.getContactPoint(d.uid);
      } catch (e2) {
        const notFound = isApiError(e2, 'notFound');
        if (taken && notFound) setDraft((x) => ({ ...x, uid: randomId(12) }));
        else lostCreate.current = true;
        setMessage(tc(notFound ? 'contacts.editor.notCreated' : 'contacts.editor.lost'));
        return;
      }
      if (landed.version > 1) {
        setConflict(landed);
        return;
      }
      if (taken || lostCreate.current) {
        setDraft(rebase(d, landed));
        setMessage(tc('contacts.editor.landed'));
        return;
      }
    }
    saved(landed, true, test);
  };

  const send = async (d: ContactDraft, test?: string): Promise<void> => {
    setMessage(null);
    const bad = checkDraft(d);
    if (bad.length > 0) {
      refuse(mapErrors(bad, d.integrations));
      return;
    }
    setErrors([]);
    sends.current += 1;
    const el = document.activeElement;
    if (el instanceof HTMLElement && root.current?.contains(el) === true) {
      held.current = { el, field: el.closest<HTMLElement>('[data-field]')?.dataset['field'] };
    }
    setBusy(true);
    let run: (() => Promise<void>) | undefined;
    try {
      if (d.base === null) await create(d, test);
      else {
        const r = await api.saveContactPoint(d.uid, d.base.etag, toBody(d));
        run = saved(r.contactPoint, r.changed, test);
      }
    } catch (e) {
      failed(e, d);
    } finally {
      setBusy(false);
    }
    // The form is free while the test runs (§4.6).
    void run?.();
  };
  const save = (test?: string): void => {
    if (!busy && !readOnly) void send(draft, test);
  };

  const reload = async (integration: string): Promise<void> => {
    const mine = sends.current;
    const el = document.activeElement;
    try {
      const now = await api.getContactPoint(draft.uid);
      if (!alive.current || busy || sends.current !== mine) return;
      // Its button goes with the test's answer: the focus then goes to the test's own button.
      if (el instanceof HTMLElement) held.current = { el, field: `${integration}|test` };
      // Unsaved changes are the user's to keep or drop.
      if (sameDraft(draftRef.current, cleanRef.current)) accept(now, null);
      else setConflict(now);
    } catch {
      setMessage(tc('contacts.editor.loadFailed'));
    }
  };

  const saveRef = useRef(save);
  const runRef = useRef(runTest);
  useEffect(() => {
    saveRef.current = save;
    runRef.current = runTest;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      // A dialog in front keeps the page behind it as it is.
      if (document.querySelector('[role="dialog"]') === null) saveRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // What a create handed over, cleared from the history entry before the test is sent (§4.6). The
  // test goes out once, in the visit that asked for it (#774): it waits while the user is on their
  // way out and goes if they stay after all; Back, a reload or a newer stored version drops it.
  const arrived = useRef(arrivalOf(location.state));
  const { announce } = announcer;
  useArrival((fresh) => {
    const { saved: version, run } = arrived.current;
    arrived.current = {};
    if (version === undefined) return;
    if (fresh) announce(tc('contacts.editor.saved', { n: version }));
    const send = fresh && draftRef.current.base?.version === version ? run : undefined;
    void Promise.resolve(
      navigate(
        { pathname: location.pathname, search: location.search },
        { replace: true, state: null },
      ),
    ).then(() => (send === undefined ? undefined : runRef.current(draftRef.current, send)));
  });

  const to = useCallback(
    (uid: string) => ({
      pathname: `/t/${tenant}/alerts/contact-points${uid === '' ? '' : `/${uid}`}`,
      search: contextSearchString(search),
    }),
    [tenant, search],
  );
  const holders = useMemo(() => {
    const out: Partial<Record<Role, ContactPointSummary>> = {};
    for (const p of list.data?.items ?? []) {
      // One whose role was moved here may still be in the list.
      if (p.uid !== draft.uid) for (const r of ROLES) if (p[r] && base?.[r] !== true) out[r] = p;
    }
    return out;
  }, [list.data, draft.uid, base]);

  const used = usedBy.data;
  /** A saved contact point no route sends to: what to do about it, unless another role feeds it. */
  const unused: ContactsMessageId | null =
    used?.routes.length !== 0
      ? null
      : base?.isDefault === true && draft.roles.isDefault
        ? 'contacts.editor.defaultUnused'
        : ROLES.some((r) => draft.roles[r])
          ? null
          : 'contacts.editor.receivesNothing';
  const reachesNobody =
    draft.integrations.every((i) => i.disabled) &&
    (base !== null || draft.name !== '' || draft.integrations.length > 0);
  const full = draft.integrations.length >= MAX_INTEGRATIONS;
  const beforeForm = (uid: string) =>
    before === null
      ? null
      : (draftOf(before).integrations.find((i) => i.uid === uid)?.form ?? null);
  const nameError = live.find((e) => e.uid === null && e.field === '/name')?.text ?? null;
  const apple = isApplePlatform(navigator);
  const facts = [
    base === null ? null : (
      <span key="v">{tc('contacts.editor.version', { n: base.version })}</span>
    ),
    used === undefined ? null : (
      <span key="u">{`${routesText(used.routes.length)} · ${rulesText(used.rulesTotal)}`}</span>
    ),
    base === null ? null : (
      <span
        key="t"
        title={`${formatDate(Date.parse(base.updatedAt), timeZone)}, ${formatTime(Date.parse(base.updatedAt), timeZone)}`}
      >
        {tc('contacts.editor.updated', {
          time: relativeTime(Date.parse(base.updatedAt), readAt, timeZone),
        })}
      </span>
    ),
    dirty || base === null ? (
      <span key="d" className={cx(styles['unsaved'])}>
        {tc(base === null ? 'contacts.editor.unsaved' : 'contacts.editor.dirty')}
      </span>
    ) : null,
  ].filter((x) => x !== null);

  return (
    <div
      ref={root}
      className={cx(styles['editor'])}
      data-contact-editor=""
      data-readonly={readOnly ? '' : undefined}
    >
      <div ref={bar} className={cx(styles['head'])}>
        <Bar
          label={tc('contacts.editor.bar')}
          chosen={
            <ChipRow>
              <div className={cx(styles['name'])} data-field="|/name">
                <TextField
                  label={tc('contacts.editor.name')}
                  placeholder={tc('contacts.editor.namePlaceholder')}
                  autoComplete="off"
                  isReadOnly={readOnly || busy}
                  value={draft.name}
                  onChange={(name) => {
                    change((d) => ({ ...d, name }), null, '/name');
                  }}
                  error={nameError}
                />
              </div>
              <p className={cx(styles['facts'])}>{facts}</p>
              <p className={cx(styles['message'])} role="status">
                {message ?? (reachesNobody ? tc('contacts.editor.reachNobody') : '')}
              </p>
            </ChipRow>
          }
          actions={
            <>
              {base !== null && mayWrite && (!managed || managedBy === HEARTBEAT_OWNER) && (
                <Button
                  variant="ghost"
                  isDisabled={busy}
                  onPress={() => {
                    setDeleting(true);
                  }}
                >
                  <Icon name="trash-2" />
                  {tc('contacts.editor.delete')}
                </Button>
              )}
              {!readOnly && (
                <Button
                  variant="primary"
                  isDisabled={busy}
                  aria-keyshortcuts={apple ? 'Meta+S' : 'Control+S'}
                  onPress={() => {
                    save();
                  }}
                >
                  {tc('contacts.editor.save')}
                  <kbd className={cx(styles['kbd'])} aria-hidden="true">
                    {apple ? '⌘S' : 'Ctrl S'}
                  </kbd>
                </Button>
              )}
            </>
          }
        />
      </div>
      <p className={cx(styles['srOnly'])} aria-live="polite">
        {announcer.text}
      </p>
      {readOnly && (
        <p className={cx(styles['notice'])}>
          <Icon name="lock" />
          {managed
            ? tc('contacts.editor.managedBanner', { by: managedBy ?? PROVISIONED.slice(0, -1) })
            : tc('contacts.editor.looking')}
        </p>
      )}
      {live.length > 0 && <FormErrorSummary ref={summary} errors={live} onGo={go} />}
      {unused !== null && (
        <p className={cx(styles['notice'])} data-unused="">
          <Icon name="info" />
          {tc(unused)}
        </p>
      )}
      <div className={cx(styles['grid'])} aria-busy={busy}>
        <div className={cx(styles['main'])}>
          <div className={cx(styles['mainHead'])}>
            <h2 className={cx(styles['sideTitle'])}>{tc('contacts.editor.integrations')}</h2>
            {draft.integrations.length > 1 && (
              <span className={cx(styles['hint'])}>{tc('contacts.editor.allReceive')}</span>
            )}
          </div>
          {draft.integrations.map((i) => (
            <IntegrationCard
              key={i.uid}
              integration={i}
              before={beforeForm(i.uid)}
              open={open.has(i.uid)}
              advanced={advanced.has(i.uid)}
              errors={live.filter((e) => e.uid === i.uid)}
              readOnly={readOnly}
              dirty={dirty || base === null}
              run={tests[i.uid]}
              edited={
                tests[i.uid] !== undefined &&
                (!sameValue(i.form, tests[i.uid]?.tested.form) ||
                  i.disabled !== tests[i.uid]?.tested.disabled)
              }
              busy={busy}
              onToggle={() => {
                setOpen((o) => {
                  const next = new Set(o);
                  if (!next.delete(i.uid)) next.add(i.uid);
                  return next;
                });
              }}
              onAdvanced={() => {
                setAdvanced((a) => {
                  const next = new Set(a);
                  if (!next.delete(i.uid)) next.add(i.uid);
                  return next;
                });
              }}
              onChange={(values: Readonly<Record<string, FormValue>>, field) => {
                changeIntegration(i.uid, field, (x) => ({ ...x, form: { ...x.form, ...values } }));
              }}
              onDisable={(disabled) => {
                changeIntegration(i.uid, '/disabled', (x) => ({ ...x, disabled }));
              }}
              onRemove={() => {
                if (isUnsupported(i)) setRemoving(i);
                else drop(i.uid);
              }}
              onTest={() => {
                if (dirty || base === null) save(i.uid);
                else void runTest(draft, i.uid);
              }}
              onReload={() => void reload(i.uid)}
            />
          ))}
          {!readOnly && draft.integrations.length === 0 && (
            <FormSection
              hue={HUES.points}
              heading="h3"
              title={tc('contacts.editor.choose')}
              inert={busy}
            >
              <div className={cx(styles['choices'])} data-field="|add">
                {KINDS.map((k) => (
                  <Button
                    key={k.kind}
                    className={cx(styles['choice'])}
                    onPress={() => {
                      add(k);
                    }}
                  >
                    <KindIcon kind={k.kind} large />
                    <span className={cx(styles['choiceText'])}>
                      <span className={cx(styles['choiceName'])}>{tc(k.label)}</span>
                      <span className={cx(styles['choiceWhat'])}>{tc(k.what)}</span>
                    </span>
                  </Button>
                ))}
              </div>
            </FormSection>
          )}
          {!readOnly && draft.integrations.length > 0 && (
            <div className={cx(styles['line'])} data-field="|add" inert={busy}>
              <MenuTrigger>
                <Button isDisabled={full}>
                  <Icon name="plus" />
                  {tc('contacts.editor.add')}
                </Button>
                <Popover placement="bottom start">
                  <Menu aria-label={tc('contacts.editor.add')}>
                    {KINDS.map((k) => (
                      <MenuItem
                        key={k.kind}
                        id={k.kind}
                        icon={<KindIcon kind={k.kind} small />}
                        onAction={() => {
                          add(k);
                        }}
                      >
                        {tc(k.label)}
                      </MenuItem>
                    ))}
                  </Menu>
                </Popover>
              </MenuTrigger>
              {full && <span className={cx(styles['hint'])}>{tc('contacts.editor.full')}</span>}
            </div>
          )}
          {left !== '' && (
            <p className={cx(styles['hint'])} role="status">
              {tc('contacts.incidents.left', { name: left })}
            </p>
          )}
          {base !== null && Object.keys(base.templates).length > 0 && (
            <p className={cx(styles['hint'])}>{tc('contacts.editor.templates')}</p>
          )}
        </div>
        <aside className={cx(styles['side'])} inert={busy}>
          <DeliveryCard
            delivery={draft.delivery}
            incidents={incidentNames(draft.integrations)}
            errors={live}
            readOnly={readOnly}
            limits={base?.limitsState}
            onChange={(d, field) => {
              change((x) => ({ ...x, delivery: { ...x.delivery, ...d } }), null, field);
            }}
          />
          <RolesCard
            draft={draft}
            holders={holders}
            errors={live}
            readOnly={readOnly}
            to={to}
            onMove={
              readOnly || base === null
                ? undefined
                : (role) => {
                    const holder = holders[role];
                    if (holder !== undefined) setMoving({ role, holder });
                  }
            }
            onChange={(role, on) => {
              setRolesSet(true);
              change((x) => ({ ...x, roles: { ...x.roles, [role]: on } }), null, `/${role}`);
            }}
          />
          {initial?.health !== undefined && (
            <HealthCard
              health={initial.health}
              integrations={initial.integrations}
              readAt={readAt}
            />
          )}
          {base !== null && (
            <UsedByCard
              usedBy={used}
              failed={usedBy.isError}
              tenant={tenant}
              search={contextSearchString(search)}
              onRetry={() => void usedBy.refetch()}
            />
          )}
        </aside>
      </div>
      {guard.dialog}
      {conflict !== null && (
        <ConflictDialog
          draft={draft}
          current={conflict}
          busy={busy}
          onLoad={() => {
            accept(conflict, null);
            setConflict(null);
            // One that was created here has an address of its own now, with a base or without.
            const { pathname } = to(conflict.uid);
            if (location.pathname !== pathname) {
              guard.allow();
              void navigate({ pathname, search: location.search }, { replace: true, state: null });
            }
          }}
          onSaveMine={() => {
            const mine = rebase(draft, conflict);
            setConflict(null);
            setDraft(mine);
            void send(mine);
          }}
          onClose={() => {
            setConflict(null);
          }}
        />
      )}
      {moving !== null && base !== null && (
        <MoveRole
          role={moving.role}
          point={base}
          holder={moving.holder}
          items={list.data?.items ?? []}
          routing={{ pathname: `/t/${tenant}/alerts/routing`, search: contextSearchString(search) }}
          onMoved={(cp, from) => {
            moved(moving.role, cp, from);
          }}
          onClose={() => {
            setMoving(null);
            // Someone else may have it by now.
            void queryClient.invalidateQueries({ queryKey: CONTACT_POINTS_KEY });
          }}
        />
      )}
      {deleting && base !== null && (
        <DeleteContactPoint
          point={base}
          tenant={tenant}
          search={contextSearchString(search)}
          onDeleted={() => {
            void queryClient.invalidateQueries({ queryKey: CONTACT_POINTS_KEY });
            if (!alive.current || isLeaving(location.pathname)) return;
            guard.allow();
            void navigate(to(''));
          }}
          onClose={() => {
            setDeleting(false);
          }}
        />
      )}
      {removing !== null && (
        <ModalDialog
          title={tc('contacts.card.removeTitle')}
          icon="trash-2"
          isOpen
          onOpenChange={(o) => {
            if (!o) setRemoving(null);
          }}
        >
          <p className={cx(styles['dialogText'])}>{tc('contacts.card.removeBody')}</p>
          <div className={cx(styles['dialogActions'])}>
            <Button
              onPress={() => {
                setRemoving(null);
              }}
            >
              {tc('contacts.card.keep')}
            </Button>
            <Button
              variant="primary"
              onPress={() => {
                drop(removing.uid);
              }}
            >
              {tc('contacts.card.remove')}
            </Button>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
