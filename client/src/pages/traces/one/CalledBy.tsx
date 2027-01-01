/** Who called a step, from the first step down to its caller: each waited for the next. */
import { useMemo, useState, type JSX } from 'react';
import { count, to } from '../../../i18n/messages.tracesOne';
import { cx } from '../../../kit/cx';
import { callersOf } from '../../../traces/draw/find';
import { hueOf, type Scene } from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import { hue } from './hue';
import { placeOfStep, stepName } from './words';
import styles from './OnePage.module.css';

/** Of a long chain its beginning and its end stand there. */
const FIRST = 2;
const LAST = 6;
/** And so many when it is opened. */
const MOST = 200;

export function CalledBy(p: {
  readonly scene: Scene;
  readonly i: number;
  readonly onGo: (i: number) => void;
}): JSX.Element {
  const { scene, i } = p;
  const { cols, facts } = scene;
  const { callers, known } = useMemo(() => callersOf(scene, i), [scene, i]);
  const [opened, setOpened] = useState(false);
  const open = opened || callers.length <= FIRST + LAST;
  const head = callers.slice(0, open ? Math.max(0, MOST - LAST) : FIRST);
  const tail = callers.slice(Math.max(head.length, callers.length - LAST));
  const left = callers.length - head.length - tail.length;
  const item = (k: number): JSX.Element => {
    const place = placeOfStep(scene, k);
    return (
      <li key={k}>
        <button
          type="button"
          className={cx(styles['caller'], hue(hueOf(facts, k)))}
          onClick={() => {
            p.onGo(k);
          }}
        >
          {place !== null && (
            <>
              <b>{place}</b>{' '}
            </>
          )}
          <span>{stepName(scene, k)}</span>{' '}
          <em>{took((cols.end[k] ?? 0) - (cols.start[k] ?? 0))}</em>
        </button>
      </li>
    );
  };
  return (
    <ol className={cx(styles['callers'])}>
      {!known && <li className={cx(styles['quiet'])}>{to('callers.lost')}</li>}
      {head.map(item)}
      {left > 0 && (
        <li>
          <button
            type="button"
            className={cx(styles['between'])}
            disabled={open}
            aria-label={to(open ? 'callers.rest' : 'callers.more.label', { n: count(left) })}
            onClick={() => {
              setOpened(true);
            }}
          >
            {to('callers.more', { n: count(left) })}
          </button>
        </li>
      )}
      {tail.map(item)}
    </ol>
  );
}

/** Whether anybody is known to have called it. */
export const hasCallers = (scene: Scene, i: number): boolean =>
  callersOf(scene, i).callers.length > 0;
