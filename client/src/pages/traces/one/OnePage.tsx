/**
 * One trace (SRF-042, SRF-086, T23-040 to T23-045): who held the request, as a sentence, as lanes one moves through, and as
 * the chain of waiting at a moment. The trace is read and worked out in a worker (ADR-0099). The picture stands as soon as
 * the steps are there; attributes, usual durations and the changes of the hour before come after it.
 */
import { useCallback, useState, type JSX } from 'react';
import { useParams } from 'react-router';
import { isApiError } from '../../../api/types';
import { errorView } from '../../../explore/statusText';
import { to } from '../../../i18n/messages.tracesOne';
import { tr } from '../../../i18n/messages.traces';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { usePageTitle } from '../../../shell/PageTitle';
import { useOneTraceParams } from '../../../state/useOneTraceParams';
import type { TraceSplit } from '../../../traces/read/protocol';
import { TraceTrouble } from '../../../traces/read/store';
import { likedSplit, likeSplit } from './liked';
import { Reading } from './Reading';
import { Trace } from './Trace';
import { useTrace } from './useTrace';
import { stepName } from './words';
import styles from './OnePage.module.css';

const NO_DIAGNOSTICS = [] as const;

/** Why it isn't here, or not all of it. */
function troubleText(error: unknown): string {
  if (error instanceof TraceTrouble) {
    switch (error.why) {
      case 'short':
        return to('failed.short');
      case 'broken':
        return to('failed.broken', { message: error.message });
      case 'server':
        return to('failed.server', { message: error.message });
      case 'worker':
        return to('failed.worker');
      case 'work':
        return to('failed.work', { message: error.message });
    }
  }
  if (isApiError(error, 'network')) return to('failed.network');
  if (isApiError(error, 'busy')) {
    const { reason, retryAfter: n = '10' } = error.detail.hint ?? {};
    if (reason === 'read_places') return to('failed.places', { n: String(n) });
    if (reason === 'large_read_places') return to('failed.largePlaces', { n: String(n) });
  }
  // It is too long for its times to be exact, none of its steps can be used, or the source found it too large.
  if (isApiError(error, 'tooBroad')) {
    const message = error.message.replace(/^the trace can['’]t be shown: /, '');
    return to('failed.refused', { message });
  }
  return errorView(error, NO_DIAGNOSTICS)?.text ?? '';
}

export function OnePage({ id }: { id: string }): JSX.Element {
  const { tenant = '' } = useParams();
  return <One key={`${tenant} ${id}`} tenant={tenant} id={id} />;
}

function One({ tenant, id }: { tenant: string; id: string }): JSX.Element {
  const { asks, set } = useOneTraceParams();
  const [tries, setTries] = useState(0);
  // As it was when the page opened: Back to an address without a split shows what was there then.
  const [liked] = useState(likedSplit);
  const { read, store } = useTrace(tenant, id, asks.at, tries, asks.split, liked);
  const { cols, facts, phase, error } = read;
  usePageTitle(cols === null || cols.n === 0 ? tr('title.one') : stepName({ cols }, 0));

  const onSplit = useCallback(
    (by: TraceSplit) => {
      likeSplit(by);
      set({ split: by }, { replace: false });
    },
    [set],
  );
  const again = useCallback(() => {
    setTries((n) => n + 1);
  }, []);
  const notice =
    phase === 'failed' ? troubleText(error) : phase === 'stopped' ? to('stopped') : null;

  if (cols === null || facts === null || store === null) {
    if (phase === 'reading')
      return (
        <Reading
          key={tries}
          onStop={() => {
            store?.stop();
          }}
        />
      );
    const missing = isApiError(error, 'notFound');
    return (
      <EmptyState
        title={
          missing ? to('none.title') : phase === 'stopped' ? to('stopped') : to('failed.title')
        }
      >
        <div className={cx(styles['trouble'])}>
          <p>{missing ? to('none.detail', { id }) : phase === 'stopped' ? '' : notice}</p>
          <Button onPress={again}>{to(phase === 'stopped' ? 'again' : 'retry')}</Button>
        </div>
      </EmptyState>
    );
  }
  if (cols.n === 0) return <EmptyState title={to('empty.title')} />;
  return (
    <Trace
      tenant={tenant}
      read={read}
      cols={cols}
      facts={facts}
      store={store}
      liked={liked}
      onSplit={onSplit}
      onAgain={again}
      notice={
        notice === null ? null : (
          <div role="alert" className={cx(styles['notice'])}>
            <span>{notice}</span>
            <Button onPress={again}>{to(phase === 'stopped' ? 'again' : 'retry')}</Button>
          </div>
        )
      }
    />
  );
}
