/** The page of a trace that has been read: what is chosen, the moment one looks at, and all that shows them. */
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { count, to } from '../../../i18n/messages.tracesOne';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { cx } from '../../../kit/cx';
import { inTextField } from '../../../kit/inTextField';
import { useOneTraceParams } from '../../../state/useOneTraceParams';
import { useResolvedTheme } from '../../../theme/useResolvedTheme';
import { holderAt } from '../../../traces/draw/find';
import { failuresOf, shownRows, stepsOf } from '../../../traces/draw/rows';
import { sceneOf } from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import { idOf, stepOf } from '../../../traces/read/columns';
import {
  FAILED,
  type TraceColumns,
  type TraceFacts,
  type TraceSplit,
} from '../../../traces/read/protocol';
import type { TraceRead, TraceStore } from '../../../traces/read/store';
import { Head } from './Head';
import { Lanes, type LanesHandle } from './Lanes';
import type { Counts } from './lanesView';
import { splitText } from './liked';
import { Moment } from './Moment';
import { StepSheet } from './StepSheet';
import { StepTable } from './StepTable';
import { useBefore } from './useBefore';
import { useLogs } from './useLogs';
import { laneWords, placeOfStep, stepName } from './words';
import styles from './OnePage.module.css';

interface At {
  /** The chosen step, -1: none. */
  readonly selected: number;
  /** The moment, ns; null: there is no path to look at. */
  readonly cursor: number | null;
  /** The moment stays while the pointer goes over the lanes. */
  readonly pinned: boolean;
}

/** Where one looks at a step: in the middle of the longest time it held, else of itself. */
function middleOf(cols: TraceColumns, facts: TraceFacts, i: number): number {
  const { path } = facts;
  let at = ((cols.start[i] ?? 0) + (cols.end[i] ?? 0)) / 2;
  let most = 0;
  path?.span.forEach((x, k) => {
    const [from = 0, until = 0] = [path.from[k], path.to[k]];
    if (x !== i || until - from <= most) return;
    most = until - from;
    at = (from + until) / 2;
  });
  return at;
}

function beginning(cols: TraceColumns, facts: TraceFacts, step: string | null): At {
  const { sentence } = facts;
  const asked = step === null ? -1 : stepOf(cols, step);
  const top =
    sentence.t === 'held'
      ? sentence.by.i
      : sentence.t === 'nobody'
        ? (sentence.first[0]?.i ?? 0)
        : sentence.t === 'unsure'
          ? (sentence.i ?? 0)
          : -1;
  const selected = asked >= 0 ? asked : top;
  const cursor = selected < 0 ? cols.length / 2 : middleOf(cols, facts, selected);
  return { selected, cursor, pinned: true };
}

interface Unfolded {
  readonly of: TraceColumns;
  readonly runs: ReadonlySet<number>;
  /** The run that was opened or folded last, -1: none. */
  readonly last: number;
}

const NO_RUNS: ReadonlySet<number> = new Set();
const NOTHING_JOINED: Counts = { heaped: 0, joined: 0 };

