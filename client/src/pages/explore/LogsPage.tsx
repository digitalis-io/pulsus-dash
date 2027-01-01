/**
 * Query › LogQL (SRF-033, SRF-035, SRF-036, SRF-081; T09 §4.10): one query, as a search box with chips and as its text; the
 * fields of the lines beside them; the volume and the lines, or a chart for a query that counts. The text in the address is
 * what runs. A run makes the page's reads through one gate (`ReadGate`): the lines and the volume, then the fields.
 * Another query, range, order or tenant is a new key, so the reads before it are cancelled and can't answer any more.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useSessionTenant } from '../../alerts/boardAlerts';
import { useExploreAlerts } from '../../alerts/exploreAlerts';
import { useCan } from '../../app/can';
import { ApiContext, useApi } from '../../app/providers';
import { isApiError } from '../../api/types';
import type { SavedQuerySpec } from '../../api/savedQueries';
import type { LogBegin } from '../../api/logFields';
import type { LogLevel } from '../../data/logFrame';
import { barSteps } from '../../data/step';
import { levelField, levelValues, type KnownFields } from '../../editor/lang/logql/box';
import { countQuery } from '../../editor/lang/logql/count';
import type { Edit, FieldRef, Refusal } from '../../editor/lang/logql/edit';
import { inEverything, lacksPlace, mayBeEverything } from '../../editor/lang/logql/everything';
import { lineRows } from '../../editor/lang/logql/lineTexts';
import { readQuery } from '../../editor/lang/logql/read';
import type { Diagnostic } from '../../editor/lang/types';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import {
  closed,
  knownLabels,
  knownOf,
  longerRange,
  placeLabel,
  refusedFor,
  takesPlace,
} from '../../explore/logs/choices';
import { Draft, useDraft } from '../../explore/query/draft';
import { gatedApi } from '../../explore/logs/gatedApi';
import { insteadOfText, planBox, type Notice } from '../../explore/logs/planBox';
import { PAGE_READS, ReadGate } from '../../explore/query/readGate';
import { everythingNote, useBegin } from '../../explore/logs/useBegin';
import { useLogFields, useLogLabels, type LogFieldsAsk } from '../../explore/logs/useLogFields';
import { useLogQuery } from '../../explore/logs/useLogQuery';
import { useNarrow } from '../../explore/query/useNarrow';
import {
  firstPageError,
  layoutOf,
  logsStatusView,
  nextLast,
  pagerInput,
  type LastLogsResult,
} from '../../explore/logsRun';
import { logName } from '../../explore/saved/name';
import { overQueryLimit } from '../../explore/querySize';
import { useStepWidth } from '../../explore/stepWidth';
import { useElementWidth } from '../../explore/useElementWidth';
import type { Refusal as RunRefusal } from '../../explore/useExploreRun';
import { useLogqlModules } from '../../explore/useLogqlModules';
import { useLogsVolume } from '../../explore/useLogsVolume';
import { tl } from '../../i18n/messages.logPage';
import { t } from '../../i18n/t';
import { InspectorHost } from '../../inspector/host';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { inTextField } from '../../kit/inTextField';
import { LinePartsContext, litOf } from '../../logs/lineParts';
import { LineActionsContext, type LineActions } from '../../logs/lineActions';
import { leafAt, refOf } from '../../logs/lineField';
import { nothingIn, useKeptEmpty } from '../../logs/useKeptEmpty';
import { useKeptPager } from '../../logs/useKeptPager';
import { useLogPager, useLogPagerState } from '../../logs/useLogPager';
import { ContextSummary } from '../../shell/ContextSummary';
import { CopyResult } from '../../shell/CopyResult';
import { usePageTitle } from '../../shell/PageTitle';
import { useCopyLink } from '../../shell/useCopyLink';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { writeLogsParams, type LogsParams } from '../../state/logsParams';
import { useExploreFilters } from '../../state/useExploreFilters';
import { useLogsParams } from '../../state/useLogsParams';
import { useTimeContext } from '../../state/useTimeContext';
import { buildShareUrl, parseViewUrl } from '../../state/viewUrl';
import { useFlat } from './ExploreAlerts';
import browse from './browse/browse.module.css';
import { PageSwitch } from './browse/PageSwitch';
import { ExploreFilters } from './ExploreFilters';
import { FieldActions } from './logs/FieldActions';
import { FieldsSheet } from './logs/FieldsSheet';
import { LogFieldsRail } from './logs/LogFieldsRail';
import { LogLinesCard } from './logs/LogLinesCard';
import { LogQueryBar } from './logs/LogQueryBar';
import styles from './logs/LogResults.module.css';
import type { LogSearchBoxHandle } from './logs/LogSearchBox';
import { Message, NoLines, Places, SlowRead, Stopped, type Longer } from './logs/LogStates';
import { LogVolumeCard } from './logs/LogVolumeCard';
import { LogsMetricCard } from './LogsMetricCard';
import { SavedButton, SaveQueryButton } from './saved/SavedButton';
import { nearList, nearSave, useSavedQueries } from './saved/useSavedQueries';
import { QueryStatus } from './QueryStatus';

const NO_PATTERNS: ReadonlySet<string> = new Set();
const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);
const NO_NOTICES: readonly Notice[] = Object.freeze([]);
const nameOfSpec = (s: SavedQuerySpec): string => logName(s.queries[0]?.text ?? '');
const QUARTER_HOUR = 15 * 60_000;
/** What each point of an alert made from log lines counts. */
const ALERT_RANGE = '5m';

