/** Reads made-up traces as the page's worker does, without a worker. */
import { linesFor, textOf, type MadeStep, type MadeTrace } from '../api/stub/traces/build';
import type { TraceLine } from '../api/traces';
import type {
  FromWorker,
  Silhouette,
  SplitChoice,
  ToWorker,
  TraceColumns,
  TraceFacts,
} from '../traces/read/protocol';
import { serve } from '../traces/read/trace.worker';

export interface ReadTrace {
  readonly said: readonly FromWorker[];
  readonly cols: TraceColumns;
  readonly facts: TraceFacts;
  readonly splits: readonly SplitChoice[];
  readonly silhouette: Silhouette;
  readonly ask: (m: ToWorker) => FromWorker[];
}

const encoder = new TextEncoder();

/** The body in chunks of `size` bytes. */
export function chunksOf(text: string, size = 1 << 20): ArrayBuffer[] {
  const bytes = encoder.encode(text);
  const out: ArrayBuffer[] = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.slice(at, at + size).buffer);
  return out;
}

export function reading(): { said: FromWorker[]; take: (m: ToWorker) => void } {
  const said: FromWorker[] = [];
  return { said, take: serve((m) => said.push(m)) };
}

const last = <T extends FromWorker['t']>(said: readonly FromWorker[], t: T) =>
  said.findLast((m): m is Extract<FromWorker, { t: T }> => m.t === t);

/** The whole of a body that can be read. */
export function readText(text: string, size?: number): ReadTrace {
  const { said, take } = reading();
  for (const bytes of chunksOf(text, size)) take({ t: 'chunk', bytes });
  take({ t: 'done' });
  const cols = last(said, 'trace')?.cols;
  const facts = last(said, 'facts');
  const silhouette = last(said, 'silhouette')?.of;
  if (cols === undefined || facts === undefined || silhouette === undefined)
    throw new Error(`nothing was read: ${JSON.stringify(said.filter((m) => m.t === 'error'))}`);
  return {
    said,
    cols,
    facts: facts.facts,
    splits: facts.splits,
    silhouette,
    ask: (m) => {
      const from = said.length;
      take(m);
      return said.slice(from);
    },
  };
}

export const linesOfSteps = (
  steps: readonly MadeStep[],
  more: Partial<MadeTrace> = {},
): TraceLine[] => [
  ...linesFor({
    id: '7ace00000000000000000000000000ff',
    startNs: '1767269100000000000',
    steps,
    ...more,
  }),
];

export const readSteps = (steps: readonly MadeStep[], more: Partial<MadeTrace> = {}): ReadTrace =>
  readText(textOf(linesOfSteps(steps, more)));

let made = 0;
/** A step in ms: `parent` is another one. */
export function step(
  parent: MadeStep | null,
  name: string,
  from: number,
  to: number | null,
  more: Partial<MadeStep> = {},
): MadeStep {
  made++;
  return {
    id: made.toString(16).padStart(16, '0'),
    parent: parent?.id ?? '',
    name,
    start: from * 1e6,
    end: to === null ? null : to * 1e6,
    ...more,
  };
}

/** The path in words: who, from, to in ms. */
export const pathWords = ({ cols, facts }: ReadTrace): string[] =>
  Array.from(facts.path?.span ?? [], (i, k) => {
    const ms = (ns: number | undefined): string => String((ns ?? 0) / 1e6);
    return `${cols.names[cols.name[i] ?? 0] ?? ''} ${ms(facts.path?.from[k])}-${ms(facts.path?.to[k])}`;
  });
