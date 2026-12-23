/**
 * The backtest drag harness (the Vite dev server only, never in a build; #673 §5): the drawer's
 * backtest chart and figures over `synthBacktest(578, series, ticks, noise)`, joined into
 * SharedArrayBuffers on a cross-origin-isolated page (as `joinChunks` does) and simulated by the
 * real shard pool. `?series=500&ticks=43201&noise=0.01` (the defaults).
 *
 * - `bench:backtest-drag` drives its handle and reads `window.backtestProbe`: per change its rule
 *   key, input time and the frame the handle drew it in; per result painted as current its key,
 *   frame and the handle's key then; the rAF gaps and the fired counts.
 * - `?parity=N` (`e2e:backtest-pool-isolation`): N thresholds run through the pool one after
 *   another, each compared with the main thread's `figures(simulate())`; `data-parity` says
 *   whether every one was equal, `data-isolated` and `data-workers` how the pool ran.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react';
import { useLocation } from 'react-router';
import type { DataPanelSpec } from '../api/types';
import { figures, type FiguresContext } from '../alerts/core/figures';
import { prepare, simulate, type BacktestData } from '../alerts/core/simulate';
import type { CoreRule } from '../alerts/core/types';
import { createSimEngine, type SimEngine, type SimWorker } from '../alerts/sim/pool';
import { ruleKey } from '../alerts/sim/types';
import { BacktestChart, type BacktestEdit, type BacktestSpan } from '../pages/board/BacktestChart';
import { BacktestFigures } from '../pages/board/BacktestFigures';
import { LiveSim, useLiveSim } from '../pages/board/backtestLive';
import { usePageTitle } from '../shell/PageTitle';
import { coreRule, synthBacktest } from '../test/backtestSynth';
import { spawnAppWorker } from '../workers/policy';
import styles from './BacktestDragHarness.module.css';

const PANEL: DataPanelSpec = {
  id: 'p-bench',
  title: 'Backtest drag',
  grid: { x: 0, y: 0, w: 12, h: 8 },
  queries: [{ ref: 'A', lang: 'promql', text: 'bench' }],
  vis: { kind: 'line' },
};

const CTX: FiguresContext = {
  history: { available: false },
  routing: null,
  ruleLabels: {},
  notify: true,
};

const above = (value: number): CoreRule =>
  coreRule({
    forMs: 300_000,
    cond: {
      type: 'threshold',
      op: 'above',
      value,
      low: 0,
      high: 0,
      by: 0,
      percent: false,
      overMs: 0,
    },
  });

/** `d` with its values in SharedArrayBuffers when the page is cross-origin isolated. */
function shared(d: BacktestData): BacktestData {
  if (!crossOriginIsolated) return d;
  return {
    ...d,
    series: d.series.map((s) => {
      const v = new Float64Array(new SharedArrayBuffer(s.values.byteLength));
      v.set(s.values);
      return { ...s, values: v };
    }),
  };
}

interface Probe {
  changes: { key: string; inputT: number; frame: number }[];
  paints: { key: string; frame: number; t: number; handleKey: string }[];
  gaps: number[];
  fired: number[];
}

