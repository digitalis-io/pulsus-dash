/** While a trace is read and nothing can be drawn yet: after two seconds how long it has been, and a way out. */
import { useEffect, useState, type JSX } from 'react';
import { to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import styles from './OnePage.module.css';

const SLOW_S = 2;

export function Reading({ onStop }: { readonly onStop: () => void }): JSX.Element {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const began = Date.now();
    const id = window.setInterval(() => {
      setSeconds(Math.floor((Date.now() - began) / 1000));
    }, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, []);
  const slow = seconds >= SLOW_S;
  return (
    <div className={cx(styles['reading'])} aria-busy="true">
      {/* What is read aloud doesn't change by the second. */}
      <p role="status">{slow ? null : to('loading')}</p>
      {slow && (
        <>
          <p>{to('slow', { n: seconds })}</p>
          <Button onPress={onStop}>{to('cancel')}</Button>
        </>
      )}
    </div>
  );
}
