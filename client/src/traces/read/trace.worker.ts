/**
 * The worker that reads a trace (ADR-0099, T03-026): lines into columns, who held the request, lanes, findings, and the
 * silhouettes of crowded lanes. The page can draw from the last line of the tree on; attributes come after it.
 */
import { callsOf } from './calls';
import { BrokenTrace, TraceReader, TraceRefused } from './columns';
import { findingsOf } from './findings';
import { lanesOf } from './lanes';
import { heldOf, ownOf, pathOf, unsureOf, waitedOf } from './path';
import type {
  FromWorker,
  SplitChoice,
  ToWorker,
  TraceFacts,
  TracePath,
  TraceSplit,
  Trouble,
} from './protocol';
import { silhouetteOf } from './silhouette';
import { treeOf, type Tree } from './tree';
import { chosen, splitsOf } from './values';

type Post = (m: FromWorker) => void;

export class TraceWork {
  private readonly reader = new TraceReader();
  private tree: Tree | null = null;
  private path: TracePath | null = null;
  private waited: Uint8Array = new Uint8Array(0);
  private own: Float64Array = new Float64Array(0);
  private facts: TraceFacts | null = null;
  private splits: readonly SplitChoice[] = [];
  private asked: TraceSplit | null = null;
  private liked: TraceSplit | null = null;
  /** No more of it will come. */
  private over = false;

  constructor(private readonly post: Post) {}

  take(m: ToWorker): void {
    try {
      this.answer(m);
    } catch (e) {
      this.fail('work', String(e));
    }
  }

  private answer(m: ToWorker): void {
    switch (m.t) {
      case 'chunk':
      case 'done':
        if (!this.over) this.read(m);
        return;
      case 'over':
        this.over = true;
        return;
      case 'split':
        [this.asked, this.liked] = [m.asked, m.liked];
        this.split();
        return;
      case 'silhouette':
        this.silhouette(m.from, m.to);
        return;
      case 'span': {
        const detail = this.reader.detail(m.i) ?? (this.over ? 'dropped' : 'loading');
        this.post({ t: 'span', i: m.i, detail });
      }
    }
  }

  private read(m: Extract<ToWorker, { t: 'chunk' | 'done' }>): void {
    const { reader } = this;
    try {
      if (m.t === 'chunk') reader.push(m.bytes);
      else reader.done();
    } catch (e) {
      // What can be drawn is drawn all the same.
      this.draw();
      this.fail(
        e instanceof TraceRefused ? 'server' : 'broken',
        e instanceof TraceRefused || e instanceof BrokenTrace ? e.message : String(e),
      );
      return;
    }
    this.draw();
    if (reader.ended) {
      this.over = true;
      this.again();
      this.post({ t: 'end', lost: reader.lost });
    } else if (m.t === 'done') this.fail('short', '');
  }

  private fail(why: Trouble, message: string): void {
    this.over = true;
    this.post({ t: 'error', why, message });
  }

  /** The first picture, as soon as all steps are here. */
  private draw(): void {
    const { cols } = this.reader;
    if (cols === null || this.tree !== null) return;
    this.post({ t: 'trace', cols });
    this.tree = treeOf(cols);
    const waited = waitedOf(cols);
    this.waited = waited;
    this.own = ownOf(cols, this.tree, waited);
    const { sentPath, isWhole } = this.reader;
    if (isWhole) {
      const path = pathOf(cols, this.tree, waited);
      this.path = { ...path, unsure: unsureOf(cols, this.tree, waited, path) };
    } else if (sentPath !== null && cols.cut === null) {
      const path = {
        span: Uint32Array.from(sentPath.span, (i) => this.reader.place(i)),
        from: Float64Array.from(sentPath.from),
        to: Float64Array.from(sentPath.to),
      };
      // Steps that weren't sent may be unsure, too, which only the server knows.
      this.path = { ...path, unsure: Float64Array.from(sentPath.unsure) };
    }
    this.splits = splitsOf(this.reader, cols);
    this.split();
  }

  /** All attributes are here: the steps' own may split the trace, too. */
  private again(): void {
    const { cols } = this.reader;
    if (cols === null || this.facts === null) return;
    const was = JSON.stringify(this.splits);
    this.splits = splitsOf(this.reader, cols);
    if (JSON.stringify(this.splits) !== was || this.asked !== null || this.liked !== null)
      this.split();
  }

  private split(): void {
    const { cols } = this.reader;
    const { tree, path } = this;
    if (cols === null || tree === null) return;
    const { asked, liked } = this;
    const { by, values, rows } = chosen(this.reader, cols, this.splits, asked, liked);
    const held = path === null ? new Float64Array(cols.n) : heldOf(cols.n, path);
    const laid = lanesOf(cols, tree, values, held);
    const read =
      path === null
        ? { findings: [], sentence: { t: 'cut' } as const }
        : findingsOf(
            cols,
            tree,
            laid.laneOf,
            this.waited,
            path,
            laid.lanes.findIndex((l) => l.more > 0),
          );
    this.facts = {
      by,
      rows: rows ? callsOf(cols, tree, held, 'intrinsic' in by ? null : laid) : null,
      ...laid,
      path,
      waited: this.waited,
      own: this.own,
      held,
      answeredAt: cols.end[0] ?? 0,
      ...read,
    };
    this.post({ t: 'facts', facts: this.facts, splits: this.splits });
    this.silhouette(0, cols.length);
  }

  private silhouette(from: number, to: number): void {
    const { cols } = this.reader;
    if (cols === null || this.tree === null || this.facts === null || !(to > from)) return;
    this.post({ t: 'silhouette', of: silhouetteOf(cols, this.tree, this.facts, from, to) });
  }
}

/** The worker's side, over `post`. */
export function serve(post: Post): (m: ToWorker) => void {
  const work = new TraceWork(post);
  return (m) => {
    work.take(m);
  };
}

interface WorkerScope {
  onmessage: ((e: { readonly data: ToWorker }) => void) | null;
  postMessage(m: FromWorker): void;
}

{
  // Only inside a dedicated worker: the tests drive `serve`.
  const scope = globalThis as { DedicatedWorkerGlobalScope?: abstract new () => unknown };
  const ctor = scope.DedicatedWorkerGlobalScope;
  if (ctor !== undefined && globalThis instanceof ctor) {
    const self = globalThis as unknown as WorkerScope;
    const take = serve((m) => {
      self.postMessage(m);
    });
    self.onmessage = ({ data }) => {
      take(data);
    };
  }
}
