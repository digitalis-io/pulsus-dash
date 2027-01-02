/**
 * The log stream harness (development and stub builds only; plan #66 Part B, B.2): `LogStream`
 * over the synthetic log API, prefilled to a configured size, for `e2e:log-stream` and
 * `bench:log-scroll`. A test sets `window.__logStreamBenchConfig` before the page loads; the page
 * exposes `window.__logStreamBench` (this module only). The harness pages of `golden:log-stream`:
 * `?page=log-minimap` (T26 §10): 10 000 lines with banded errors, scrolled half-way; the config's
 * `page: 'log-json'` (#369): JSON, logfmt and plain lines in turn, and with `prettify` (#370) the
 * JSON lines printed; `page: 'log-dedupe'` (#372): runs of equal lines, with `dedupe` folded;
 * with `filter` and `context` (#729) it starts filtered with Context lines (`log-context`);
 * `page: 'log-patterns'` (#376) starts in Show › Patterns over `logPatternsFixture`;
 * `page: 'log-patterns-loaded'` (#377) starts in Lines over lines of 240 templates (`loadedLine`),
 * whose route answers `pipeline`, then the loaded source's statuses (`loadedPatternsApi`);
 * `?page=log-scrollbar` (#379): 10 000 lines, the minimap off (the scrollbar column), at row 5 000.
 * `page: 'log-own-time'` (T26-012): lines with and without a time of their own, with `compact` as on a phone.
 * From #379 the harness reads the list's position and its frames (`position`, `markFrames`,
 * `frames`); `jsonWide` makes every tenth `log-json` entry a 150-key object, and `chain` puts the
 * stream in a 400 px box over 2 000 px of filler, so the page scrolls (`e2e:log-fling`).
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useLocation } from 'react-router';
import type { Api } from '../api/Api';
import type { PatternBaseline } from '../api/types';
import { LOG_LEVELS } from '../data/logFrame';
import { t } from './t';
import type { ContextLines } from '../logs/context';
import type { DedupeMode } from '../logs/dedupe';
import { MAX_ENTRIES } from '../logs/logBuffer';
import { LogPager, PAGE_LIMIT, type EndStatus } from '../logs/logPager';
import { LogStream, type LogPosition, type LogStreamHandle } from '../logs/LogStream';
import type { LogMode } from '../logs/patternMode';
import type { FrameSample } from '../logs/useLogScroll';
import { usePageTitle } from '../shell/PageTitle';
import { useShellRoute } from '../shell/useShellRoute';
import { dedupeLevel, dedupeLine } from './logDedupeLines';
import { jsonLine, jsonWideLine } from './logJsonLines';
import { loadedLine, loadedPatternsApi, logPatternsFixture } from './logPatternsFixture';
import { ownTimeLine } from './logOwnTimeLines';
import { createSynthLogApi, type SynthLogApi } from './logSynth';
import { cx } from '../kit/cx';
import styles from './LogStreamBenchPage.module.css';

/** Set by a test with `page.addInitScript` before the page loads; absent → BENCH_CONFIG. */
interface LogStreamBenchConfig {
  readonly total: number;
  readonly prefillTo: number;
  readonly capEntries: number;
  readonly latencyMs: number;
  readonly wrap?: boolean;
  readonly lineLength?: number;
  readonly wrapEstimate?: 'bound' | 'row';
  /** The entries' levels: `synth` (default) i % 7; `band` errors every second entry in
   *  700 000–720 000 and at 25 000 + k × 50 000, info otherwise (`e2e:log-minimap`); `bands` the
   *  golden page's bands. */
  readonly errors?: 'synth' | 'band' | 'bands';
  /** The minimap column at first (default true; Display › Minimap toggles it). */
  readonly minimap?: boolean;
  /** Prettify JSON at first (default false; Display › Prettify JSON toggles it, #370). */
  readonly prettify?: boolean;
  /** Each synth line (and its level) `repeat` times in a row (#372, `e2e:log-dedupe`). */
  readonly repeat?: number;
  /** Dedupe at first (default `off`; Display › Dedupe changes it, #372). */
  readonly dedupe?: DedupeMode;
  /** `log-json` (#369): JSON, logfmt and plain lines in turn (`jsonLine`) in place of the padded
   *  synth lines; `log-dedupe` (#372): runs of equal lines (`dedupeLine`); `log-patterns` (#376):
   *  the bench's lines, shown as the patterns of `logPatternsFixture`; `log-patterns-loaded`
   *  (#377): lines of 240 templates, the loaded source over them; else the bench's lines. */
  readonly page?:
    'log-json' | 'log-dedupe' | 'log-patterns' | 'log-patterns-loaded' | 'log-own-time';
  /** As on a phone (T26-012); default false. */
  readonly compact?: boolean;
  /** Filter lines text at first (#729, `golden:log-stream log-context`); default none. */
  readonly filter?: string;
  /** Context lines at first, with `filter` (#729); default None. */
  readonly context?: ContextLines;
  /** With `page: 'log-json'` (#379): entry `i % 10 === 3` is a 150-key object (`jsonWideLine`). */
  readonly jsonWide?: boolean;
  /** #379: the stream in a 400 px box over 2 000 px of filler, so the page scrolls. */
  readonly chain?: boolean;
}

