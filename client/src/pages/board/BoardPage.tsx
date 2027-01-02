/**
 * A board (IA-022, plan #61 Part B §4, Part C §4.2–§4.4): the filter bar and the toolbar, the
 * grids and their collapsible sections in View or Edit mode, the panel editor dialog, saving with the
 * head's etag and the conflict dialog, and the guard against leaving with unsaved changes. The page
 * holds the loaded head and the draft in one reducer (`editorState.ts`); variables, filters and
 * View-mode section overrides live in the URL (`useBoardParams`). The board's event markers are
 * read once per window for every panel (`useBoardEvents`, plan #64 Part C §3.8). A widget with a
 * registry def is added from Add widget and edited in the widget editor (plan #198 Part 3a §4.4).
 * The Edit toolbar's Tags button sets the board's tags, and Save waits for a widget editor's
 * invalid local field to be fixed (plan #216 Part 2b §4.1, §4.2).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HeldContext, PERMISSIONS, useCan, type Permission } from '../../app/can';
import {
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { chunkLoader } from '../../app/chunkLoader';
import { useApi, useBoardPrefs } from '../../app/providers';
import { useChunk } from '../../app/useChunk';
import {
  BoardConflictError,
  isApiError,
  type Board,
  type BoardSpec,
  type DataPanelSpec,
  type FieldError,
  type BoardVariable,
  type PanelSpec,
  type VarValue,
} from '../../api/types';
import { BoardFiltersContext } from '../../boards/boardFilters';
import { BoardEventsContext, useBoardEvents } from '../../boards/boardEvents';
import {
  AlertShownContext,
  BoardAlertsContext,
  useBoardAlerts,
  useSessionTenant,
} from '../../alerts/boardAlerts';
import {
  AlertAuthoringContext,
  AlertWindowPanelContext,
  type AlertAuthoring,
  type AuthoringRequest,
} from '../../alerts/authoring';
import { addAlertBlock } from '../../alerts/fromPanel';
import { ta } from '../../alerts/t';
import { boardKeyAction } from '../../boards/boardKeys';
import { BoardHealthContext, useBoardHealthStore } from '../../boards/boardHealth';
import { BoardRunProvider } from '../../boards/boardRun';
import { boardTimeInit, isTimeReady, type TimeTarget } from '../../boards/boardTime';
import { formatColumn, withFields } from '../../boards/columnFormat';
import { heldUndo } from '../../boards/heldUndo';
import { seriesTarget } from '../../boards/seriesTarget';
import type { OnSeriesColour } from './LegendSwatch';
import { allPanels } from '../../boards/allPanels';
import {
  blockedText,
  boardReducer,
  initialState,
  isCollapsed,
  isDirty,
  savedPanel,
  panelPointer,
  type GridRef,
} from '../../boards/editorState';
import {
  fieldMessage,
  geomapUnsupported,
  saveFieldMessage,
  tagsUnsupported,
  variablesUnsupported,
} from '../../boards/fieldMessages';
import type { LayoutOp } from '../../boards/layout';
import { drawnBoard, drawnRefresh, isNewerBoard } from '../../boards/newer';
import { sameRunTexts, savedRunTexts, type RunTexts } from '../../boards/panelQueries';
import { invalidateBoardLists } from '../../boards/queries';
import { BROWSER_ZONE, checkBoardSpec } from '../../boards/spec';
import { tagError } from '../../boards/tags';
import { tp } from '../../boards/t';
import { boardVariables } from '../../boards/variables';
import { referencedVariables } from '../../boards/variableRefs';
import { WidgetRegistryContext, type WidgetDef } from '../../widgets/registry';
import { isDataPanel, isWidgetPanel } from '../../widgets/kinds';
import { t } from '../../i18n/t';
import { InspectorHost } from '../../inspector/host';
import type { InspectOrigin, InspectRequest } from '../../inspector/types';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { LoadFailed } from '../../kit/LoadFailed';
import { ContextSummary } from '../../shell/ContextSummary';
import { StateEncoding } from '../../theme/stateEncoding';
import { usePageTitle } from '../../shell/PageTitle';
import type { BoardLinkState } from '../../shell/SidebarBoards';
import { useShellRoute } from '../../shell/useShellRoute';
import type { ParamError } from '../../state/boardParams';
import { contextSearchString } from '../../state/contextSearch';
import { FollowGate, FollowGateContext } from '../../state/followGate';
import { useBoardParams } from '../../state/useBoardParams';
import { useIsLeaving } from '../../state/useLeaving';
import { displayOf, type VarState } from '../../boards/resolveVariables';
import { shownTitle } from '../../boards/shownTitle';
import { useVariableLists } from '../../boards/useVariableLists';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import { useLeaveGuard } from '../../state/leaveGuard';
import { useUnsaved } from '../../state/unsaved';
import pages from '../pages.module.css';
import styles from './Board.module.css';
import { useAlertShown } from './AlertShown';
import { BoardConflict } from './BoardConflict';
import { BoardFilterBar } from './BoardFilterBar';
import { BoardGuard } from './BoardGuard';
import { BoardModeContext } from './boardMode';
import { BoardSection } from './BoardSection';
import { BoardToolbar } from './BoardToolbar';
import { focusAfterEditor, refocusIfLost } from './editorFocus';
import { PanelEditorSlot, preloadBoardEditors, WidgetEditorSlot } from './lazyEditors';
import { preloadPanelAlertDialogs } from './PanelAlertAuthoring';
import { PanelFrame, type PanelFrameProps } from './PanelFrame';

// The grid chunk (react-grid-layout, ADR-0014 §8): one grid serves View and Edit mode, so the
// panels stay mounted across the modes (#111). It is a lazy chunk of its own, requested as the
// board route's module loads (#652), before the board's own read, and again (a no-op once loaded)
// when the page mounts.
const NO_VARIABLES: readonly BoardVariable[] = Object.freeze([]);
const NO_STATES: ReadonlyMap<string, VarState> = new Map();
// Once the chunk has loaded, the grid renders directly (#649): a first render that suspended, even
// on a chunk that has arrived, would mount the panels (and send their queries) a beat after the
// board's data. If it fails, the board's page and its draft stay, with a notice and Retry (#769).
export const boardGridLoader = chunkLoader(async () => (await import('./BoardGrid')).BoardGrid);

/** Starts loading the grid chunk: the board route, as its module loads (#652), and tests. */
export function preloadBoardGrid(): Promise<unknown> {
  return boardGridLoader.load();
}