/** Records the drag's changes and paints (see the module comment) between start and stop. */
function installProbe(live: LiveSim): () => void {
  let frame = 0;
  let last = 0;
  let on = false;
  let probe: Probe = { changes: [], paints: [], gaps: [], fired: [] };
  let raf = 0;
  const tick = (t: number): void => {
    frame++;
    if (on && last > 0) probe.gaps.push(t - last);
    last = t;
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  const move = live.move.bind(live);
  live.move = (id, rule, dragging) => {
    if (on) probe.changes.push({ key: ruleKey(rule), inputT: performance.now(), frame: frame + 1 });
    move(id, rule, dragging);
  };
  let shownKey = '';
  const unsubscribe = live.subscribe(() => {
    const s = live.snapshot();
    const key = s.result?.keys.get('draft') ?? '';
    if (!on || s.current.get('draft') !== true || key === shownKey) return;
    shownKey = key;
    probe.paints.push({ key, frame, t: performance.now(), handleKey: live.wanted('draft') ?? '' });
    probe.fired.push(s.result?.figures.get('draft')?.fired ?? 0);
  });
  (window as unknown as { backtestProbe: unknown }).backtestProbe = {
    start: () => {
      probe = { changes: [], paints: [], gaps: [], fired: [] };
      last = 0;
      on = true;
    },
    stop: (): Probe => {
      on = false;
      return probe;
    },
  };
  return () => {
    cancelAnimationFrame(raf);
    unsubscribe();
  };
}

/** Runs `rules` one at a time through the engine and compares each with the main thread. */
async function parityOf(engine: SimEngine, d: BacktestData, n: number): Promise<boolean> {
  const p = prepare(d);
  for (let k = 0; k < n; k++) {
    const rule = above(30 + k * 2);
    const key = ruleKey(rule);
    const got = await new Promise<unknown>((resolve) => {
      const off = engine.subscribe(() => {
        const r = engine.latest();
        if (r?.keys.get('draft') === key) {
          off();
          resolve(r.figures.get('draft'));
        }
      });
      engine.run([{ id: 'draft', rule }]);
    });
    const want = figures(simulate(p, rule), d, CTX);
    if (JSON.stringify(got) !== JSON.stringify(want)) return false;
  }
  return true;
}

export function BacktestDragHarness(): JSX.Element {
  usePageTitle('Backtest drag');
  const q = new URLSearchParams(useLocation().search);
  const series = Number(q.get('series') ?? 500);
  const ticks = Number(q.get('ticks') ?? 43_201);
  const noise = Number(q.get('noise') ?? 0.01);
  const parity = Number(q.get('parity') ?? 0);
  const data = useMemo(
    () => shared(synthBacktest(578, series, ticks, noise)),
    [series, ticks, noise],
  );
  const [workers, setWorkers] = useState(0);
  const [engine, setEngine] = useState<SimEngine | null>(null);
  useEffect(() => {
    let count = 0;
    const e = createSimEngine(data, {
      spawn: () => {
        count++;
        setWorkers(count);
        return spawnAppWorker('backtest') as unknown as SimWorker;
      },
    });
    e.setContext(CTX);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the engine owns workers: made and disposed here
    setEngine(e);
    return () => {
      e.dispose();
    };
  }, [data]);
  const live = useLiveSim(engine);
  const [value, setValue] = useState(45);
  const [span, setSpan] = useState<BacktestSpan>('30d');
  const [result, setResult] = useState<'equal' | 'different' | null>(null);
  useEffect(() => (live === null || parity > 0 ? undefined : installProbe(live)), [live, parity]);
  useEffect(() => {
    if (engine === null || parity === 0) return;
    let on = true;
    void parityOf(engine, data, parity).then((ok) => {
      if (on) setResult(ok ? 'equal' : 'different');
    });
    return () => {
      on = false;
    };
  }, [engine, data, parity]);
  const rule = useMemo(() => above(value), [value]);
  const edits = useMemo(
    (): BacktestEdit[] => [
      {
        id: 'draft',
        rule,
        label: 'Would fire',
        handleLabel: 'Alert threshold',
        health: 'degraded',
        bounds: [{ key: 'value', value }],
        chip: (_k, v) => `⚠ SEV2 > ${String(v)} · 5m`,
        onCommit: (_k, v) => {
          setValue(v);
        },
      },
    ],
    [rule, value],
  );
  const status = useSyncExternalStore(
    useCallback((cb: () => void) => engine?.subscribe(cb) ?? (() => undefined), [engine]),
    () => engine?.status ?? 'loading',
  );
  const ready = live !== null && status === 'ready';
  return (
    <main
      className={styles['harness']}
      data-backtest-harness=""
      data-ready={String(ready)}
      data-isolated={String(crossOriginIsolated)}
      data-workers={workers}
      {...(result === null ? {} : { 'data-parity': result })}
    >
      {parity === 0 && (
        <>
          <div className={styles['chart']}>
            <BacktestChart
              panel={PANEL}
              resolved={null}
              live={live}
              edits={edits}
              window={{ fromMs: data.startMs, toMs: data.startMs + (data.n - 1) * data.stepMs }}
              span={span}
              onSpan={setSpan}
              tooMany={[]}
              notice={null}
              truncated={false}
              averaged={null}
            />
          </div>
          <BacktestFigures live={live} id="draft" health="degraded" contextLoading={false} />
        </>
      )}
    </main>
  );
}
