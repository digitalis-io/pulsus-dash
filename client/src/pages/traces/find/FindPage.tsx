/**
 * Finding traces (`query/traceql`, SRF-040, SRF-084, SRF-085): the query as conditions and as text, how each value of one
 * attribute does, requests by time and duration, and the traces themselves. The text in the address is the query: every
 * control is a reading of it and each press an edit of it (T09-024). Each part reads by itself (`useFind.ts`), so a slow or
 * failed one keeps nothing else waiting.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import { useNavigate } from 'react-router';
import type { TraceAttribute } from '../../../api/traces';
import { attributeText } from '../../../api/traces';
import type { SavedQuerySpec } from '../../../api/savedQueries';
import { isApiError } from '../../../api/types';
import { useApi } from '../../../app/providers';
import type { Diagnostic } from '../../../editor/lang/types';
import type { QueryEditorHandle } from '../../../editor/QueryEditorHost';
import { useDraft } from '../../../explore/query/draft';
import { PAGE_READS, ReadGate } from '../../../explore/query/readGate';
import {
  TEXT_ALONE,
  useTextQuery,
  type SetQuery,
  type Whole,
} from '../../../explore/query/useTextQuery';
import { traceName } from '../../../explore/saved/traceName';
import { overQueryLimit } from '../../../explore/querySize';
import { refusalText } from '../../../explore/statusText';
import { useElementWidth } from '../../../explore/useElementWidth';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { tr } from '../../../i18n/messages.traces';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { cx } from '../../../kit/cx';
import { inTextField } from '../../../kit/inTextField';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { writeFind, type TraceSelected } from '../../../state/tracesParams';
import { useTimeContext } from '../../../state/useTimeContext';
import { useFindParams } from '../../../state/useFindParams';
import { whyWords } from '../../../traces/query/chips';
import type { Edit } from '../../../traces/query/edit';
import { readQuery, type Condition, type Reading } from '../../../traces/query/read';
import { ExplorerLayout } from '../../explore/browse/ExplorerLayout';
import frame from '../../explore/browse/frame.module.css';
import { focusRun } from '../../explore/browse/QueryActions';
import { SavedButton, SaveQueryButton } from '../../explore/saved/SavedButton';
import { nearList, nearSave, useSavedQueries } from '../../explore/saved/useSavedQueries';
import { likedSplit, likeSplit } from '../one/liked';
import { attributeWords } from '../one/words';
import { tagsQuery } from '../reads';
import {
  asked,
  chosenOf,
  cleaned,
  durationsOf,
  hasFirst,
  isOfRequests,
  leftOut,
  pressEdit,
  START,
  through,
  uncounted,
  type Press,
} from './asks';
import { countOf, isInTime, timeOf } from './bucketGrid';
import { Durations } from './Durations';
import { fieldGroups } from './FieldTray';
import { GroupList } from './GroupList';
import { TracesAsked, TracesText } from './QueryCard';
import { errorWords, leftWords } from './said';
import { useSlowest } from './slowest';
import { TraceList } from './TraceList';
import { typedAs } from './typed';
import { MOST_LISTED, useFind, useSplits, type FindScope, type ReadState } from './useFind';
import { useQueryModules } from './useQueryModules';

const NAME: TraceAttribute = { intrinsic: 'name' };
const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);
/** What the picture has beside its cells, px. */
const BESIDE = 80;

/** A blank text is all requests before it is a step: Undo and the address have the same. */
const ASKED: Whole = { ...TEXT_ALONE, withText: (_, text) => asked(text) };
const nameOfSpec = (s: SavedQuerySpec): string => traceName(s.queries[0]?.text ?? '');
const readAsked = (search: URLSearchParams): string => asked(search.get('q') ?? '');

export function FindPage(): JSX.Element {
  const { tenant } = useShellRoute();
  return <Find key={tenant} tenant={tenant} />;
}

/** One more condition, asked of a step inside the request where the first one can't have it. */
const withCondition =
  (c: Condition) =>
  (r: Reading): Edit => {
    const isInside = c.kind === 'is' && !c.not && 'key' in c.field && hasFirst(r, 0);
    return { do: isInside ? 'only' : 'add', condition: c };
  };

/** What stops the query itself is said once, under its text, and not by each part: nothing is read for it any more. */
const without = (s: ReadState, isSaid: boolean): ReadState =>
  isSaid ? { ...s, error: null, isReading: false } : s;

