/** What a step is, beside the pointer. */
import { useLayoutEffect, useRef, type JSX } from 'react';
import { count, to, type OneTraceMessageId } from '../../../i18n/messages.tracesOne';
import { cx } from '../../../kit/cx';
import { space } from '../../../styles/tokens';
import type { Scene } from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import { FAILED, FLAG, type TraceColumns } from '../../../traces/read/protocol';
import { laneOfStep, stepName } from './words';
import styles from './OnePage.module.css';

const ODD: readonly (readonly [flag: number, id: OneTraceMessageId])[] = [
  [FLAG.running, 'tip.running'],
  [FLAG.orphan, 'tip.orphan'],
  [FLAG.ring, 'tip.ring'],
  [FLAG.twice, 'tip.twice'],
  [FLAG.clock, 'tip.clock'],
];

/** What is odd about a step, each a sentence. */
export function oddities(cols: TraceColumns, i: number, answeredAt: number): string[] {
  const flags = cols.flags[i] ?? 0;
  const out = ODD.filter(([f]) => (flags & f) !== 0).map(([, id]) => to(id));
  if ((cols.end[i] ?? 0) > answeredAt) out.push(to('tip.after'));
  const hidden = cols.hidden[i] ?? 0;
  if (hidden > 0) out.push(to('tip.hidden', { n: count(hidden) }));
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
        ) : (
          <span className={cx(styles['tipQuiet'])}>{to('tip.nobody')}</span>
        ))}
      {cols.status[i] === FAILED && <span>{to('tip.failed')}</span>}
      {oddities(cols, i, facts.answeredAt).map((o) => (
        <span key={o}>{o}</span>
      ))}
    </div>
  );
}
