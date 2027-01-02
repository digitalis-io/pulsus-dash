/** The bar over a result while it is read for long, and once that was stopped, on every query page (SRF-093). */
import { useEffect, useState, type JSX } from 'react';
import { tw } from '../../../i18n/messages.queryFrame';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import styles from './ReadBars.module.css';

/** From here on a read is slow. */
export const SLOW_MS = 3_000;

/** The seconds since it came to be; 0 until the read is slow. */
export function useSlow(): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const id = setInterval(() => {
      setSeconds(Math.floor((performance.now() - start) / 1000));
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, []);
  return seconds * 1000 < SLOW_MS ? 0 : seconds;
}

/** A slow read says so, how long it takes, and offers less to read or to stop. Give it the read's key. */
export function SlowRead({
  more = '',
  onShorter = null,
  onStop,
}: {
  /** What is done about it. */
  readonly more?: string;
  /** Null when the time is short already. */
  readonly onShorter?: { readonly words: string; readonly on: () => void } | null;
  /** Null: nothing that could be stopped. */
  readonly onStop: (() => void) | null;
}): JSX.Element | null {
  const seconds = useSlow();
  if (seconds === 0) return null;
  return (
    <div className={cx(styles['bar'])} data-slow-read="">
      {/* Said once: a count that goes on is no news. */}
      <span aria-hidden="true">{tw('slow.text', { n: seconds })}</span>
      <span role="status" className={cx(styles['srOnly'])}>
        {tw('slow.text', { n: SLOW_MS / 1000 })}
      </span>
      {more !== '' && <span role="status">{more}</span>}
      {onShorter !== null && <Button onPress={onShorter.on}>{onShorter.words}</Button>}
      {onStop !== null && <Button onPress={onStop}>{tw('slow.stop')}</Button>}
    </div>
  );
}

/** A read that somebody stopped. */
export function Stopped({
  old = '',
  onAgain,
}: {
  /** What shows meanwhile, from before. */
  readonly old?: string;
  readonly onAgain: () => void;
}): JSX.Element {
  return (
    <div className={cx(styles['bar'])} data-stopped-read="">
      <span role="status">{old === '' ? tw('stopped.text') : `${tw('stopped.text')} ${old}`}</span>
      {/* The button that was pressed is gone. */}
      <Button autoFocus onPress={onAgain}>
        {tw('stopped.again')}
      </Button>
    </div>
  );
}
