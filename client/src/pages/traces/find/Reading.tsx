/** What stands where a part of the find page has nothing yet, or couldn't be read: each part by itself. */
import { useEffect, useState, type JSX } from 'react';
import { tf } from '../../../i18n/messages.tracesFind';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { errorWords } from './said';
import type { ReadState } from './useFind';
import styles from './FindPage.module.css';

const SLOW_S = 3;

/** Says what is read, after a while also for how long already. */
export function Slow({ words }: { readonly words: string }): JSX.Element {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => {
      setSeconds((n) => n + 1);
    }, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, []);
  return (
    <p className={cx(styles['reading'])} aria-busy="true">
      {seconds < SLOW_S ? words : tf('slow', { n: seconds })}
    </p>
  );
}

export function Failed({
  words,
  state,
}: {
  readonly words: string;
  readonly state: Pick<ReadState, 'error' | 'retry'>;
}): JSX.Element {
  return (
    <div role="alert" className={cx(styles['trouble'])}>
      <p>
        <b>{words}</b> {errorWords(state.error)}
      </p>
      <Button className={cx(styles['small'])} onPress={state.retry}>
        {tf('retry')}
      </Button>
    </div>
  );
}
