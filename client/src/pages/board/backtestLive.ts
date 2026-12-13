/**
 * The live side of a backtest (#673 §4.1, §4.1a; ALR-095, ALR-011): the committed rules and the
 * handle's live overrides over one simulation engine, and which result is shown and whether it is
 * current.
 *
 * A handle's move runs the rules with its live rule (no React state upstream); the parent commits
 * the rules it holds. The result shown is swapped in the animation frame after the engine
 * publishes one, so it paints at most a frame later. Per rule id the shown result is **current**
 * when its rule key is the wanted one (the live rule's, else the committed rule's), else
 * **updating**: another value's figures only ever show as updating, never as current. A snapshot
 * changes only when the shown result, a rule's freshness, the status or the drag does: a drag's
 * moves between two results render nothing.
 */
import { useEffect, useState } from 'react';
import type { CoreRule } from '../../alerts/core/types';
import type { SimEngine } from '../../alerts/sim/pool';
import { ruleKey, type SimResult, type SimRule } from '../../alerts/sim/types';

export interface LiveSnapshot {
  /** The result shown (the engine's latest as of the last swap). */
  readonly result: SimResult | null;
  readonly status: SimEngine['status'];
  /** Per rule id: the shown result was computed for the wanted rule. */
  readonly current: ReadonlyMap<string, boolean>;
  /** Every rule current, and a result shown. */
  readonly allCurrent: boolean;
  /** A pointer drag is under way. */
  readonly dragging: boolean;
}

export class LiveSim {
  private committed: readonly SimRule[] = [];
  private readonly live = new Map<string, CoreRule>();
  private shown: SimResult | null = null;
  private dragging = false;
  /** When the rules last changed after the first commit (performance.now()); 0 never. */
  private changed = 0;
  private frame = 0;
  private snap: LiveSnapshot;
  private readonly subs = new Set<() => void>();
  private readonly unsubscribe: () => void;

  constructor(readonly engine: SimEngine) {
    this.snap = this.compute();
    this.unsubscribe = engine.subscribe(() => {
      this.schedule();
    });
  }

  /** The committed rules (live overrides cleared) run. */
  commit(rules: readonly SimRule[]): void {
    if (this.committed.length > 0) this.changed = performance.now();
    this.committed = rules;
    this.live.clear();
    this.dragging = false;
    this.engine.run(this.rules());
    this.refresh();
  }

  /** A handle's live rule for `id`: the rules run with it. */
  move(id: string, rule: CoreRule, dragging: boolean): void {
    this.live.set(id, rule);
    this.dragging = dragging;
    this.changed = performance.now();
    this.engine.run(this.rules());
    this.refresh();
  }

  /** A drag released or a key done: no drag under way (the live rule stays until a commit). */
  settle(): void {
    if (!this.dragging) return;
    this.dragging = false;
    this.refresh();
  }

  /** A drag cancelled: `id` back to its committed rule. */
  cancel(id: string): void {
    this.live.delete(id);
    this.dragging = false;
    this.changed = performance.now();
    this.engine.run(this.rules());
    this.refresh();
  }

  /** The rules to run: the committed ones with the live overrides. */
  rules(): SimRule[] {
    return this.committed.map((r) => {
      const l = this.live.get(r.id);
      return l === undefined ? r : { id: r.id, rule: l };
    });
  }

  /** The wanted rule key of `id`. */
  wanted(id: string): string | null {
    const l = this.live.get(id);
    if (l !== undefined) return ruleKey(l);
    const c = this.committed.find((r) => r.id === id);
    return c === undefined ? null : ruleKey(c.rule);
  }

  /** When the rules last changed (a move, a cancel, a commit after the first); 0 never. */
  lastChange(): number {
    return this.changed;
  }

  subscribe(cb: () => void): () => void {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  }

  snapshot(): LiveSnapshot {
    return this.snap;
  }

  dispose(): void {
    this.unsubscribe();
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private schedule(): void {
    if (this.frame !== 0) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.shown = this.engine.latest();
      this.refresh();
    });
  }

  private compute(): LiveSnapshot {
    const current = new Map<string, boolean>();
    let all = this.shown !== null && this.committed.length > 0;
    for (const r of this.committed) {
      const ok = this.shown !== null && this.shown.keys.get(r.id) === this.wanted(r.id);
      current.set(r.id, ok);
      if (!ok) all = false;
    }
    return {
      result: this.shown,
      status: this.engine.status,
      current,
      allCurrent: all,
      dragging: this.dragging,
    };
  }

  private refresh(): void {
    const next = this.compute();
    const prev = this.snap;
    const same =
      prev.result === next.result &&
      prev.status === next.status &&
      prev.allCurrent === next.allCurrent &&
      prev.dragging === next.dragging &&
      [...next.current].every(([id, v]) => prev.current.get(id) === v);
    if (same) return;
    this.snap = next;
    for (const cb of [...this.subs]) cb();
  }
}

/** A `LiveSim` over `engine`, disposed with it; null without an engine. */
export function useLiveSim(engine: SimEngine | null): LiveSim | null {
  const [live, setLive] = useState<LiveSim | null>(null);
  useEffect(() => {
    if (engine === null) return undefined;
    // The live state subscribes to the engine: the effect makes and disposes it.
    const l = new LiveSim(engine);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- see above
    setLive(l);
    return () => {
      l.dispose();
    };
  }, [engine]);
  return live !== null && live.engine === engine ? live : null;
}