export function Trace(p: {
  readonly tenant: string;
  readonly read: TraceRead;
  readonly cols: TraceColumns;
  readonly facts: TraceFacts;
  readonly store: TraceStore;
  readonly liked: TraceSplit | null;
  readonly onSplit: (by: TraceSplit) => void;
  readonly onAgain: () => void;
  /** That not all of it could be read. */
  readonly notice: ReactNode;
}): JSX.Element {
  const { tenant, read, cols, facts, store, liked } = p;
  const theme = useResolvedTheme();
  const scene = useMemo(() => sceneOf(cols, facts, theme), [cols, facts, theme]);
  const { asks, set } = useOneTraceParams();
  const [at, setAt] = useState(() => beginning(cols, facts, asks.step));
  // Read again, its steps may have other places.
  const [of, setOf] = useState(cols);
  if (of !== cols) {
    setOf(cols);
    setAt(beginning(cols, facts, asks.step));
  }
  // The runs that are open, for as long as it is this trace: another split leaves their numbers as they are.
  const { rows } = facts;
  const [unfolded, setUnfolded] = useState<Unfolded>({ of: cols, runs: NO_RUNS, last: -1 });
  const runs = unfolded.of === cols ? unfolded.runs : NO_RUNS;
  const shownNow = useMemo(() => (rows === null ? null : shownRows(rows, runs)), [rows, runs]);
  const [counts, setCounts] = useState(NOTHING_JOINED);
  const [table, setTable] = useState(false);
  const { text: said, announce } = usePoliteAnnouncer();
  const lanes = useRef<LanesHandle>(null);

  // What was chosen, or Back to it: the first facts came with it.
  const asked = asks.split === null ? '' : splitText(asks.split);
  const splitBy = useRef(asked);
  useEffect(() => {
    if (splitBy.current === asked) return;
    splitBy.current = asked;
    store.split(asks.split, liked);
  }, [asked, asks.split, liked, store]);

  const whole = read.phase !== 'reading';
  const before = useBefore(tenant, cols, facts, whole);
  const words = useMemo(
    () => laneWords({ cols, facts }, before.live === null ? '' : before.live.note),
    [cols, facts, before.live],
  );

  const holder = at.cursor === null ? -1 : holderAt(scene, at.cursor);
  // What is shown of the moment may come after the pointer.
  const moment = useDeferredValue(at.cursor);
  const shown = at.selected >= 0 ? at.selected : holder;
  useEffect(() => {
    if (holder >= 0) store.detail(holder);
    else if (at.selected >= 0) store.detail(at.selected);
  }, [holder, at.selected, store]);

  // Above the lanes stands why the request failed.
  useEffect(() => {
    if (cols.status[0] === FAILED) store.detail(0);
  }, [cols, store]);

  // An id may be there twice, and the address has nothing but the id: which of them was opened is kept here.
  const [opened, setOpened] = useState<{ readonly of: TraceColumns; readonly i: number } | null>(
    null,
  );
  const open =
    asks.step === null
      ? -1
      : opened?.of === cols && idOf(cols, opened.i) === asks.step
        ? opened.i
        : stepOf(cols, asks.step);
  useEffect(() => {
    if (open >= 0) store.detail(open);
  }, [open, store]);
  const [pressed, setPressed] = useState(false);
  const [settled, setSettled] = useState(false);
  const settle = useCallback(() => {
    setSettled(true);
  }, []);
  const isOpen = open >= 0;
  // From one step to the next while they are open, Back is still what closes them.
  const openStep = useCallback(
    (i: number, byPress = false) => {
      const step = i < 0 ? '' : idOf(cols, i);
      setOpened({ of: cols, i });
      // One without an id has no address: nothing of another stays open.
      if (step === '') {
        if (isOpen) set({ step: null }, { replace: false });
        return;
      }
      if (!isOpen) {
        setPressed(byPress);
        setSettled(false);
      }
      set({ step }, { replace: isOpen });
    },
    [cols, set, isOpen],
  );
  const closeStep = useCallback(() => {
    set({ step: null }, { replace: false });
  }, [set]);

  const say = (i: number, ns: number): void => {
    const held = facts.held[i] ?? 0;
    const [place, name] = [placeOfStep(scene, i), stepName(scene, i)];
    const words = {
      at: took(ns),
      step: place === null ? name : `${place}, ${name}`,
      ns: took(held > 0 ? held : (cols.end[i] ?? 0) - (cols.start[i] ?? 0)),
    };
    const text = to(held > 0 ? 'say.held' : 'say.step', words);
    announce(cols.status[i] === FAILED ? to('say.failed', { said: text }) : text);
  };
  const sayRun = (run: number, i: number): void => {
    if (rows === null) return;
    const n = count(stepsOf(rows, run).length);
    const [step, ns] = [stepName(scene, i), took(rows.runTook[run] ?? 0)];
    const own = rows.runFailed[run] ?? 0;
    const below = failuresOf(rows, rows.line.indexOf(-1 - run)).length - own;
    const words = { run: to('rows.run', { n, step }), ns };
    const text = to(runs.has(run) ? 'say.run.open' : 'say.run', words);
    const said = own > 0 ? to('say.run.failed', { said: text, n: count(own) }) : text;
    announce(below > 0 ? to('say.run.below', { said, n: count(below) }) : said);
  };
  // Opened or folded, it says so, however often it was pressed before the page was rendered.
  const spoken = useRef(unfolded);
  useEffect(() => {
    if (spoken.current === unfolded) return;
    spoken.current = unfolded;
    const [first] = rows === null ? [] : stepsOf(rows, unfolded.last);
    if (unfolded.last >= 0 && first !== undefined) sayRun(unfolded.last, first);
  });
  /** Chooses a step and the moment it held longest; `show` brings it into sight. */
  const go = (i: number): void => {
    const ns = middleOf(cols, facts, i);
    setAt({ selected: i, cursor: ns, pinned: true });
    say(i, ns);
    lanes.current?.show(i);
    if (isOpen) openStep(i);
  };

  // Shift+T anywhere on the page but in a field (T22-013).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key.toLowerCase() !== 't' || inTextField(e.target)) return;
      e.preventDefault();
      setTable((on) => !on);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const at0 = holder >= 0 ? holder : shown;
  const logs = useLogs(tenant, cols, at.cursor, read.details.get(at0), whole);
  // The sheet's are of its step: of the moment if the step was at work then, else of its own.
  const within =
    at.cursor !== null &&
    at.cursor >= (cols.start[open] ?? Infinity) &&
    at.cursor <= (cols.end[open] ?? 0);
  const openAt = open < 0 ? null : within ? at.cursor : middleOf(cols, facts, open);
  const openLogs = useLogs(tenant, cols, openAt, read.details.get(open), whole);

  return (
    <div className={cx(styles['page'])} data-room={isOpen && settled ? '' : undefined}>
      <Head
        read={read}
        cols={cols}
        facts={facts}
        before={before}
        counts={table ? NOTHING_JOINED : counts}
        shown={table ? null : shownNow}
        onSplit={p.onSplit}
        onGo={go}
        onAgain={p.onAgain}
      />
      {p.notice}
      {table ? (
        <StepTable
          scene={scene}
          selected={at.selected}
          onStep={(i) => {
            setAt({ selected: i, cursor: middleOf(cols, facts, i), pinned: true });
            openStep(i);
          }}
          onClose={() => {
            setTable(false);
          }}
        />
      ) : (
        <Lanes
          ref={lanes}
          scene={scene}
          shown={shownNow}
          words={words}
          silhouettes={read.silhouettes}
          usual={before.usual}
          selected={at.selected}
          opened={isOpen}
          cursor={at.cursor}
          view={asks.view}
          onView={(view) => {
            set({ view }, { replace: true });
          }}
          onCounts={setCounts}
          onCloser={(from, until) => {
            store.closer(from, until);
          }}
          onFold={(run) => {
            // Two taps may come before the page is rendered: each goes on from the one before.
            setUnfolded((was) => {
              const next = new Set(was.of === cols ? was.runs : NO_RUNS);
              if (!next.delete(run)) next.add(run);
              return { of: cols, runs: next, last: run };
            });
          }}
          onRow={(i, run) => {
            const ns = middleOf(cols, facts, i);
            setAt({ selected: i, cursor: ns, pinned: true });
            if (run < 0) say(i, ns);
            else sayRun(run, i);
            if (isOpen) openStep(i);
          }}
          onPress={(i, ns) => {
            const cursor = ns ?? middleOf(cols, facts, i);
            setAt(({ pinned }) => ({ selected: i, cursor, pinned: !pinned || i >= 0 }));
            if (i >= 0) openStep(i, true);
            else if (isOpen) closeStep();
          }}
          onHover={(ns) => {
            if (!at.pinned) setAt((a) => ({ ...a, cursor: ns }));
          }}
          onStep={(i, ns) => {
            setAt({ selected: i, cursor: ns, pinned: true });
            say(i, ns);
            if (isOpen) openStep(i);
          }}
          onOpen={() => {
            openStep(shown);
          }}
          onTable={() => {
            setTable(true);
          }}
        />
      )}
      <Moment
        scene={scene}
        ns={moment}
        selected={at.selected}
        details={read.details}
        logs={logs}
        onOpen={() => {
          openStep(shown);
        }}
      />
      {open >= 0 && (
        <StepSheet
          tenant={tenant}
          scene={scene}
          i={open}
          detail={read.details.get(open) ?? 'loading'}
          usual={before.usual(open)}
          logs={openLogs}
          pressed={pressed}
          onSettled={settle}
          onGo={go}
          onClose={closeStep}
        />
      )}
      <p aria-live="polite" className={cx(styles['srOnly'])}>
        {said}
      </p>
    </div>
  );
}