/** No save errors: one array, so the editor's sections stay as drawn. */
const NO_FIELDS: readonly FieldError[] = [];

const PANEL_POINTER = /^(?:\/sections\/(\d+))?\/panels\/(\d+)(?:\/|$)/;
/** A section title's error shows under its field, not under the status line. */
const SECTION_TITLE_POINTER = /^\/sections\/(\d+)\/title$/;
/** A variable's error (not an older server's refusal of them all) shows in the Variables dialog. */
const VARIABLE_POINTER = /^\/variables(?:\/|$)/;
const variableError = (f: FieldError): boolean =>
  VARIABLE_POINTER.test(f.pointer) && !variablesUnsupported(f);

function isLinkState(v: unknown): v is BoardLinkState {
  return typeof v === 'object' && v !== null && 'applySavedTime' in v;
}

/** The first panel a field error points into, if any. */
function firstPanelOf(spec: BoardSpec, fields: readonly FieldError[]): string | null {
  for (const f of fields) {
    const m = PANEL_POINTER.exec(f.pointer);
    if (m === null) continue;
    const grid: GridRef = m[1] === undefined ? 'top' : Number(m[1]);
    const found = allPanels(spec).find((x) => x.grid === grid && x.index === Number(m[2]));
    if (found !== undefined) return found.panel.id;
  }
  return null;
}

/** Why a later read of a loaded board failed: it was deleted, or the read did not complete. */
type ReloadError = 'gone' | 'failed';

function PageTitle({ title }: { title: string }) {
  usePageTitle(title);
  return null;
}

export function BoardPage() {
  const api = useApi();
  const { tenant, uid = '' } = useShellRoute();
  const { search } = useTimeContext();
  const board = useQuery({
    queryKey: ['board', tenant, uid],
    queryFn: ({ signal }) => api.getBoard(tenant, uid, signal),
    retry: (count, e) => !isApiError(e, 'notFound') && count < 1,
  });
  const notFound = board.isError && isApiError(board.error, 'notFound');
  // Set once the board first loads (a later failed read keeps the data): one view per opening.
  const loadedUid = board.data?.uid ?? null;
  const prefs = useBoardPrefs();
  useEffect(() => {
    if (loadedUid !== null) prefs.recordView(tenant, loadedUid);
  }, [prefs, tenant, loadedUid]);
  useEffect(() => {
    // A failure shows in the grid's place, which asks again.
    preloadBoardGrid().catch(() => undefined);
  }, []);

  if (board.isPending) {
    return (
      <p className={cx(pages['muted'])} aria-busy="true">
        <PageTitle title={t('board.loading')} />
        {t('board.loading')}
      </p>
    );
  }
  // Only a first read that failed replaces the page; a failed later read keeps the editor and its
  // draft mounted and shows a notice.
  if (board.data === undefined) {
    return (
      <div className={cx(pages['page'])}>
        <PageTitle title={notFound ? t('board.notFound') : t('error.generic')} />
        <p className={cx(pages['muted'])}>
          {notFound ? t('board.notFoundDetail') : t('error.genericDetail')}
        </p>
        <Link
          to={{ pathname: `/t/${tenant}/boards`, search: contextSearchString(search) }}
          className={cx(pages['link'])}
        >
          {t('board.back')}
        </Link>
      </div>
    );
  }
  const reload: ReloadError | null = !board.isRefetchError ? null : notFound ? 'gone' : 'failed';
  return (
    <BoardEditor
      key={`${tenant}/${uid}`}
      tenant={tenant}
      uid={uid}
      latest={board.data}
      reload={reload}
    />
  );
}

const NOT_WRITTEN: readonly Permission[] = ['board.write', 'alert.rule.write'];

/** While `on`, everything inside is as for a role that writes no board and no rule (#888). */
function NoWriting({ on, children }: { on: boolean; children: ReactNode }) {
  const held = useContext(HeldContext);
  const less = useMemo(
    () => (held ?? PERMISSIONS).filter((p) => !NOT_WRITTEN.some((x) => x === p)),
    [held],
  );
  return <HeldContext.Provider value={on ? less : held}>{children}</HeldContext.Provider>;
}