const said = (text: string): readonly Notice[] => [{ text, near: [], name: null }];
/** Shown only while that is so. */
const LOOKING = said(tl('every.looking'));
const NO_EVERYTHING = said(tl('every.none'));
const whyNot = (r: Refusal | 'same'): readonly Notice[] => said(tl(`no.${r}`));

/** The first line in sight gets the focus; from there the keys are the list's own (T26-008). */
function focusLines(): void {
  const list = document.querySelector<HTMLElement>('[data-log-scroller]:not([inert])');
  list?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

export function LogsPage(): JSX.Element {
  const api = useApi();
  const gated = useMemo(() => gatedApi(api, new ReadGate(PAGE_READS)), [api]);
  return (
    <ApiContext.Provider value={gated}>
      <LogsView />
    </ApiContext.Provider>
  );
}

function LogsView(): JSX.Element {
  usePageTitle(t('explore.logs.title'));
  const api = useApi();
  const queryClient = useQueryClient();
  const { tenant } = useShellRoute();
  const time = useTimeContext();
  const { window: win, dispatch, refreshEpoch, manualEpoch, search, timeZone } = time;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { params, saved, set } = useLogsParams();
  // The board's label filters, which the server applies to every selector (#193, T25-010).
  const exploreFilters = useExploreFilters();
  const { q, dir } = params;
  const narrow = useNarrow();

  const editorRef = useRef<QueryEditorHandle>(null);
  const runButtonRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<LogSearchBoxHandle>(null);

  // The range as written: a refresh keeps it (`data/answered.ts`).
  const range = `${search.from}|${search.to}|${timeZone}`;
  const ask = useMemo<LogFieldsAsk>(
    () => ({
      tenant,
      q,
      window: win,
      range,
      epoch: manualEpoch,
      filters: exploreFilters.filters,
    }),
    [tenant, q, win, range, manualEpoch, exploreFilters.filters],
  );
  const labels = useLogLabels(ask, null, '', true);
  // A name that a label or metadata has anywhere: more are safer than fewer (`EditOptions`).
  const labelNames = useMemo(
    () => (labels.values === null ? undefined : [...labels.values, 'detected_level']),
    [labels.values],
  );
  const read = useMemo(() => readQuery(q), [q]);
  const counts = read.kind === 'metric';
  const empty = q.trim() === '';
  // The query for everything (T09-030): where one has no place to look in, and for what the page says of one about everything.
  const [needsBegin, setNeedsBegin] = useState(false);
  const begin = useBegin(ask, needsBegin || lacksPlace(read) || mayBeEverything(read));
  const everything = begin.text;
  const query = useLogQuery(q, saved, set, editorRef, labelNames, tenant, everything);
  const { draft, apply, fill, run, undo, redo } = query;
  const draftLacks = useDraft(draft, (d) => lacksPlace(readQuery(d)));
  if (draftLacks && !needsBegin) setNeedsBegin(true);
  // What the page filled in by itself is the one of the range that is chosen, until somebody touches it.
  const isFilled = query.isFilled();
  const isJustEverything = empty || isFilled;
  // Those of other times, which a query may still come from.
  const [given, setGiven] = useState<{ readonly of: string; readonly all: readonly LogBegin[] }>({
    of: tenant,
    all: [],
  });
  const { answer } = begin;
  if (given.of !== tenant) setGiven({ of: tenant, all: [] });
  else if (answer?.text != null && !given.all.some((b) => b.text === answer.text)) {
    setGiven({ of: tenant, all: [...given.all, answer] });
  }
  useEffect(() => {
    if (everything !== null && isJustEverything && q !== everything) fill(q, everything);
  }, [everything, isJustEverything, q, fill]);
  /** There is no query to show lines of. */
  const isStuck = empty && begin.why !== null;

  // --- the run ---

  const modules = useLogqlModules();
  const [resultsRef, widthPx] = useElementWidth<HTMLDivElement>();
  const step = useStepWidth(win, widthPx);
  // The volume's bars: at most a step per 4 px of their plot (#849).
  const volumeStep = useStepWidth(win, widthPx === null ? null : barSteps(widthPx));
  // Nothing runs before the field is final (the editor, or the fallback text area when it failed)
  // and the language has loaded or an import failed (LP20–LP22, #147), as on Explore › Metrics.
  const editorReady = modules.editor !== null || modules.editorFailed;
  const loaded = editorReady && (modules.lang !== null || modules.failed);
  const runStep = loaded ? step : null;
  const runReady = runStep !== null;
  const urlRefusal = useMemo(() => (overQueryLimit(q) ? ('queryTooLarge' as const) : null), [q]);

  const [runSeq, setRunSeq] = useState(0);
  const generation = `${String(refreshEpoch)}.${String(runSeq)}`;
  const asked = useMemo(
    () =>
      pagerInput({ tenant, q, window: win, step: runStep, dir, filters: exploreFilters.filters }),
    [tenant, q, win, runStep, dir, exploreFilters.filters],
  );
  const runKey = asked === null ? null : `${generation}|${JSON.stringify(asked)}`;
  // Stop is about one run: the next one reads again.
  const [stoppedKey, setStoppedKey] = useState<string | null>(null);
  const stopped = runKey !== null && stoppedKey === runKey;
  const input = stopped ? null : asked;
  const pager = useLogPager(input, api, generation);
  const state = useLogPagerState(pager);
  const runError = firstPageError(state);
  const scope = `${tenant}|${exploreFilters.key}`;
  const shown = useKeptPager(
    pager,
    state,
    scope,
    JSON.stringify([q, dir, range]),
    isApiError(runError, 'queryInvalid'),
  );
  const refused = refusedFor(runError);
  const keptEmpty = useKeptEmpty(
    pager,
    state,
    input === null ? null : JSON.stringify([scope, q, range]),
  );
  const volume = useLogsVolume({
    tenant,
    q,
    window: win,
    step: loaded ? volumeStep : null,
    enabled:
      q.trim() !== '' &&
      urlRefusal === null &&
      runStep !== null &&
      !counts &&
      !stopped &&
      refused === null,
    filters: exploreFilters.filters,
    range,
  });

  // The last first-page answer of this tenant (§4.2), kept while rendering: a tenant switch never
  // shows the old tenant's layout or series, even for one frame.
  const [last, setLast] = useState<LastLogsResult | null>(null);
  const cur = nextLast(last, tenant, state, exploreFilters.key);
  if (cur !== last) setLast(cur);
  const layout = counts
    ? 'series'
    : empty
      ? 'streams'
      : layoutOf(state?.phase ?? null, cur?.layout ?? null);
  // The rules covering the metric answer's query (#647 §4.1): read only while it is the current
  // pager's settled answer (its text, window and run; not a kept one) and the chart is in 2D.
  const tenantInfo = useSessionTenant(tenant);
  const [flat, onView3d] = useFlat();
  const metric = state?.phase === 'series' && state.series === cur?.series ? cur.series : null;
  const alerts = useExploreAlerts(
    tenantInfo,
    'logql',
    metric === null ? null : q,
    q,
    flat && metric !== null,
  );

  // --- the fields ---

  const lines = q.trim() !== '' && layout === 'streams' && refused === null;
  const fields = useLogFields(ask, lines && state?.phase === 'streams');
  const known = useMemo<KnownFields | null>(() => {
    // It is changed in its text only: nothing to wait for.
    if (counts) return knownLabels([]);
    if (q.trim() === '')
      return labels.values === null && !labels.failed ? null : knownLabels(labels.values ?? []);
    if (fields.answer !== null && !fields.waiting)
      return knownOf(fields.answer, labels.values ?? []);
    const failed = fields.failed || state?.phase === 'failed' || stopped;
    if (!failed) return null;
    // Of the query before, else only labels: better than to wait for what doesn't come.
    return fields.answer === null
      ? knownLabels(labels.values ?? [])
      : { ...knownOf(fields.answer), complete: false };
  }, [q, counts, labels.values, labels.failed, fields, state?.phase, stopped]);

  // --- the box, the chips and the clicks ---

  // Outside the state of the page: a key re-renders the box, not the lines.
  const [box] = useState(() => new Draft(''));
  const [notices, setNotices] = useState<readonly Notice[]>(NO_NOTICES);
  /** The fields that the box was read with: its notices are about these, not about those of the query that came of it. */
  const readWith = useRef<KnownFields | null>(null);
  /** The box waits for the query for everything, or for the fields, and goes on by itself. */
  const [waits, setWaits] = useState<{
    readonly for: 'place' | 'fields';
    readonly visit: string;
  } | null>(null);
  /** A press that waits for the query for everything. */
  const [later, setLater] = useState<{
    readonly text: string;
    readonly edits: Edit | readonly Edit[];
    readonly visit: string;
  } | null>(null);

  const onBox = useCallback(
    (text: string) => {
      box.set(text);
      setWaits(null);
    },
    [box],
  );
  const { isOpen } = begin;
  const { visit, turnAway } = query;
  /** In which query `LOOKING` was said. */
  const [lookedAt, setLookedAt] = useState('');
  /** What is said of an edit that couldn't be made. */
  const refusal = useCallback(
    (no: Refusal | 'same') => {
      if (no !== 'needs-label' || everything !== null) return whyNot(no);
      setNeedsBegin(true);
      setLookedAt(visit());
      return isOpen ? LOOKING : NO_EVERYTHING;
    },
    [everything, isOpen, visit],
  );
  const edit = useCallback(
    (edits: Edit | readonly Edit[]): boolean => {
      const text = draft.get();
      const no = apply(edits);
      setNotices(no === null ? NO_NOTICES : refusal(no));
      // A row of a text waits by itself, as it can still be changed.
      const isRow = 'do' in edits && edits.do === 'line';
      setLater(
        no === 'needs-label' && everything === null && !isRow
          ? { text, edits, visit: visit() }
          : null,
      );
      return no === null || no === 'same';
    },
    [apply, draft, everything, refusal, visit],
  );
  const submit = useCallback(
    (text: string) => {
      const plan = planBox(text, known, q.trim() === '');
      readWith.current = known;
      if (plan.kind === 'query') {
        run(plan.text);
        box.set('');
        setNotices(NO_NOTICES);
        return;
      }
      if (plan.edits.length > 0) {
        const no = apply(plan.edits);
        if (no !== null && no !== 'same') {
          setNotices(refusal(no));
          // It goes on once there is a query to look in.
          setWaits(
            no === 'needs-label' && everything === null ? { for: 'place', visit: visit() } : null,
          );
          return;
        }
      }
      box.set(plan.rest);
      setWaits(plan.waits ? { for: 'fields', visit: visit() } : null);
      setNotices(plan.notices);
    },
    [known, q, run, apply, box, everything, refusal, visit],
  );
  // What waited goes on when there is a query to look in, or the fields are known.
  const latest = useRef({ submit, edit, waits });
  useEffect(() => {
    latest.current = { submit, edit, waits };
  });
  useEffect(() => {
    if (everything === null || later === null || later.visit !== visit()) return;
    // Its place may be another by now.
    if (later.text.trim() === '' || draft.get() === later.text) latest.current.edit(later.edits);
  }, [everything, later, draft, visit]);
  useEffect(() => {
    const l = latest.current;
    const goesOn =
      l.waits !== null &&
      // Another query came: what it was written for is gone, and it stays in the box.
      l.waits.visit === visit() &&
      (l.waits.for === 'place' ? everything !== null || !empty : known !== null && !empty);
    if (goesOn) l.submit(box.get());
  }, [known, empty, everything, box, visit]);

  const choosePlace = useCallback(
    (label: string, value: string) => {
      const field: FieldRef = { name: label, source: 'label', parsers: [] };
      // Words that wait in the box go along; those that may be fields follow when these are known.
      const plan = planBox(box.get(), knownLabels(labels.values ?? []), true);
      const words = waits !== null && plan.kind === 'edits' ? plan : null;
      if (!edit([{ do: 'only', field, values: [value] }, ...(words?.edits ?? [])])) return;
      if (words !== null) {
        box.set(words.rest);
        setWaits(words.waits ? { for: 'fields', visit: visit() } : null);
        setNotices(words.notices);
      }
      boxRef.current?.focus();
    },
    [box, waits, labels.values, edit, visit],
  );
  const onNear = (n: Notice, name: string) => {
    const edits = insteadOfText(draft.get(), n, name, readWith.current);
    if (edits !== null) {
      edit(edits);
      return;
    }
    const next = box.get().replace(n.name ?? '', name);
    box.set(next);
    submit(next);
  };
  // What the texts of the query look for is lit in the lines; what they leave out is in none.
  const parts = useMemo(
    () => ({
      lit: litOf(
        lineRows(read, NO_PATTERNS).flatMap(({ ask }) =>
          ask === null || ask.not || ask.kind === 'address'
            ? []
            : [
                {
                  isPattern: ask.kind === 'pattern',
                  anyCase: ask.anyCase,
                  texts: ask.texts.map((x) => x.text),
                },
              ],
        ),
      ),
    }),
    [read],
  );
  const onLevel = useMemo(() => {
    const field = known === null ? null : levelField(known);
    if (field === null) return null;
    return (level: LogLevel) => {
      edit({ do: 'only', field, values: levelValues(level), anyCase: true });
    };
  }, [known, edit]);
  const [sheet, setSheet] = useState(false);
  const onType = useCallback((field: string) => {
    setSheet(false);
    boxRef.current?.focus(`${field}:`);
  }, []);

  const actions = useMemo<LineActions>(
    () => ({
      Buttons: FieldActions,
      filter: (field, value, not) => {
        edit({ do: not ? 'not' : 'only', field, values: [value] });
      },
      fieldAt: (line, pointer, outer) => {
        const leaf = leafAt(line, pointer);
        const ref = leaf && refOf(leaf, fields.answer?.fields ?? [], outer);
        return leaf && ref && { ref, value: leaf.value };
      },
    }),
    [edit, fields.answer],
  );

  // --- the text ---

  const dirty = useDraft(draft, (d) => d !== q);
  const draftOver = useDraft(draft, (d) => d !== q && overQueryLimit(d));
  const [runRefusal, setRunRefusal] = useState<RunRefusal | null>(null);
  // The window the completion lookups read, kept current. The source reads it on each lookup,
  // never while rendering, so a new window needs no new source (T09-014: one per tenant).
  const winRef = useRef(win);
  useEffect(() => {
    winRef.current = win;
  }, [win]);
  const editor = modules.editor;
  const source = useMemo(() => {
    if (editor === null) return null;
    const window = () => winRef.current;
    // eslint-disable-next-line react-hooks/refs -- `window` runs on lookups, not during render
    return editor.createLogSource({ api, queryClient, tenant, window });
  }, [editor, api, queryClient, tenant]);
  const onDraft = useCallback(
    (d: string) => {
      draft.set(d);
      // A press was about the text before.
      setLater(null);
      setRunRefusal(null);
    },
    [draft],
  );
  const onRun = useCallback(() => {
    const d = draft.get();
    setNotices(NO_NOTICES);
    if (d.trim() === '') {
      setRunRefusal(null);
      // As it is already: what was typed goes.
      run(isFilled ? q : '');
      return;
    }
    if (overQueryLimit(d)) {
      setRunRefusal('queryTooLarge');
      return;
    }
    // Only a key can reach this while not ready (the button is disabled): the status says why.
    if (!runReady) return;
    setRunRefusal(null);
    if (d !== q) {
      run(d);
      return;
    }
    setRunSeq((n) => n + 1);
    volume.rerun();
  }, [draft, run, runReady, q, volume, isFilled]);
  const runText = (d: string) => {
    setNotices(NO_NOTICES);
    run(d);
  };

  const onEscape = useCallback(() => {
    runButtonRef.current?.focus();
  }, []);
  // The Inspector closes when Explore runs another query (T25-012); ✎ focuses the editor (T25-015).
  const originKey = useCallback(() => q, [q]);
  const onEditQuery = useCallback(() => {
    editorRef.current?.focus();
  }, []);
  const onNarrow = useCallback(() => {
    dispatch({ type: 'zoom', dir: 'in' });
  }, [dispatch]);
  const setRange = useCallback(
    (from: string) => {
      dispatch({ type: 'setRange', from, to: 'now' });
    },
    [dispatch],
  );
  const longerBy = longerRange(win.toMs - win.fromMs);
  const longer: Longer | null = longerBy && {
    label: tl(longerBy.days === 1 ? 'time.last24' : 'time.last7d'),
    onPress: () => {
      setRange(longerBy.from);
    },
  };
  const onShorter = useCallback(() => {
    setRange('now-15m');
  }, [setRange]);
  // Drift's Run again: a new pager for the same run; the volume is unchanged.
  const onRerun = useCallback(() => {
    setRunSeq((n) => n + 1);
  }, []);
  const onParams = useCallback(
    (p: Partial<LogsParams>) => {
      set(p, { replace: true });
    },
    [set],
  );

  const lang = modules.lang;
  // The server maps PulsusDB's position to the raw text (ADR-0021 §3): the mapping is the identity.
  const diagnostics = useMemo(
    () =>
      !dirty && runError !== null && lang !== null
        ? lang.diagnosticsOf(q, runError, (i) => i, q)
        : NO_DIAGNOSTICS,
    [dirty, runError, lang, q],
  );
  const view = logsStatusView({
    runRefusal,
    draftOver,
    urlRefusal,
    runReady,
    editorLoaded: editorReady,
    state,
    diagnostics,
  });
  const isInvalid = view.kind === 'error' && !dirty && isApiError(runError, 'queryInvalid');
  const bracket = isInvalid ? closed(q) : null;
  const fix = bracket ?? (isInvalid && everything !== null ? inEverything(q, everything) : null);

  const { rest } = time;
  const pairsOf = useCallback(
    (text: string) => writeLogsParams(rest, { ...params, q: text }),
    [rest, params],
  );
  const savedQueries = useSavedQueries({
    lang: 'logql',
    tenant,
    saved,
    names: query.names,
    settle: query.settle,
    dirty,
    pairsOf,
    nameOf: nameOfSpec,
    onOpen: () => {
      turnAway();
      setNotices(NO_NOTICES);
      setWaits(null);
    },
  });
  const isTyped = useDraft(draft, (d) => d.trim() !== '');
  const isBoxed = useDraft(box, (d) => d !== '');

  const link = useCopyLink();
  const onCopyLink = () => {
    const at = parseViewUrl(pathname, time.anchorMs, timeZone);
    if (at === null) return;
    link.copy(
      buildShareUrl(
        globalThis.location.origin,
        { route: at.route, context: search },
        { keepRelative: false, anchorMs: time.anchorMs, timeZone, rest: time.rest },
      ),
    );
  };

  const mayAlert = useCan('alert.rule.write');
  const isLooking = everything === null && lookedAt === visit();
  const saidNow =
    notices !== LOOKING
      ? notices
      : !isLooking
        ? NO_NOTICES
        : begin.why === null
          ? LOOKING
          : NO_EVERYTHING;
  // What a query about everything has and leaves out: in the head of the lines, and in the alert that is made of it.
  const note = useMemo(() => everythingNote(read, answer, given.all), [read, answer, given.all]);
  const without = note?.without ?? null;
  // Create alert (#528 §3.5, T09): the query and the label filters go in navigation state.
  const onCreateAlert = useCallback((): string | null => {
    // An alert compares numbers: that of the lines, for a query that lists them.
    const count = countQuery(q, { range: ALERT_RANGE });
    if (!count.ok && !counts) {
      const why = tl(count.reason === 'metric' ? 'alert.no.metric' : `no.${count.reason}`);
      const no = tl('alert.no', { why });
      setNotices(said(no));
      return no;
    }
    void navigate(`/t/${tenant}/alerts/rules/new${contextSearchString(search)}`, {
      state: {
        prefill: {
          lang: 'logql',
          query: count.ok ? count.text : q,
          filters: exploreFilters.filters.map((f) => ({ label: f.key, value: f.value })),
          ...(without === null ? {} : { note: without }),
        },
      },
    });
    return null;
  }, [navigate, tenant, search, q, counts, exploreFilters.filters, without]);
  // `/` for the box, `j` and `k` for the lines, `a` for an alert; Undo and Redo where no text field has its own.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.altKey) return;
      const target = e.composedPath()[0] ?? e.target;
      const own =
        target instanceof HTMLInputElement &&
        ('logBox' in target.dataset || 'lineNew' in target.dataset) &&
        target.value === '';
      if (inTextField(target) && !own) return;
      if (target instanceof Element && target.closest('[role="dialog"]') !== null) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === '/' && !mod && !own) boxRef.current?.focus();
      else if (!mod && !own && ['j', 'k', 'a'].includes(e.key)) {
        // In a grid or a tree the letters are its own.
        if (target instanceof Element && target.closest('[role="grid"], [role="tree"]') !== null) {
          return;
        }
        if (e.key !== 'a') focusLines();
        else if (mayAlert && q.trim() !== '') onCreateAlert();
        else return;
      } else if (mod && e.key.toLowerCase() === 'z') {
        if (!(e.shiftKey ? redo() : undo())) return;
        setNotices(NO_NOTICES);
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [undo, redo, mayAlert, q, onCreateAlert]);

  // --- what shows ---

  // Places are offered where choosing one can be written into the query.
  const place = useMemo(() => placeLabel(labels.values ?? [], q), [labels.values, q]);
  const byText = refused === 'streams' && !empty && !takesPlace(q, place ?? 'app');
  const places = isStuck || (refused === 'streams' && !byText);
  // Nothing is read any more, and nothing came of it.
  const idle = stopped || state?.phase === 'failed';
  // The text has an error, said under it, and there is nothing from before to show.
  const unread =
    isApiError(runError, 'queryInvalid') &&
    (layout === 'series' ? cur?.series == null : shown.pager === pager);
  // The column of the fields is there before the first answer, so its width is the run's from the start.
  const side = !narrow && !counts && layout === 'streams' && !isStuck;
  const rail = (
    <LogFieldsRail
      key={tenant}
      fields={fields}
      ask={ask}
      draft={draft}
      onEdit={edit}
      onType={onType}
      idle={idle}
    />
  );
  const over = stopped ? (
    <Stopped old={shown.pager !== null} onAgain={onRerun} />
  ) : input !== null && (state === null || state.phase === 'pending') ? (
    <SlowRead
      key={runKey}
      onShorter={win.toMs - win.fromMs > QUARTER_HOUR ? onShorter : null}
      onStop={() => {
        setStoppedKey(runKey);
        volume.stop();
      }}
    />
  ) : empty && !isStuck ? (
    <SlowRead onShorter={null} onStop={null} />
  ) : null;
  // Values that are too much together with the others, unless the query leaves them out or names its own.
  const big = begin.answer?.without.map((w) => w.value) ?? [];
  const bigOf = begin.answer?.label ?? '';
  const named = read.selector?.items.some(
    (m) => m.kind === 'condition' && m.name === bigOf && m.value.text !== '.+',
  );
  const leaveOut =
    refused === 'streams' && big.length > 0 && named !== true
      ? {
          values: big.join(', '),
          onPress: () => {
            edit({
              do: 'not',
              field: { name: bigOf, source: 'label', parsers: [] },
              values: big,
            });
          },
        }
      : null;

  return (
    // Around the Inspector too: it filters by the fields of its line.
    <LineActionsContext.Provider value={actions}>
      <InspectorHost
        surface="explore"
        filters={exploreFilters.filters}
        originKey={originKey}
        onEditQuery={onEditQuery}
        {...(mayAlert ? { onCreateAlert } : {})}
      >
        <div
          className={cx(styles['page'])}
          data-tall={layout === 'streams' && !isStuck ? '' : undefined}
        >
          <PageSwitch page="logs" />
          {/* The header says it too. */}
          <div className={cx(styles['srOnly'])}>
            <ContextSummary />
          </div>
          <ExploreFilters state={exploreFilters} />
          <LogQueryBar
            box={{ typed: box, onText: onBox, onSubmit: submit, known, answer: fields.answer, ask }}
            boxRef={boxRef}
            draft={draft}
            onEdit={edit}
            notices={
              waits?.for === 'fields' &&
              waits.visit === visit() &&
              known === null &&
              notices.length === 0
                ? said(tl('box.waiting'))
                : saidNow
            }
            onNear={onNear}
            narrow={narrow}
            over={savedQueries.line}
            fields={
              narrow &&
              layout === 'streams' &&
              !places && (
                <Button
                  data-fields-button=""
                  onPress={() => {
                    setSheet(true);
                  }}
                >
                  <Icon name="sliders-horizontal" />
                  {tl('fields')}
                </Button>
              )
            }
            saved={
              <SavedButton
                buttonRef={savedQueries.listRef}
                onPress={savedQueries.onList}
                onNear={nearList}
              />
            }
            save={
              savedQueries.onSave !== null && (
                <SaveQueryButton
                  buttonRef={savedQueries.saveRef}
                  onPress={savedQueries.onSave}
                  onNear={nearSave}
                  isDisabled={!isTyped}
                />
              )
            }
            onUndo={
              query.canUndo || dirty
                ? () => {
                    undo();
                    setNotices(NO_NOTICES);
                  }
                : null
            }
            onClear={
              isBoxed || dirty || (!empty && !isJustEverything)
                ? () => {
                    setNotices(NO_NOTICES);
                    setWaits(null);
                    setLater(null);
                    box.set('');
                    if (!isFilled || dirty) query.clear('');
                  }
                : null
            }
            onCreateAlert={
              mayAlert
                ? () => {
                    onCreateAlert();
                  }
                : null
            }
            onCopyLink={onCopyLink}
            copied={link.status === 'idle' ? null : <CopyResult {...link} />}
            modules={modules}
            q={q}
            value={query.value}
            place={`${everything ?? ''} ${String(lacksPlace(read))}`}
            visit={visit}
            source={source}
            diagnostics={diagnostics}
            onDraft={onDraft}
            onRun={onRun}
            onEscape={onEscape}
            runReady={runReady}
            status={
              view.kind === 'ok' || (refused !== null && !byText) ? null : (
                <>
                  <QueryStatus
                    // A shorter time doesn't help against too many streams.
                    view={byText && view.kind === 'error' ? { ...view, narrow: false } : view}
                    onNarrow={onNarrow}
                  />
                  {fix !== null && (
                    <Button
                      onPress={() => {
                        runText(fix);
                      }}
                    >
                      {tl(bracket === null ? 'every.fix' : 'text.close')}
                    </Button>
                  )}
                </>
              )
            }
            editorRef={editorRef}
            runButtonRef={runButtonRef}
          />
          {/* Keyed by tenant (T25 §8): a tenant change on this route gets new charts, canvases,
              engine frames and log list, so nothing of the last tenant is ever drawn in this one. */}
          <div
            key={tenant}
            className={cx(styles['cols'])}
            data-narrow={narrow ? '' : undefined}
            data-single={counts || layout === 'series' ? '' : undefined}
          >
            {places && (
              <div className={cx(styles['whole'])}>
                <Places
                  ask={ask}
                  labels={labels}
                  q={q.trim()}
                  begin={begin}
                  leaveOut={leaveOut}
                  onChoose={choosePlace}
                  longer={longer}
                />
              </div>
            )}
            {!narrow && !counts && layout === 'streams' && (
              <aside
                className={cx(browse['tray'], styles['side'])}
                aria-label={tl('fields')}
                data-kind="label"
              >
                <header className={cx(browse['head'])}>
                  <h2 className={cx(browse['title'])}>{tl('fields')}</h2>
                </header>
                <div className={cx(styles['sideBody'])} data-scroll-fade="">
                  {side && !places && refused === null && !unread && rail}
                </div>
              </aside>
            )}
            <div ref={resultsRef} className={cx(styles['results'])} data-logs-results="">
              {places ? null : byText ? (
                <Message
                  alert
                  title={tl('place.refused')}
                  detail={tl('place.refused.text', { example: `${place ?? 'app'}="shop"` })}
                >
                  <Button onPress={onEditQuery}>{tl('place.refused.edit')}</Button>
                </Message>
              ) : refused === 'size' ? (
                <Message
                  alert
                  title={tl('size.title')}
                  detail={tl('size.detail', { message: view.kind === 'error' ? view.text : '' })}
                >
                  {win.toMs - win.fromMs > QUARTER_HOUR && (
                    <Button variant="primary" onPress={onShorter}>
                      {tl('time.last15')}
                    </Button>
                  )}
                  <Button onPress={onNarrow}>{t('explore.narrow')}</Button>
                  {onLevel !== null && (
                    <Button
                      onPress={() => {
                        onLevel('error');
                      }}
                    >
                      {tl('size.error')}
                    </Button>
                  )}
                  <Button onPress={onRerun}>{t('logs.rerun')}</Button>
                </Message>
              ) : unread ? (
                <Message title={tl('unread.title')} detail={tl('unread.detail')}>
                  <Button
                    onPress={() => {
                      setNotices(NO_NOTICES);
                      query.clear('');
                    }}
                  >
                    {tl('unread.again')}
                  </Button>
                </Message>
              ) : layout === 'series' ? (
                <LogsMetricCard
                  q={q}
                  series={cur?.series ?? null}
                  alerts={alerts}
                  onView3d={onView3d}
                  fetching={state === null || state.phase === 'pending'}
                  settled={keptEmpty.state?.phase === 'series'}
                  status={view.kind === 'ok' ? view.text : null}
                  onNarrow={onNarrow}
                />
              ) : (
                <>
                  {narrow && (
                    <FieldsSheet isOpen={sheet} onOpenChange={setSheet}>
                      {rail}
                    </FieldsSheet>
                  )}
                  <LogVolumeCard
                    q={q}
                    volume={volume}
                    showError={state?.phase === 'streams'}
                    onNarrow={onNarrow}
                    onLevel={onLevel}
                  />
                  <LinePartsContext.Provider value={parts}>
                    <LogLinesCard
                      q={q}
                      everything={note}
                      pager={shown.pager}
                      state={shown.state}
                      old={shown.old}
                      busy={shown.kept && !idle}
                      idle={idle}
                      params={params}
                      onParams={onParams}
                      patternsApi={api}
                      onRerun={onRerun}
                      onNarrow={onNarrow}
                      status={view.kind === 'ok' ? view.text : null}
                      empty={
                        nothingIn(shown.state) && shown.pager?.input.query === q ? (
                          <NoLines ask={ask} onChange={runText} longer={longer} />
                        ) : undefined
                      }
                      over={over}
                    />
                  </LinePartsContext.Provider>
                </>
              )}
            </div>
          </div>
          {savedQueries.dialog}
        </div>
      </InspectorHost>
    </LineActionsContext.Provider>
  );
}