interface TopRow {
  readonly ord: number;
  readonly top: number;
}

/** A frame of the shown list (`FrameSample`) and `jump`: the previous frame's top row's screen-y
 *  change plus `moved` (null when that row is not mounted); `scriptMs`: the frame's script from its
 *  start to the sample, the input, the layout and the pool update (#380, T26-069). */
interface FrameRecord extends FrameSample {
  readonly jump: number | null;
  readonly scriptMs: number;
}

declare global {
  interface Window {
    __logStreamBenchConfig?: Partial<LogStreamBenchConfig>;
    __logStreamBench?: {
      scrollToOrd(ord: number): void;
      loadTail(): Promise<void>;
      state(): {
        firstOrd: number;
        endOrd: number;
        held: number;
        tail: EndStatus;
        calls: number;
      };
      /** The ordinal and the top offset (px, relative to the scroller) of the first row whose
       *  top is at or below the scroller's top. */
      topRow(): TopRow | null;
      /** The shown list's position (#379). */
      position(): LogPosition | null;
      /** Moves the shown list `dy` px at once. */
      scrollBy(dy: number): void;
      /** Starts recording the shown list's frames anew. */
      markFrames(): void;
      /** The frames since `markFrames`; null when the stream is not mounted. */
      frames(): FrameRecord[] | null;
      /** Swaps the stream for the control scroller `[data-log-control]` and back (B.3 phase 2). */
      showControl(on: boolean): void;
    };
  }
}

const BENCH_CONFIG: LogStreamBenchConfig = {
  total: 2_000_000,
  prefillTo: 1_000_000,
  capEntries: MAX_ENTRIES,
  latencyMs: 50,
};
/** `?page=log-minimap` (`golden:log-stream`): all of 10 000 lines held, banded errors, the top
 *  row at `start`; `?page=log-scrollbar` (#379): 10 000 lines, the minimap off, at row 5 000. */
const PAGES: Readonly<Record<string, Partial<LogStreamBenchConfig> & { start: number }>> = {
  'log-minimap': {
    total: 10_000,
    prefillTo: 10_000,
    latencyMs: 0,
    errors: 'bands',
    start: 5_000,
  },
  'log-scrollbar': {
    total: 10_000,
    prefillTo: 10_000,
    latencyMs: 0,
    minimap: false,
    start: 5_000,
  },
};
const QUERY = '{service_name="synth"}';
const ERROR = LOG_LEVELS.indexOf('error');
const CRITICAL = LOG_LEVELS.indexOf('critical');
const INFO = LOG_LEVELS.indexOf('info');

/** The level of entry i for `errors` (the synth API's `levelOf`). */
function levelsOf(errors: LogStreamBenchConfig['errors']): ((i: number) => number) | undefined {
  switch (errors) {
    case 'band':
      return (i) =>
        (i >= 700_000 && i < 720_000 && i % 2 === 0) || i % 50_000 === 25_000 ? ERROR : INFO;
    case 'bands':
      return (i) => {
        if (i === 9_300) return CRITICAL;
        const err =
          (i >= 1_200 && i < 1_400 && i % 3 === 0) ||
          (i >= 4_000 && i < 4_100) ||
          (i >= 6_600 && i < 7_000 && i % 10 === 0) ||
          i === 2_500 ||
          i === 8_800;
        // Trace, debug, info and warn in turn elsewhere.
        return err ? ERROR : 1 + (i % 4);
      };
    default:
      return undefined;
  }
}
const FROM_MS = 1767225600000;
const TO_MS = 1767312000000;

/** The control scroller's 2 × 10⁶ px of empty height (B.3 phase 2), through CSSOM. */
const CONTROL_PX = 2_000_000;
const controlHeight = (el: HTMLDivElement | null): void => {
  if (el !== null) el.style.height = `${String(CONTROL_PX)}px`;
};
/** `chain` (#379): the stream's box and the filler under it, through CSSOM. */
const CHAIN_BOX_PX = 400;
const CHAIN_FILLER_PX = 2_000;
const heightOf =
  (px: number) =>
  (el: HTMLDivElement | null): void => {
    if (el !== null) el.style.height = `${String(px)}px`;
  };