function BoardEditor({
  tenant,
  uid,
  latest,
  reload,
}: {
  tenant: string;
  uid: string;
  latest: Board;
  reload: ReloadError | null;
}) {
  const api = useApi();
  const queryClient = useQueryClient();
  // One component for this editor's life (#649): no panel is mounted again.
  const gridChunk = useChunk(boardGridLoader);
  const BoardGrid = gridChunk.kind === 'ready' ? gridChunk.value : null;
  const time = useTimeContext();
  const clock = useClock();
  const location = useLocation();
  const navigate = useNavigate();
  const [s, dispatch] = useReducer(boardReducer, latest, initialState);
  const [denied, setDenied] = useState(false);
  const [gone, setGone] = useState(false);
  const [doneGuard, setDoneGuard] = useState(false);
  // Discard's read of the head is in flight: Edit is read-only, as while saving, so no edit or
  // save can be made that the read's response would then replace.
  const [discarding, setDiscarding] = useState(false);
  // A widget editor's local field text that cannot be written (plan #216 Part 2b §4.1): Save is
  // refused while it is set, and `refused` shows why on the status line.
  const [editorInvalid, setEditorInvalid] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const onLocalInvalid = useCallback((m: string | null) => {
    setEditorInvalid(m);
    if (m === null) setRefused(false);
  }, []);
  const dirty = isDirty(s);
  // What the next save says of itself in the board's history.
  // Kept, out of sight, while there is nothing to save: an undone change may be made again.
  const [note, setNote] = useState('');
  const saving = s.save.status === 'saving';
  const busy = saving || discarding;
  const edit = s.mode === 'edit';
  // "Edit panel" from View mode edits that one panel: the board keeps its View chrome, and closing
  // the editor saves the change (or just closes it) and returns to View mode.
  const [solo, setSolo] = useState(false);
  const [followGate] = useState(() => new FollowGate());
  const soloRef = useRef(solo);
  const editRef = useRef(edit);
  useLayoutEffect(() => {
    soloRef.current = solo;
    editRef.current = edit;
  });
  // Edit mode (Edit board, a link into Edit mode, Duplicate or Remove from a panel's menu): the
  // editors' chunks start now, so the first editor opens without waiting for them (#752).
  useEffect(() => {
    if (edit) preloadBoardEditors().catch(() => undefined);
  }, [edit]);
  const chromeMode = solo ? 'view' : s.mode;
  // The board's defined variables (spec v9, plan #289): read with the `$` escape from the URL.
  const defs = useMemo(() => s.draft.variables ?? NO_VARIABLES, [s.draft.variables]);
  const definedNames = useMemo(() => new Set(defs.map((d) => d.name)), [defs]);
  const textNames = useMemo(
    () => new Set(defs.filter((d) => d.kind === 'text').map((d) => d.name)),
    [defs],
  );
  const boardParams = useBoardParams(
    s.draft.sections.map((x) => x.id),
    definedNames,
    textNames,
  );
  // The filters a bar chart's click toggles (T22-007, #173 Part 3b): one object while they hold,
  // so a board render that leaves the URL alone renders no panel (#111). `setFilter` changes with
  // every render (the section ids), so the panels get a stable function that calls the latest.
  const filters = boardParams.params.filters;
  const latestSetFilter = useRef(boardParams.setFilter);
  useLayoutEffect(() => {
    latestSetFilter.current = boardParams.setFilter;
  });
  const setFilter = useCallback(
    (key: string, value: string | null) => latestSetFilter.current(key, value),
    [],
  );
  const boardFilters = useMemo(() => ({ filters, setFilter }), [filters, setFilter]);
  // A View-mode section toggle the URL budget refused; shown until the next press.
  const [overrideError, setOverrideError] = useState<ParamError | null>(null);

  // Edit starts from, and saves, the saved section state: View-mode overrides are dropped on
  // every way into Edit (button, Shift+E, a new board's link state).
  const { clearSectionOverrides } = boardParams;
  useEffect(() => {
    if (edit && !solo) clearSectionOverrides();
  }, [edit, solo, clearSectionOverrides]);

  usePageTitle(edit && !solo ? t('board.editingTitle', { title: s.head.title }) : s.head.title);

  // Every later read of the board (window focus, invalidation) is a remote head.
  const seen = useRef(latest);
  useEffect(() => {
    if (seen.current === latest) return;
    seen.current = latest;
    dispatch({ type: 'remoteHead', board: latest });
  }, [latest]);

  // The board's time on first open (plan #64 §4.6, A.8; IA-002, IA-022): a link without a time
  // opens on the saved time (or the default), a board link applies the saved time once, and the
  // entry then forgets the link, so a deep link or a reload keeps the URL's time. One navigation.
  // Panels plan nothing until the URL holds that time (`timeReady`, latched while rendering).
  // Someone who left while the board loaded keeps going (#774): the navigation would take them back.
  const [timeTarget, setTimeTarget] = useState<TimeTarget | undefined>(undefined);
  const [timeReady, setTimeReady] = useState(false);
  if (!timeReady && isTimeReady(timeTarget, new URLSearchParams(location.search), time.search)) {
    setTimeReady(true);
  }
  const opened = useRef(false);
  const { timeZone } = time;
  const isLeaving = useIsLeaving();
  useEffect(() => {
    if (opened.current || isLeaving(location.pathname)) return;
    opened.current = true;
    const st: unknown = location.state;
    const linkState = isLinkState(st);
    const init = boardTimeInit({
      search: location.search,
      linkState,
      saved: latest.spec.time,
      savedRefresh: drawnRefresh(latest.spec),
      savedZone: latest.spec.timeZone,
      nowMs: clock.anchor(),
      timeZone,
    });
    if (init?.tick === true) clock.tick();
    if (init !== null || linkState) {
      void navigate(
        { pathname: location.pathname, search: init?.search ?? location.search },
        { replace: true, state: null },
      );
    }
    setTimeTarget(init ?? 'url');
    if (linkState && st.edit === true) dispatch({ type: 'enterEdit' });
  }, [location, navigate, latest, clock, timeZone, isLeaving]);

  // Leaving for another page asks first; time and refresh changes (same path) never do.
  const guard = useLeaveGuard(dirty);
  useUnsaved(dirty);
  // A member or a value this version doesn't know (#888): a server newer than this page. The panels draw what they
  // understand; nothing is written from it, a board, a rule or a threshold, until the page is new.
  const headSpec = s.head.spec;
  const newer = useMemo(() => isNewerBoard(headSpec), [headSpec]);
  // What it shows of such a board; there is no draft of one.
  const drawn = useMemo(() => (newer ? drawnBoard(headSpec) : null), [newer, headSpec]);
  const mayEdit = useCan('board.write') && !newer;
  const mayAlert = useCan('alert.rule.write') && !newer;
  // Such a head can come in while editing (the other side of a conflict, Discard).
  if (newer && edit) {
    dispatch({ type: 'exitEdit' });
    setSolo(false);
  }

  const save = (etag: string = s.head.etag): void => {
    if (busy) return;
    if (editorInvalid !== null) {
      setRefused(true);
      return;
    }
    const draft = s.draft;
    const fields = checkBoardSpec(draft);
    if (fields.length > 0) {
      dispatch({ type: 'saveInvalid', fields });
      const id = firstPanelOf(draft, fields);
      if (id !== null) dispatch({ type: 'select', id });
      return;
    }
    setGone(false);
    setDenied(false);
    dispatch({ type: 'saveStart' });
    const message = dirty ? note.trim() : '';
    api.saveBoard(tenant, uid, etag, draft, ...(message === '' ? [] : [message])).then(
      (r) => {
        seen.current = r.board;
        dispatch({ type: 'saveOk', board: r.board });
        if (dirty) setNote('');
        if (soloRef.current) {
          dispatch({ type: 'exitEdit' });
          setSolo(false);
        }
        queryClient.setQueryData(['board', tenant, uid], r.board);
        // The title may have changed: the list and the sidebar groups show it.
        void invalidateBoardLists(queryClient);
      },
      (e: unknown) => {
        if (e instanceof BoardConflictError) {
          dispatch({ type: 'conflict', current: e.current });
        } else if (isApiError(e, 'invalid')) {
          dispatch({ type: 'saveInvalid', fields: [...e.fields] });
          const id = firstPanelOf(draft, e.fields);
          if (id !== null) dispatch({ type: 'select', id });
        } else {
          setGone(isApiError(e, 'notFound'));
          setDenied(isApiError(e, 'forbidden'));
          dispatch({ type: 'saveFailed' });
        }
      },
    );
  };

  /** Discard: read the head again, load it and leave Edit mode. */
  const discard = (): void => {
    if (busy) return;
    setDiscarding(true);
    queryClient
      .query({
        queryKey: ['board', tenant, uid],
        queryFn: ({ signal }) => api.getBoard(tenant, uid, signal),
        staleTime: 0,
      })
      .then(
        (b) => {
          seen.current = b;
          setDiscarding(false);
          dispatch({ type: 'loaded', board: b });
          dispatch({ type: 'exitEdit' });
          setNote('');
        },
        () => {
          // The draft stays, editable; the status says the saved version did not load.
          setDiscarding(false);
          dispatch({ type: 'discardFailed' });
        },
      );
  };

  const done = (): void => {
    if (dirty) setDoneGuard(true);
    else {
      dispatch({ type: 'exitEdit' });
      setNote('');
    }
  };

  // Shift+E and ⌘S / Ctrl+S (T08-024), on the latest state.
  const keys = useRef({ edit, done, save, busy: false, discarding: false, mayEdit });
  useEffect(() => {
    keys.current = {
      edit: edit && !solo,
      done,
      save,
      busy: busy || s.conflict !== null,
      discarding,
      mayEdit,
    };
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const k = keys.current;
      const action = boardKeyAction(e, k.edit ? 'edit' : 'view');
      if (action === null) return;
      e.preventDefault();
      if (action === 'save') {
        if (!k.busy) k.save();
      } else if (k.discarding) return;
      else if (k.edit) k.done();
      else if (k.mayEdit) {
        setSolo(false);
        dispatch({ type: 'enterEdit' });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  // #90: when the panel editor closes in Edit mode, focus goes to the edited panel's Panel menu
  // (its Edit control), or to Add panel if the panel is gone. Scheduled one frame later, so it runs
  // after the overlay's own focus restore.
  const editedId = useRef<string | null>(null);
  // After Remove from the panel menu: focus goes to Add panel once the menu has closed.
  const [focusAdd, setFocusAdd] = useState(false);
  useEffect(() => {
    if (!focusAdd) return;
    const raf = requestAnimationFrame(() => {
      setFocusAdd(false);
      document.querySelector<HTMLElement>('[data-board-add]')?.focus();
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [focusAdd]);
  // A one-panel edit closes into View mode: its focus goes to the Panel menu as in Edit mode.
  const editedSolo = useRef(false);
  useEffect(() => {
    const was = editedId.current;
    const wasSolo = editedSolo.current;
    editedId.current = s.selected;
    editedSolo.current = solo;
    if (was === null || s.selected !== null || !(edit || wasSolo)) return;
    const raf = requestAnimationFrame(() => {
      focusAfterEditor(document, was);
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [s.selected, edit, solo]);

  const selected =
    s.selected === null ? undefined : allPanels(s.draft).find((x) => x.panel.id === s.selected);
  // The run text of the panel in the dialog (plan #64 §4.4, A.10): the preview and the panel
  // behind run it, so they share one key; typing changes the draft only. Set while rendering.
  // `seq` counts the runs of the same text: a LogQL stream preview's new pager (plan #67 §3.5).
  // `degraded`: the dialog's Query field failed to load an import, so the edited panel runs
  // without a language if it has none (#147); other panels keep `langFailed`.
  // `texts`: each ref's run text (#204); a one-query panel has A only.
  const [editRun, setEditRun] = useState<{
    id: string;
    texts: RunTexts;
    seq: number;
    degraded: boolean;
  } | null>(null);
  // The editor edits data panels only: a selected widget opens none (plan #198 Part 1 §4.2).
  const dialogPanel =
    edit && selected !== undefined && isDataPanel(selected.panel) ? selected.panel : null;
  // A selected widget whose kind the registry has opens the widget editor (plan #198 Part 3a §4.4).
  const registry = useContext(WidgetRegistryContext);
  const selectedWidget =
    edit && selected !== undefined && isWidgetPanel(selected.panel) ? selected.panel : null;
  const widgetDef =
    selectedWidget === null
      ? undefined
      : registry.defs.find((d) => d.kind === selectedWidget.vis.kind);
  const dialogWidget = widgetDef === undefined ? null : selectedWidget;
  // The head's vis of the panel in the widget editor: `textVis` keeps its representation.
  const headPanel =
    dialogWidget === null
      ? undefined
      : allPanels(s.head.spec).find((x) => x.panel.id === dialogWidget.id)?.panel;
  const originalVis =
    headPanel !== undefined && isWidgetPanel(headPanel) ? headPanel.vis : undefined;
  const addWidget = (def: WidgetDef, grid?: GridRef): void => {
    dispatch({
      type: 'addWidget',
      vis: def.newVis(),
      size: def.size,
      ...(grid === undefined ? {} : { grid }),
    });
  };
  if (dialogPanel === null) {
    if (editRun !== null) setEditRun(null);
  } else if (editRun?.id !== dialogPanel.id) {
    setEditRun({ id: dialogPanel.id, texts: savedRunTexts(dialogPanel), seq: 0, degraded: false });
  }
  const runEdited = (texts: RunTexts): void => {
    if (editRun === null) return;
    if (!sameRunTexts(texts, editRun.texts)) {
      setEditRun({ ...editRun, texts });
      return;
    }
    // The same text again: abort the run in flight, first fetch included, and run it again.
    setEditRun({ ...editRun, seq: editRun.seq + 1 });
    const queryKey = ['data', 'panel', tenant, editRun.id];
    void queryClient.cancelQueries({ queryKey });
    void queryClient.invalidateQueries({ queryKey });
  };
  // The same object when unchanged: the field's report causes no render.
  const onDegraded = useCallback((d: boolean) => {
    setEditRun((r) => (r === null || r.degraded === d ? r : { ...r, degraded: d }));
  }, []);
  const full = [t('board.full'), t('board.fullPanels'), t('board.sectionsFull')].includes(
    s.announce,
  )
    ? s.announce
    : '';
  const statusText = refused
    ? t('board.save.editorInvalid')
    : {
        idle: full,
        saving: t('board.saving'),
        saved: t('board.saved'),
        failed: t(gone ? 'board.saveGone' : denied ? 'board.saveDenied' : 'board.saveFailed'),
        invalid: t('board.saveInvalid', { n: s.save.fields.length }),
        discardFailed: t('board.discardFailed'),
      }[s.save.status];
  // The tags field shows a save's `/tags` error (an older server's refusal reads as such).
  const tagField = tagError(s.save.status === 'invalid' ? s.save.fields : NO_FIELDS);
  const tagsError =
    tagField === null
      ? null
      : tagsUnsupported(tagField)
        ? t('board.save.tagsUnsupported')
        : fieldMessage(tagField.messageKey);
  // Errors outside any panel and section title (the board title, the time) show under the status
  // line, and so does an older server's refusal of a map panel (plan #234 Part 1 §4.5).
  const invalid = s.save.status === 'invalid' ? s.save.fields : NO_FIELDS;
  const boardErrors = invalid.filter(
    (f) =>
      geomapUnsupported(s.draft, f) ||
      (!PANEL_POINTER.test(f.pointer) &&
        !SECTION_TITLE_POINTER.test(f.pointer) &&
        !variableError(f)),
  );
  // A variable's problems show under its field in the Variables dialog (#300): one line here.
  const variablesInvalid = invalid.some(variableError);
  const titleErrorOf = (j: number): string | null => {
    const f = invalid.find((x) => x.pointer === `/sections/${String(j)}/title`);
    return f === undefined ? null : fieldMessage(f.messageKey);
  };

  // Stable, so a memoised `PanelFrame` whose panel is unchanged skips the page's renders (#111).
  // The editor opens in a transition: React renders the dialog in slices that yield to the
  // browser instead of in one long task after the click (#111, PRF-005).
  const onEdit = useCallback((id: string) => {
    // The editor's chunk starts with the click, beside the transition's render (#752).
    preloadBoardEditors().catch(() => undefined);
    if (!editRef.current) setSolo(true);
    startTransition(() => {
      dispatch({ type: 'enterEdit' });
      dispatch({ type: 'select', id });
    });
  }, []);
  // What the variables have picked, for the announcements (#888 A3c): read when one is made.
  const statesRef = useRef<ReadonlyMap<string, VarState>>(NO_STATES);
  const shownNow = useCallback(() => {
    const states = statesRef.current;
    return (title: string): string => shownTitle(title, states);
  }, []);
  const onKeyOp = useCallback(
    (id: string, op: LayoutOp) => {
      dispatch({ type: 'keyOp', id, op, shown: shownNow() });
    },
    [shownNow],
  );
  // Closing the editor. In a one-panel edit a change is saved first: the dialog stays open, with
  // the status, until the save lands (`saveOk` then returns to View mode) or shows why it did not.
  const requestClose = (): boolean => {
    if (!solo) return true;
    if (busy) return false;
    if (dirty) {
      save();
      return false;
    }
    return true;
  };
  const closeEditor = (): void => {
    if (!solo) {
      dispatch({ type: 'select', id: null });
      return;
    }
    dispatch({ type: 'exitEdit' });
    setSolo(false);
  };
  // From the panel menu (plan #64 Q3): the change needs a save, so it enters Edit mode.
  const onDuplicate = useCallback(
    (id: string) => {
      setSolo(false);
      dispatch({ type: 'enterEdit' });
      dispatch({ type: 'duplicatePanel', id, shown: shownNow() });
    },
    [shownNow],
  );
  const onRemove = useCallback((id: string) => {
    setSolo(false);
    dispatch({ type: 'enterEdit' });
    dispatch({ type: 'removePanel', id });
    setFocusAdd(true);
  }, []);
  // A table's sort, filters and columns from its body, in Edit mode (#414).
  const onVis = useCallback((id: string, vis: DataPanelSpec['vis']) => {
    dispatch({ type: 'updatePanel', id, patch: { vis } });
  }, []);
  // A table column's name and format from its header (#888).
  const latestState = useRef(s);
  useLayoutEffect(() => {
    latestState.current = s;
  });
  const onColumn = useCallback<NonNullable<PanelFrameProps['onColumn']>>(
    (id, column, patch, how) => {
      const { draft: now, held } = latestState.current;
      const p = allPanels(now).find((x) => x.panel.id === id)?.panel;
      if (p === undefined || !isDataPanel(p)) return false;
      const to = formatColumn(p.vis, held[id] ?? null, column, patch);
      if (to === null) return false;
      if (how !== 'check')
        dispatch({ type: 'updatePanel', id, patch: { vis: to.vis }, held: to.held });
      return true;
    },
    [],
  );
  // A series' colour from its swatch in the legend (#888, T28-004).
  const [colourHeld] = useState(heldUndo);
  const onColour = useCallback<OnSeriesColour>(
    (id, series, all, colour, how) => {
      const { draft: now, held } = latestState.current;
      const p = allPanels(now).find((x) => x.panel.id === id)?.panel;
      if (p === undefined || !isDataPanel(p)) return 'full';
      const to = seriesTarget(series, all);
      if (typeof to === 'string') return to;
      const was = { fields: p.vis.fields, held: held[id] ?? null };
      const next = formatColumn(p.vis, was.held, series, { colour }, to);
      if (next === null) return 'full';
      if (how === 'set') {
        colourHeld.note(id, next.held);
        dispatch({ type: 'updatePanel', id, patch: { vis: next.vis }, held: next.held });
      }
      return () => {
        const at = allPanels(latestState.current.draft).find((x) => x.panel.id === id)?.panel;
        if (at === undefined || !isDataPanel(at)) return;
        const patch = { vis: withFields(at.vis, was.fields) };
        const back = colourHeld.back(id, latestState.current.held[id] ?? null, was.held);
        dispatch({ type: 'updatePanel', id, patch, held: back });
      };
    },
    [colourHeld],
  );
  // The Inspector (T25-001, T25-012): it closes when its panel goes or its query or vis changes.
  const draft = s.draft;
  const originKey = useCallback(
    (id: string | null): string | null => {
      const p = allPanels(draft).find((x) => x.panel.id === id)?.panel;
      return p === undefined ? null : JSON.stringify([p.query, p.queries, p.vis]);
    },
    [draft],
  );
  const onEditQuery = useCallback(
    (o: InspectOrigin) => {
      if (o.panelId !== null && mayEdit) onEdit(o.panelId);
    },
    [onEdit, mayEdit],
  );
  const panelProps = (p: PanelSpec): PanelFrameProps => ({
    panel: p,
    tenant,
    readOnly: busy,
    selected: edit && s.selected === p.id,
    onEdit,
    onKeyOp,
    onDuplicate,
    onRemove,
    onVis,
    onColumn,
    onColour,
    ...(editRun?.id === p.id
      ? { runTexts: editRun.texts, runSeq: editRun.seq, runDegraded: editRun.degraded }
      : {}),
  });

  // One grid for both modes (#111): entering or leaving Edit mode changes its props, not the
  // components, so no panel mounts again.
  const grid = (panels: readonly PanelSpec[], ref: GridRef) =>
    BoardGrid === null ? null : (
      <BoardGrid
        mode={chromeMode}
        panels={panels}
        readOnly={busy}
        onLayout={(items) => {
          dispatch({ type: 'layout', grid: ref, items });
        }}
        onBlocked={(p) => {
          dispatch({ type: 'announce', text: blockedText(p, shownNow()) });
        }}
        renderPanel={(p) => <PanelFrame {...panelProps(p)} />}
      />
    );

  const empty = s.draft.panels.length === 0 && s.draft.sections.length === 0;
  const livePanels = useMemo(() => allPanels(s.draft).map((x) => x.panel.id), [s.draft]);
  // One events request for the whole board (plan #64 Part C §3.8): every grid and section counts,
  // collapsed ones too, and none is made before the board's time is ready.
  const events = useBoardEvents(tenant, timeReady && livePanels.length > 0);
  // The linked rules of every panel (#526 §4.1): one read per window, polled; fails closed.
  const tenantInfo = useSessionTenant(tenant);
  const boardAlerts = useBoardAlerts(tenantInfo, uid, timeReady && livePanels.length > 0);
  // The alert that the board was opened for (#793): from its page in the history.
  const pageRef = useRef<HTMLDivElement>(null);
  const { shown, line: shownLine } = useAlertShown({
    tenant,
    spec: s.draft,
    page: pageRef,
    isCollapsed: (id) =>
      s.draft.sections.some(
        (x) => x.id === id && isCollapsed(chromeMode, x, boardParams.params.sections),
      ),
    expand: (id) => {
      setOverrideError(boardParams.setSectionOverride(id, false));
    },
  });
  const alerts = useMemo(
    () => ({
      ...boardAlerts,
      announce: (text: string) => {
        dispatch({ type: 'announce', text });
      },
    }),
    [boardAlerts],
  );
  // The variables (plan #289 §4.2–§4.4): the referenced names the board does not define keep
  // their text chip and plain string; the defined ones resolve from the URL, the default and their
  // lists, and every panel reads their values, states and labels.
  // Keyed by the names, so a draft edit that keeps them renders no panel (#111).
  // The variable queries' references count too (#289 review r1): a name they use that the board
  // does not define is a legacy chip, and its URL value goes into their list requests.
  const legacyKey = [
    ...new Set([
      ...boardVariables(s.draft),
      ...defs.flatMap((d) => (d.query === undefined ? [] : referencedVariables(d.query.text))),
    ]),
  ]
    .filter((n) => !definedNames.has(n))
    .join(' ');
  const legacy = useMemo(() => (legacyKey === '' ? [] : legacyKey.split(' ')), [legacyKey]);
  const variables = useVariableLists({
    tenant,
    uid,
    defs,
    address: boardParams.params.vars,
    legacy,
    timeReady,
  });
  useLayoutEffect(() => {
    statesRef.current = variables.states;
  });
  const run = useMemo(() => {
    const vars = new Map<string, VarValue>();
    const displayVars = new Map<string, string>();
    for (const [n, st] of variables.states) {
      // A text says All of a listed All that loads or is empty too; nothing is sent for it.
      if ((st.kind === 'empty' || st.kind === 'loading') && st.selection !== undefined)
        displayVars.set(n, displayOf(st.selection));
      if (st.kind !== 'ready') continue;
      vars.set(n, st.value);
      displayVars.set(n, st.display);
    }
    const labels = new Map(defs.map((d) => [d.name, d.label === '' ? d.name : d.label]));
    return { vars, displayVars, labels };
  }, [variables.states, defs]);
  // Alert authoring on the chart (#527 §3.4): the open request and what each entry needs of the
  // board. `savedPanel` reads the board's state when it is asked (an entry opens, a menu shows), so
  // the value changes only with the request and the head: no panel renders for a draft edit (#111).
  const [authorRequest, setAuthorRequest] = useState<AuthoringRequest | null>(null);
  // The open request's panel, for the focus after its dialog closes.
  const authorPanel = useRef<string | null>(null);
  useLayoutEffect(() => {
    authorPanel.current = authorRequest?.panelId ?? null;
  });
  // The dialog's own restore target can be gone (the menu item, the alert list's button, or the
  // loading shell that held the focus as the chunk arrived, #752 review r3): focus that is lost
  // goes back to the panel's menu button.
  const closeAuthoring = useCallback(() => {
    const id = authorPanel.current;
    setAuthorRequest(null);
    if (id !== null) refocusIfLost(document, id);
  }, []);
  // A request (the menu, the Inspector, an alert's Compare) starts the dialogs' chunk (#752).
  const openAuthoring = useCallback((r: AuthoringRequest) => {
    preloadPanelAlertDialogs();
    setAuthorRequest(r);
  }, []);
  const stateRef = useRef(s);
  useLayoutEffect(() => {
    stateRef.current = s;
  });
  const headTitle = s.head.title;
  const headVersion = s.head.version;
  const authoring = useMemo<AlertAuthoring>(
    () => ({
      request: authorRequest,
      open: openAuthoring,
      close: closeAuthoring,
      board: { uid, title: headTitle, version: headVersion },
      savedPanel: (id) => savedPanel(stateRef.current, id),
    }),
    [authorRequest, openAuthoring, closeAuthoring, uid, headTitle, headVersion],
  );
  // The Inspector's Create alert on a board panel (#527 §4.1): refused with its reason, or the
  // panel's alert window seeded from the inspect. Stable: it reads the board as it is when pressed.
  const authoringRef = useRef({ authoring, vars: run.vars, draft: s.draft });
  useLayoutEffect(() => {
    authoringRef.current = { authoring, vars: run.vars, draft: s.draft };
  });
  const onCreateAlert = useCallback((req: InspectRequest): string | null => {
    const { authoring: a, vars, draft: d } = authoringRef.current;
    const id = req.origin.panelId;
    const panel = id === null ? undefined : allPanels(d).find((x) => x.panel.id === id)?.panel;
    if (id === null || panel === undefined || !isDataPanel(panel)) return null;
    const block = addAlertBlock(panel, a.savedPanel(id), vars, statesRef.current);
    if (block !== null) return ta(`alerts.panel.block.${block}`);
    a.open({ kind: 'create', panelId: id, inspect: req });
    return null;
  }, []);
  const eventsNotice = events.failed
    ? t('board.events.failed')
    : events.truncated
      ? t('board.events.truncated')
      : '';

  // The failing panels in view (#282 Part 2a §4.9): reported by each mounted board panel.
  const { health, failing } = useBoardHealthStore();

  const page = (
    <div ref={pageRef} className={cx(styles['page'])}>
      <div className={cx(styles['bar'])}>
        <ContextSummary />
        {failing > 0 && (
          <span className={cx(styles['health'])} data-board-health="">
            <span
              aria-hidden="true"
              className={cx(styles['healthGlyph'], StateEncoding.failing.className)}
            >
              {StateEncoding.failing.glyph}
            </span>
            {failing === 1
              ? t('board.status.failingOne')
              : t('board.status.failingMany', { n: failing })}
          </span>
        )}
        <BoardFilterBar variables={legacy} defined={defs} lists={variables} state={boardParams} />
        {edit && !solo ? (
          <BoardToolbar
            mode="edit"
            busy={busy}
            dirty={dirty}
            savesTime={s.draft.time !== undefined}
            savesRefreshZone={s.draft.refresh !== undefined || s.draft.timeZone !== undefined}
            onAdd={() => {
              dispatch({ type: 'addPanel' });
            }}
            onAddWidget={(def) => {
              addWidget(def);
            }}
            onAddSection={() => {
              dispatch({ type: 'addSection' });
            }}
            tags={s.draft.tags ?? []}
            tagsError={tagsError}
            onTags={(tags) => {
              dispatch({ type: 'setTags', tags });
            }}
            variables={{
              variables: defs,
              tenant,
              uid,
              address: boardParams.params.vars,
              timeReady,
              onChange: (variables) => {
                dispatch({ type: 'setVariables', variables });
              },
            }}
            onSaveTime={(on) => {
              dispatch({
                type: 'setTime',
                time: on ? { from: time.search.from, to: time.search.to } : null,
              });
            }}
            onSaveRefreshZone={(on) => {
              // The session's refresh and zone (the URL's), saved as what the board opens with.
              dispatch({
                type: 'setRefreshZone',
                value: on
                  ? { refresh: time.search.refresh, timeZone: time.zoneParam ?? BROWSER_ZONE }
                  : null,
              });
            }}
            note={note}
            onNote={setNote}
            onDiscard={discard}
            onSave={() => {
              save();
            }}
            onDone={done}
          />
        ) : (
          <BoardToolbar
            mode="view"
            onHistory={() => {
              void navigate({ pathname: `${location.pathname}/history`, search: location.search });
            }}
            onEdit={
              mayEdit
                ? () => {
                    // In a transition, as the panel editor's opening (#111): React renders the Edit
                    // chrome in slices.
                    setSolo(false);
                    startTransition(() => {
                      dispatch({ type: 'enterEdit' });
                    });
                  }
                : null
            }
          />
        )}
      </div>
      {edit && !solo ? (
        <p role="status" aria-label={t('board.saveStatus')} className={cx(styles['status'])}>
          {statusText}
        </p>
      ) : (
        <p role="status" className={cx(styles['status'])}>
          {overrideError === null ? '' : t(overrideError)}
        </p>
      )}
      {boardErrors.map((f) => (
        <p key={f.pointer} className={cx(styles['status'])}>
          {saveFieldMessage(s.draft, f)}
        </p>
      ))}
      {variablesInvalid && <p className={cx(styles['status'])}>{t('varEditor.invalid')}</p>}
      <p aria-live="polite" className={cx(styles['live'])} data-board-live="">
        {s.announce}
      </p>
      {reload !== null && (
        <p className={cx(styles['notice'])}>
          {reload === 'gone' ? t('board.reloadGone') : t('board.reloadFailed')}
        </p>
      )}
      {newer && (
        <p role="status" className={cx(styles['notice'])} data-board-newer="">
          {tp('board.newer')}
        </p>
      )}
      {s.remote !== null && (
        <p className={cx(styles['notice'])}>{t('board.remote', { version: s.remote.version })}</p>
      )}
      <p role="status" className={cx(styles['status'])} data-board-events-notice="">
        {eventsNotice}
      </p>
      <p role="status" className={cx(styles['status'])} data-board-alerts-notice="">
        {alerts.failed ? t('board.alerts.failed') : ''}
      </p>
      {shownLine}
      <div className={cx(styles['workspace'])}>
        <div className={cx(styles['grids'])}>
          {/* One state for every grid: until the grid chunk arrives the board shows none, so
              no grid is placed above another that has not (#111). */}
          {empty && !edit ? (
            <EmptyState title={t('board.noPanels')} />
          ) : gridChunk.kind === 'failed' ? (
            <LoadFailed load={gridChunk} />
          ) : gridChunk.kind === 'loading' ? (
            <div data-board-grid="" aria-busy="true" />
          ) : (
            <>
              {(s.draft.panels.length > 0 || edit) && grid((drawn ?? s.draft).panels, 'top')}
              {(drawn ?? s.draft).sections.map((sec, j) => {
                const collapsed = isCollapsed(chromeMode, sec, boardParams.params.sections);
                return (
                  <BoardSection
                    key={sec.id}
                    section={sec}
                    index={j}
                    mode={chromeMode}
                    collapsed={collapsed}
                    busy={busy}
                    titleError={titleErrorOf(j)}
                    onToggle={() => {
                      if (edit && !solo) {
                        dispatch({ type: 'toggleSection', id: sec.id });
                        return;
                      }
                      // Only a state that differs from the saved one is written to the URL.
                      const next = !collapsed;
                      setOverrideError(
                        boardParams.setSectionOverride(
                          sec.id,
                          next === sec.collapsed ? null : next,
                        ),
                      );
                    }}
                    onTitle={(title) => {
                      dispatch({ type: 'updateSection', id: sec.id, title });
                    }}
                    onAddPanel={() => {
                      dispatch({ type: 'addPanel', grid: j });
                    }}
                    onAddWidget={(def) => {
                      addWidget(def, j);
                    }}
                    onRemove={() => {
                      dispatch({ type: 'removeSection', id: sec.id });
                    }}
                  >
                    {grid(sec.panels, j)}
                  </BoardSection>
                );
              })}
            </>
          )}
        </div>
        {dialogPanel !== null && selected !== undefined && (
          <PanelEditorSlot
            key={dialogPanel.id}
            panel={dialogPanel}
            tenant={tenant}
            pointer={panelPointer(selected.grid, selected.index)}
            fields={s.save.status === 'invalid' ? s.save.fields : NO_FIELDS}
            readOnly={busy}
            statusText={statusText}
            runTexts={editRun?.id === dialogPanel.id ? editRun.texts : savedRunTexts(dialogPanel)}
            runSeq={editRun?.id === selected.panel.id ? editRun.seq : 0}
            runDegraded={editRun?.id === selected.panel.id ? editRun.degraded : false}
            onDegraded={onDegraded}
            onRun={runEdited}
            held={s.held[selected.panel.id] ?? null}
            onChange={(patch, held) => {
              dispatch({
                type: 'updatePanel',
                id: selected.panel.id,
                patch,
                ...(held === undefined ? {} : { held }),
              });
            }}
            onRemove={() => {
              setSolo(false);
              dispatch({ type: 'removePanel', id: selected.panel.id });
            }}
            onClose={closeEditor}
            onCloseRequest={requestClose}
          />
        )}
        {dialogWidget !== null && widgetDef !== undefined && selected !== undefined && (
          <WidgetEditorSlot
            key={dialogWidget.id}
            panel={dialogWidget}
            def={widgetDef}
            pointer={panelPointer(selected.grid, selected.index)}
            fields={s.save.status === 'invalid' ? s.save.fields : NO_FIELDS}
            readOnly={busy}
            statusText={statusText}
            original={originalVis}
            onChange={(patch) => {
              dispatch({ type: 'updateWidget', id: dialogWidget.id, patch });
            }}
            onRemove={() => {
              setSolo(false);
              dispatch({ type: 'removePanel', id: dialogWidget.id });
            }}
            onClose={closeEditor}
            onCloseRequest={requestClose}
            onLocalInvalid={onLocalInvalid}
          />
        )}
      </div>
      {guard.asked && <BoardGuard onKeep={guard.stay} onDiscard={guard.leave} />}
      {doneGuard && (
        <BoardGuard
          onKeep={() => {
            setDoneGuard(false);
          }}
          onDiscard={() => {
            setDoneGuard(false);
            dispatch({ type: 'loaded', board: s.head });
            setNote('');
            dispatch({ type: 'exitEdit' });
          }}
        />
      )}
      {s.conflict !== null && (
        <BoardConflict
          current={s.conflict}
          newer={isNewerBoard(s.conflict.spec)}
          onKeep={() => {
            dispatch({ type: 'conflictClosed' });
          }}
          onOverwrite={() => {
            if (s.conflict !== null) save(s.conflict.etag);
          }}
          onTakeTheirs={() => {
            if (s.conflict === null) return;
            dispatch({ type: 'loaded', board: s.conflict });
            setNote('');
            // A one-panel edit has nothing left to edit: back to View mode.
            if (solo) {
              dispatch({ type: 'exitEdit' });
              setSolo(false);
            }
          }}
        />
      )}
    </div>
  );
  // Every panel of the board reads its variables, width store, viewport tracker and time gate here.
  // A refresh's charts glide together (`FollowGate`).
  const board = (
    <BoardRunProvider
      tenant={tenant}
      vars={run.vars}
      states={variables.states}
      displayVars={run.displayVars}
      labels={run.labels}
      timeReady={timeReady}
      livePanels={livePanels}
    >
      <FollowGateContext.Provider value={followGate}>
        <BoardEventsContext.Provider value={events}>
          <BoardAlertsContext.Provider value={alerts}>
            <AlertShownContext.Provider value={shown}>
              <BoardModeContext.Provider value={chromeMode}>
                <BoardFiltersContext.Provider value={boardFilters}>
                  <BoardHealthContext.Provider value={health}>
                    <AlertAuthoringContext.Provider value={authoring}>
                      <AlertWindowPanelContext.Provider value={authorRequest?.panelId ?? null}>
                        <InspectorHost
                          surface="board"
                          filters={boardParams.params.filters}
                          originKey={originKey}
                          onEditQuery={onEditQuery}
                          {...(mayAlert ? { onCreateAlert } : {})}
                        >
                          {page}
                        </InspectorHost>
                      </AlertWindowPanelContext.Provider>
                    </AlertAuthoringContext.Provider>
                  </BoardHealthContext.Provider>
                </BoardFiltersContext.Provider>
              </BoardModeContext.Provider>
            </AlertShownContext.Provider>
          </BoardAlertsContext.Provider>
        </BoardEventsContext.Provider>
      </FollowGateContext.Provider>
    </BoardRunProvider>
  );
  return <NoWriting on={newer}>{board}</NoWriting>;
}

// The widget gallery (dev and stub builds) takes the board's widget modules from this chunk: its
// own static imports of them would split the stub build's initial chunks (#198 Part 3b).
export { BoardRunContext } from '../../boards/boardRunContext';
export { WIDGETS } from '../../widgets/registry';
export { WidgetBody } from '../../widgets/WidgetBody';
// The widget gallery's Board list pages prime a panel's cache under its key (plan #216 Part 2a).
export { boardListKey } from '../../widgets/boardList/source';
export { boardListOptions } from '../../widgets/boardList/options';