function Find({ tenant }: { readonly tenant: string }): JSX.Element {
  usePageTitle(tr('title.find'));
  const api = useApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const {
    window: win,
    search,
    timeZone,
    refreshEpoch,
    anchorMs,
    dispatch,
    rest,
  } = useTimeContext();
  const { asks, saved, set } = useFindParams();
  const q = asked(asks.q);
  const { sel } = asks;

  // --- the query ---

  const editor = useRef<QueryEditorHandle>(null);
  const setQuery = useCallback<SetQuery>(
    ({ q: text, saved: of }, o) => {
      // What was selected was a part of another picture; a new name alone leaves it.
      const gone = text === q ? {} : { sel: null };
      set({ q: text === START ? '' : text, saved: of, ...gone }, o);
    },
    [set, q],
  );
  const query = useTextQuery(q, saved, setQuery, editor, tenant, ASKED, readAsked);
  // From a link, or saved over another one: nothing is read for it.
  const isTooLong = useMemo(() => overQueryLimit(q), [q]);
  const { draft, act, run: runText, undo, redo } = query;
  const isDirty = useDraft(draft, (d) => asked(d) !== q);
  const typed = useDraft(draft, (d) => d);
  const reading = useMemo<Reading>(() => readQuery(q), [q]);
  // The chips follow what is typed.
  const drafted = useMemo<Reading>(() => readQuery(asked(typed)), [typed]);
  const [refused, setRefused] = useState<string | null>(null);
  const [runs, setRuns] = useState(0);
  const onDraft = useCallback(
    (text: string) => {
      setRefused(null);
      draft.set(text);
    },
    [draft],
  );
  const onRun = (): void => {
    const text = asked(draft.get());
    if (overQueryLimit(text)) {
      setRefused(refusalText('queryTooLarge'));
      return;
    }
    if (text === q) setRuns((n) => n + 1);
    runText(text);
  };
  const change = useCallback(
    (make: (text: string) => string) => {
      setRefused(null);
      act((text) => cleaned(make(asked(text))));
    },
    [act],
  );
  /** All of the edits of the text as it is by now, or none of them and why; false: none. */
  const press = useCallback(
    (...edits: readonly Press[]): boolean => {
      const done = through(asked(draft.get()), edits);
      if ('refused' in done) {
        setRefused(whyWords(done.refused));
        return false;
      }
      change(() => done.text);
      return true;
    },
    [change, draft],
  );

  // --- the reads ---

  const [gate] = useState(() => new ReadGate(PAGE_READS));
  const [stageRef, width] = useElementWidth<HTMLDivElement>();
  const range = `${search.from}|${search.to}|${timeZone}`;
  const time = useMemo(
    () => (width === null ? null : timeOf(win.fromMs, win.toMs, Math.max(0, width - BESIDE))),
    [win, width],
  );
  const scope = useMemo<FindScope>(
    () => ({
      api,
      gate,
      queryClient,
      tenant,
      range,
      from: win.fromMs,
      to: win.toMs,
      epoch: `${String(refreshEpoch)}.${String(runs)}`,
    }),
    [api, gate, queryClient, tenant, range, win, refreshEpoch, runs],
  );
  const tags = useQuery(tagsQuery(scope));

  // What the list is by: as the address says, else the last choice if it tells these steps apart, else what the data says.
  const [liked, setLiked] = useState(() => {
    const own = likedSplit();
    // A trace may be shown by its steps; a list can't.
    return own === 'rows' ? null : own;
  });
  const [isTried, setTried] = useState(false);
  // What the page was opened with; a text that is too long is never sent.
  const [first] = useState(() => (isTooLong ? START : q));
  const [isMenuOpen, setMenuOpen] = useState(false);
  const own = asks.by ?? liked;
  const splits = useSplits(scope, first, !isTooLong && (own === null || isMenuOpen));
  const by: TraceAttribute | null =
    own ??
    splits.data?.items[0]?.attribute ??
    (splits.isError || splits.data !== undefined ? NAME : null);
  const [longWanted, setLongWanted] = useState('');
  const found = useFind({
    scope,
    reading,
    time,
    sel,
    by,
    isLongWanted: longWanted === range,
    isStopped: isTooLong,
  });
  const { groups, picture } = found;
  if (!isTried && liked !== null && groups?.by === attributeText(liked)) {
    setTried(true);
    const values = groups.rows.filter((g) => g.values[0] != null).length;
    if (asks.by === null && values < 2 && q === first) setLiked(null);
  }

  // --- what is said ---

  const modules = useQueryModules();
  const { text: said, announce } = usePoliteAnnouncer();
  const why = uncounted(reading);
  const { error } = found.pictureState;
  // The query itself is wrong; a reason of the server about counting is said where the numbers would be.
  const isWrong =
    isApiError(error, 'queryInvalid') &&
    !error.fields.some((f) => f.messageKey.startsWith('traces.'));
  const isStopped = isWrong || isTooLong;
  const { lang } = modules;
  const diagnostics = useMemo(() => {
    if (!isWrong || isDirty || lang === null) return NO_DIAGNOSTICS;
    // What was sent began with the first brace.
    const from = why === null ? (reading.steps[0]?.from ?? 0) : 0;
    return lang.diagnosticsOf(
      q,
      error,
      (i) => (i + from < q.length ? i + from : null),
      q.slice(from),
    );
  }, [isWrong, isDirty, lang, why, reading, q, error]);
  const total = picture !== null && !found.pictureState.isOld ? picture.grid.total : null;
  const seen = useRef<number | null>(null);
  useEffect(() => {
    // The first picture isn't news.
    if (total !== null && seen.current !== null && seen.current !== total)
      announce(tf('say.found', { n: count(total) }));
    if (total !== null) seen.current = total;
  }, [total, announce]);

  // --- the keys ---

  const box = useRef<HTMLInputElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const statusId = useId();
  const [isListOpen, setListOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.altKey) return;
      const target = e.composedPath()[0] ?? e.target;
      if (inTextField(target)) return;
      if (target instanceof Element && target.closest('[role="dialog"]') !== null) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === '/' && !mod) box.current?.focus();
      else if (mod && e.key.toLowerCase() === 'z') {
        if (!(e.shiftKey ? redo() : undo())) return;
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [undo, redo]);

  const onTyped = (text: string): boolean => {
    const t = typedAs(text, tags.data?.tags ?? []);
    if (t === null) return false;
    if (t.to === 'trace')
      void navigate(`/t/${tenant}/query/traceql/trace/${t.id}${contextSearchString(search)}`);
    else if (t.to === 'query') {
      if (overQueryLimit(t.text)) {
        setRefused(refusalText('queryTooLarge'));
        return false;
      }
      runText(t.text);
    } else return press(...t.conditions.map(withCondition));
    return true;
  };

  // --- the selection ---

  const held = picture === null || found.pictureState.isOld ? null : picture.grid;
  const savedQueries = useSavedQueries({
    lang: 'traceql',
    tenant,
    saved,
    names: query.names,
    settle: query.settle,
    dirty: isDirty,
    pairsOf: (text) => writeFind(rest, { ...asks, q: text }),
    nameOf: nameOfSpec,
    // The hint is at a button, which isn't there for what can't be counted or is out of the time range.
    leftOut:
      sel === null
        ? null
        : tf(
            why === null && held !== null && isInTime(held, sel)
              ? 'sel.notSaved'
              : 'sel.notSaved.only',
          ),
    onOpen: () => {
      setRefused(null);
    },
  });

  const select = (s: TraceSelected | null, o: { readonly replace: boolean }): void => {
    set({ sel: s }, o);
  };
  const slowest = useSlowest({
    scope,
    reading,
    picture: held === null ? null : picture,
    sel,
    of: JSON.stringify([q, range, sel]),
    onFound: (s) => {
      select(s, { replace: false });
    },
  });
  const selected = held === null || sel === null ? null : countOf(held, sel);
  const canSlowest =
    why === null &&
    held !== null &&
    held.total > 0 &&
    !found.listState.isOld &&
    found.listed?.isCut === true &&
    // What is selected and fits is there already; what the picture can't count it can't divide either.
    (sel === null || (selected ?? 0) > MOST_LISTED);
  const fields = useMemo(
    () =>
      tags.data === undefined && !tags.isError
        ? null
        : [
            {
              title: tf('group.own'),
              fields: (['name', 'kind', 'status'] as const).map((intrinsic) => ({
                field: { intrinsic },
              })),
            },
            ...fieldGroups(tags.data?.tags ?? [], ['resource', 'span']),
          ],
    [tags.data, tags.isError],
  );
  const { tail } = reading;

  return (
    <ExplorerLayout
      page="traces"
      of={tenant}
      title={tf('query.title')}
      asked={
        <TracesAsked
          scope={scope}
          reading={drafted}
          tags={tags.data ?? null}
          tagsFailed={tags.isError}
          onEdit={press}
          onTyped={onTyped}
          boxRef={box}
        />
      }
      actions={{
        onUndo:
          query.canUndo || isDirty
            ? () => {
                setRefused(null);
                undo();
              }
            : null,
        onClear:
          q === START && !isDirty && saved === null
            ? null
            : () => {
                setRefused(null);
                query.clear(START);
              },
        saved: (
          <SavedButton
            buttonRef={savedQueries.listRef}
            onPress={savedQueries.onList}
            onNear={nearList}
          />
        ),
        save: savedQueries.onSave !== null && (
          <SaveQueryButton
            buttonRef={savedQueries.saveRef}
            onPress={savedQueries.onSave}
            onNear={nearSave}
            // A blank text is all requests.
            isDisabled={false}
          />
        ),
        run: { on: onRun, isReady: isDirty, describedBy: statusId, ref: runButton },
      }}
      query={
        <>
          {savedQueries.line}
          <TracesText
            id={statusId}
            modules={modules}
            q={query.value}
            diagnostics={diagnostics}
            onDraft={onDraft}
            onRun={onRun}
            onEscape={() => {
              focusRun(runButton);
            }}
            editorRef={editor}
          >
            {refused !== null && <p role="alert">{refused}</p>}
            {isStopped && !isDirty && refused === null && (
              <p role="alert">{isTooLong ? refusalText('queryTooLarge') : errorWords(error)}</p>
            )}
            {tail?.kind === 'count' && (
              <p role="status">{tf('tail', { text: reading.text.slice(tail.from, tail.to) })}</p>
            )}
            {modules.Editor === 'failed' && <p role="status">{tf('query.noEditor')}</p>}
          </TracesText>
        </>
      }
      pick={{
        label: by === null ? tf('by.title') : attributeWords(by),
        isOpen: isListOpen,
        onOpenChange: setListOpen,
        lists: (
          <GroupList
            found={{ ...found, groupsState: without(found.groupsState, isStopped) }}
            by={by}
            range={range}
            splits={splits.data ?? null}
            fields={fields}
            chosen={by === null ? undefined : chosenOf(reading, by)}
            leaves={by === null ? [] : leftWords(reading, leftOut(reading, by))}
            whyOff={(value) => {
              const done = by === null ? null : through(q, [pressEdit(reading, by, value, sel)]);
              return done !== null && 'refused' in done ? whyWords(done.refused) : null;
            }}
            uncounted={why}
            span={{ from: win.fromMs, to: win.toMs }}
            onMenu={setMenuOpen}
            onBy={(to) => {
              likeSplit(to);
              set({ by: to }, { replace: false });
            }}
            onPress={(value) => {
              if (by !== null) press((r) => pressEdit(r, by, value, sel));
            }}
            onLong={() => {
              setLongWanted(range);
            }}
          />
        ),
      }}
      isLarge
      chart={
        <Durations
          picture={picture}
          state={without(found.pictureState, isStopped)}
          ofRequests={isOfRequests(reading)}
          uncounted={why}
          sel={sel}
          listed={found.listState.isOld ? null : found.listed}
          events={found.events}
          eventsFailed={found.eventsFailed}
          now={anchorMs}
          timeZone={timeZone}
          onSelect={select}
          onAdd={
            why === null
              ? (s) => {
                  press({ do: 'add', condition: durationsOf(s) });
                }
              : null
          }
          onZoom={(s) => {
            dispatch({ type: 'chartWindow', fromMs: s.from, toMs: s.to });
          }}
          say={announce}
          sizeRef={stageRef}
        />
      }
      beside={
        <>
          <p aria-live="polite" className={cx(frame['srOnly'])}>
            {said}
          </p>
          {savedQueries.dialog}
        </>
      }
    >
      <TraceList
        tenant={tenant}
        listed={found.listed}
        // What stops the picture is said there.
        state={
          why === null
            ? without(found.listState, isStopped)
            : { ...without(found.listState, isStopped), error: null }
        }
        isSelected={sel !== null}
        slowest={canSlowest ? slowest : null}
      />
    </ExplorerLayout>
  );
}