const chainBox = heightOf(CHAIN_BOX_PX);
const chainFiller = heightOf(CHAIN_FILLER_PX);

/** The shown list's viewport: the derived list's while a stage is set. */
const shownScroller = (): Element | null =>
  document.querySelector('[data-log-scroller="derived"]') ??
  document.querySelector('[data-log-scroller]');

function topRow(): TopRow | null {
  const scroller = shownScroller();
  if (scroller === null) return null;
  const top = scroller.getBoundingClientRect().top;
  let best: TopRow | null = null;
  for (const el of scroller.querySelectorAll<HTMLElement>('[data-ord]')) {
    const y = el.getBoundingClientRect().top - top;
    if (y >= -0.5 && (best === null || y < best.top))
      best = { ord: Number(el.dataset['ord']), top: y };
  }
  return best;
}

interface Run {
  readonly pager: LogPager;
  readonly synth: SynthLogApi;
}

export function LogStreamBenchPage(): JSX.Element {
  usePageTitle(t('logStreamBench.title'));
  const { tenant } = useShellRoute();
  const { search } = useLocation();
  const [preset] = useState(() => PAGES[new URLSearchParams(search).get('page') ?? ''] ?? null);
  const [config] = useState<LogStreamBenchConfig>(() => ({
    ...BENCH_CONFIG,
    ...preset,
    ...window.__logStreamBenchConfig,
  }));
  const [minimap, setMinimap] = useState(config.minimap ?? true);
  const [prettify, setPrettify] = useState(config.prettify ?? false);
  const [dedupe, setDedupe] = useState<DedupeMode>(config.dedupe ?? 'off');
  const patternsPage = config.page === 'log-patterns';
  const loadedPage = config.page === 'log-patterns-loaded';
  const [mode, setMode] = useState<LogMode>(patternsPage ? 'patterns' : 'lines');
  const [baseline, setBaseline] = useState<PatternBaseline>('7d');
  // The patterns page answers every baseline with the fixture (no route in the harness); the loaded
  // page answers `pipeline`, then statuses.
  const patternsApi = useMemo<Pick<Api, 'queryPatterns'> | null>(
    () =>
      patternsPage
        ? { queryPatterns: () => Promise.resolve(logPatternsFixture()) }
        : loadedPage
          ? loadedPatternsApi()
          : null,
    [patternsPage, loadedPage],
  );
  const [direction, setDirection] = useState<'backward' | 'forward'>('backward');
  const [runId, setRunId] = useState(0);
  const [wrap, setWrap] = useState(config.wrap ?? false);
  const [run, setRun] = useState<Run | null>(null);
  const [prefilled, setPrefilled] = useState(false);
  const [control, setControl] = useState(false);
  const stream = useRef<LogStreamHandle>(null);
  /** The frames since `markFrames`, and the previous frame's top row and its screen y. */
  const recording = useRef<{ frames: FrameRecord[] | null; top: TopRow | null }>({
    frames: null,
    top: null,
  });
  /** The top row (`position().ord`) and its screen y, or null. */
  const topNow = (): TopRow | null => {
    const ord = stream.current?.position().ord;
    if (ord === undefined || ord === null) return null;
    const el = shownScroller()?.querySelector(`[data-log-row][data-ord="${String(ord)}"]`);
    return el == null ? null : { ord, top: el.getBoundingClientRect().top };
  };
  const onFrame = (f: FrameSample): void => {
    // First, before this recorder's own layout reads.
    const scriptMs = performance.now() - f.t;
    const r = recording.current;
    if (r.frames === null) return;
    const prev = r.top;
    let jump: number | null = null;
    if (prev !== null) {
      const el = shownScroller()?.querySelector(`[data-log-row][data-ord="${String(prev.ord)}"]`);
      if (el != null) jump = el.getBoundingClientRect().top - prev.top + f.moved;
    }
    r.frames.push({ ...f, jump, scriptMs });
    r.top = topNow();
  };

  useEffect(() => {
    const lineLength = config.lineLength ?? 100;
    const r = Math.max(1, Math.floor(config.repeat ?? 1));
    // `repeat`: entry i is the synth entry ⌊i / r⌋, line and level (`e2e:log-dedupe`).
    const repeated =
      r === 1
        ? {}
        : {
            lineOf: (i: number) =>
              `synth line ${String(Math.floor(i / r))} `.padEnd(lineLength, 'x'),
            levelOf: (i: number) => Math.floor(i / r) % 7,
          };
    const levelOf = levelsOf(config.errors);
    const synth = createSynthLogApi({
      total: config.total,
      lineLength,
      ...(config.page === 'log-json'
        ? { lineOf: config.jsonWide === true ? jsonWideLine : jsonLine }
        : {}),
      ...(config.page === 'log-dedupe' ? { lineOf: dedupeLine, levelOf: dedupeLevel } : {}),
      ...(config.page === 'log-patterns-loaded' ? { lineOf: loadedLine } : {}),
      ...(config.page === 'log-own-time' ? { lineOf: ownTimeLine } : {}),
      ...repeated,
      latencyMs: 0,
      ...(levelOf === undefined ? {} : { levelOf }),
    });
    const pager = new LogPager(
      synth,
      { tenant, query: QUERY, fromMs: FROM_MS, toMs: TO_MS, widthPx: 1000, direction },
      { entries: config.capEntries },
    );
    const live = { on: true };
    const isLive = (): boolean => live.on;
    void (async () => {
      // Published after a microtask: the effect only starts the run.
      await Promise.resolve();
      if (!isLive()) return;
      setRun({ pager, synth });
      setPrefilled(false);
      await pager.start();
      const going = (): boolean => {
        const s = pager.getState();
        return (
          isLive() &&
          pager.buffer.length + PAGE_LIMIT <= config.prefillTo &&
          !s.atEnd &&
          s.tail.status !== 'error' &&
          s.tail.status !== 'drift'
        );
      };
      while (going()) await pager.loadTail();
      if (!isLive()) return;
      synth.latencyMs = config.latencyMs;
      setPrefilled(true);
    })();
    return () => {
      live.on = false;
      pager.dispose();
    };
  }, [config, direction, runId, tenant]);

  // A page preset starts at its row once the stream is mounted.
  useEffect(() => {
    if (!prefilled || preset === null) return;
    stream.current?.scrollToOrd(preset.start);
  }, [prefilled, preset]);

  useEffect(() => {
    if (run === null) return undefined;
    window.__logStreamBench = {
      scrollToOrd: (ord) => {
        stream.current?.scrollToOrd(ord);
      },
      loadTail: () => run.pager.loadTail(),
      state: () => {
        const s = run.pager.getState();
        return {
          firstOrd: s.firstOrd,
          endOrd: s.endOrd,
          held: run.pager.buffer.length,
          tail: s.tail.status,
          calls: run.synth.calls.length,
        };
      },
      topRow,
      position: () => stream.current?.position() ?? null,
      scrollBy: (dy) => {
        stream.current?.scrollBy(dy);
      },
      markFrames: () => {
        recording.current = { frames: [], top: topNow() };
      },
      frames: () => (stream.current === null ? null : [...(recording.current.frames ?? [])]),
      showControl: setControl,
    };
    return () => {
      delete window.__logStreamBench;
    };
  }, [run]);

  const streamEl =
    run === null || !prefilled ? null : (
      <LogStream
        ref={stream}
        pager={run.pager}
        label={t('logStreamBench.list')}
        wrap={wrap}
        onWrapChange={setWrap}
        compact={config.compact ?? false}
        minimap={minimap}
        onMinimapChange={setMinimap}
        prettify={prettify}
        onPrettifyChange={setPrettify}
        dedupe={dedupe}
        onDedupeChange={setDedupe}
        {...(patternsApi === null
          ? {}
          : {
              mode,
              onModeChange: setMode,
              patternBaseline: baseline,
              onPatternBaselineChange: setBaseline,
              patternsApi,
            })}
        {...(config.filter === undefined
          ? {}
          : { initialFilter: { text: config.filter, context: config.context ?? 0 } })}
        onDirectionChange={setDirection}
        onRerun={() => {
          setRunId((n) => n + 1);
        }}
        wrapEstimate={config.wrapEstimate ?? 'bound'}
        onFrame={onFrame}
      />
    );

  return (
    <div
      className={cx(styles['page'], config.chain === true && styles['chain'])}
      data-prefilled={prefilled ? 'true' : 'false'}
      data-harness-page={config.page ?? 'log-stream'}
    >
      {control ? (
        // A static scroller of the stream's size: the browser's floor for the same gesture.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region is a tab stop
        <div className={styles['control']} data-log-control="" tabIndex={0}>
          <div ref={controlHeight} />
        </div>
      ) : config.chain === true ? (
        <div ref={chainBox} data-log-chain="">
          {streamEl}
        </div>
      ) : (
        streamEl
      )}
      {config.chain === true && <div ref={chainFiller} data-log-filler="" />}
    </div>
  );
}
