/** What a step is, beside the pointer. */
import { useLayoutEffect, useRef, type JSX } from 'react';
import { count, to, type OneTraceMessageId } from '../../../i18n/messages.tracesOne';
import { cx } from '../../../kit/cx';
import { space } from '../../../styles/tokens';
import type { Scene } from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import { earliestEnd, grainOf } from '../../../traces/read/path';
import {
  ANSWER,
  FAILED,
  FLAG,
  KIND,
  WAIT_BIT,
  WAITED,
  type TraceColumns,
  type TraceFacts,
} from '../../../traces/read/protocol';
import { isAnswer, laneOfStep, stepName } from './words';
import styles from './OnePage.module.css';

const ODD: readonly (readonly [flag: number, id: OneTraceMessageId])[] = [
  [FLAG.running, 'tip.running'],
  [FLAG.orphan, 'tip.orphan'],
  [FLAG.ring, 'tip.ring'],
  [FLAG.twice, 'tip.twice'],
  [FLAG.clock, 'tip.clock'],
];

interface Trace {
  readonly cols: TraceColumns;
  readonly facts: TraceFacts;
}

/** That it ended later than who called it, or than the first step, or that nobody knows whether it was waited for. */
function lateWords({ cols, facts }: Trace, i: number): OneTraceMessageId | null {
  const w = facts.waited[i] ?? 0;
  const answer = w & ANSWER;
  const over = (w & WAIT_BIT.over) !== 0;
  if (answer === WAITED.yes && over) return 'tip.over';
  const end = earliestEnd(cols, i);
  const late = end === null ? 0 : end - facts.answeredAt;
  if (late > 0 && late >= grainOf(cols, i, 0))
    return isAnswer({ cols }) ? 'tip.after' : 'tip.afterFirst';
  if (answer === WAITED.no && over && isSurelyLate(cols, i)) return 'tip.afterCaller';
  return answer === WAITED.unsure ? 'tip.unsure' : null;
}

/** Whether it ended later than its caller however their clocks stand: it has the same one, or took longer. */
function isSurelyLate(cols: TraceColumns, i: number): boolean {
  const kind = cols.kind[i] ?? 0;
  if (kind === KIND.internal || kind === KIND.client || kind === KIND.producer) return true;
  const took = (k: number): number => (cols.end[k] ?? 0) - (cols.start[k] ?? 0);
  return took(i) > took(cols.parent[i] ?? 0);
}

/** Of a step that held nothing: that nobody waited for it, or nothing where that isn't known. */
function idleWords(waited: number): OneTraceMessageId | null {
  if ((waited & ANSWER) === WAITED.no) return 'tip.nobody';
  if ((waited & WAIT_BIT.unheard) !== 0) return 'tip.nothing';
  return (waited & WAIT_BIT.doubt) === 0 ? 'tip.nothing' : null;
}

/** What is odd about a step, each a sentence. */
export function oddities(t: Trace, i: number): string[] {
  const { cols } = t;
  const flags = cols.flags[i] ?? 0;
  const out = ODD.filter(([f]) => (flags & f) !== 0).map(([, id]) => to(id));
  const late = lateWords(t, i);
  if (late !== null) out.push(to(late));
  const hidden = cols.hidden[i] ?? 0;
  if (hidden > 0)
    out.push(to(hidden === 1 ? 'tip.hidden.one' : 'tip.hidden', { n: count(hidden) }));
  return out;
}

export function StepTip(p: {
  readonly scene: Scene;
  readonly i: number;
  readonly usual: number | null;
  /** The pointer, px of the window. */
  readonly x: number;
  readonly y: number;
}): JSX.Element {
  const { scene, i, usual } = p;
  const { cols, facts } = scene;
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const gap = space['4'];
    const { offsetWidth: w, offsetHeight: h } = el;
    const under = p.y + gap;
    const top = under + h > window.innerHeight ? p.y - h - space['2'] : under;
    el.style.setProperty(
      '--tip-x',
      String(Math.min(p.x + gap, window.innerWidth - w - space['2'])),
    );
    el.style.setProperty('--tip-y', String(top));
  }, [p.x, p.y, i]);
  const held = facts.held[i] ?? 0;
  const idle = idleWords(facts.waited[i] ?? 0);
  const row = (name: string, ns: number): JSX.Element => (
    <div className={cx(styles['tipRow'])}>
      <span>{name}</span>
      <b>{took(ns)}</b>
    </div>
  );
  return (
    <div ref={ref} role="tooltip" className={cx(styles['tip'])}>
      <b>{stepName(scene, i)}</b>
      <span className={cx(styles['tipQuiet'])}>{laneOfStep(scene, i)}</span>
      {row(to('tip.took'), (cols.end[i] ?? 0) - (cols.start[i] ?? 0))}
      {usual !== null && row(to('tip.usual'), usual)}
      {facts.path !== null &&
        (held > 0 ? (
          row(to('tip.held'), held)
        ) : idle === null ? null : (
          <span className={cx(styles['tipQuiet'])}>{to(idle)}</span>
        ))}
      {cols.status[i] === FAILED && <span>{to('tip.failed')}</span>}
      {oddities(scene, i).map((o) => (
        <span key={o}>{o}</span>
      ))}
    </div>
  );
}
