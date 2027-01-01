/** The numbers of a box or a line beside the pointer; the side says them all. */
import { useLayoutEffect, useRef, type JSX } from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { tm } from '../../../i18n/messages.tracesMap';
import { cx } from '../../../kit/cx';
import { space } from '../../../styles/tokens';
import { took } from '../../../traces/draw/took';
import type { MapBox, MapLine } from './boxes';
import { nameOf, percent, rateWords, stateParts, timesWords, waitWords } from './words';
import styles from './MapPage.module.css';

export interface TipOf {
  readonly key: string;
  readonly into: string | null;
  /** The pointer, px of the window. */
  readonly x: number;
  readonly y: number;
}

export function Tip(p: {
  readonly of: TipOf;
  readonly boxes: ReadonlyMap<string, MapBox>;
  readonly lines: readonly MapLine[];
  readonly by: TraceAttribute;
}): JSX.Element | null {
  const { of, by } = p;
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = el.current;
    if (box === null) return;
    const { offsetWidth: w, offsetHeight: h } = box;
    const away = space['4'];
    const right = of.x + away + w <= window.innerWidth - space['2'];
    const below = of.y + away + h <= window.innerHeight - space['2'];
    const left = right ? of.x + away : Math.max(space['2'], of.x - away - w);
    box.style.setProperty('--tip-x', String(Math.round(left)));
    box.style.setProperty(
      '--tip-y',
      String(Math.round(below ? of.y + away : Math.max(space['2'], of.y - away - h))),
    );
  });
  const box = p.boxes.get(of.key);
  const into = of.into === null ? undefined : p.boxes.get(of.into);
  if (box === undefined) return null;
  const name = nameOf(box, by);
  const line =
    into === undefined ? undefined : p.lines.find((l) => l.from === of.key && l.to === of.into);
  const rows: (readonly [string, string])[] =
    line !== undefined
      ? [
          [tm('facts.calls'), rateWords(line.rate)],
          [tm('facts.failed'), `${percent(line.failed)} %`],
        ]
      : [
          [tm('facts.calls'), rateWords(box.rate)],
          [tm('facts.failed'), `${percent(box.failed)} %`],
          ...(box.p95 === null ? [] : [[tm('facts.p95'), took(box.p95)] as const]),
          ...(box.times === null
            ? []
            : [[tm('facts.usual'), tm('box.times', { n: timesWords(box.times) })] as const]),
        ];
  const title =
    into === undefined
      ? name
      : into === box
        ? tm('line.itself', { a: name })
        : tm('line.title', { a: name, b: nameOf(into, by) });
  // That it fails or is slow stands in its numbers.
  const doubts = stateParts(box, ['failed', 'few', 'slow']);
  const waits = line === undefined ? '' : waitWords(line);
  return (
    <div ref={el} className={cx(styles['tip'])} aria-hidden="true">
      <b>{title}</b>
      {(box.gone ? [] : rows).map(([k, v]) => (
        <span key={k}>
          <span>{k}</span>
          <b>{v}</b>
        </span>
      ))}
      {waits !== '' && <small>{waits}</small>}
      {line === undefined && doubts.map((x) => <small key={x}>{x}</small>)}
    </div>
  );
}
