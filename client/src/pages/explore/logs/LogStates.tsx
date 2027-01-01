/** What the log page shows when there are no lines to show (yet): places to look in, a slow read, nothing found. */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type JSX,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import type { LogPlace } from '../../../api/logFields';
import { useApi } from '../../../app/providers';
import { filtersOf, inTheWay, placeLabel, type Filter } from '../../../explore/logs/choices';
import type { Begin } from '../../../explore/logs/useBegin';
import { usePlaceCounts } from '../../../explore/logs/placeCounts';
import { cssVar } from '../../../explore/query/cssVar';
import { countText, shortCount } from '../../../explore/logs/rail';
import {
  isCut,
  readSample,
  useLogLabels,
  type LogFieldsAsk,
  type Names,
} from '../../../explore/logs/useLogFields';
import { formatMoment } from '../../../i18n/format';
import { tl } from '../../../i18n/messages.logPage';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Select } from '../../../kit/Select';
import { AnchoredTooltip } from '../../../kit/Tooltip';
import { useTimeZone } from '../../../state/timeZone';
import { motion } from '../../../styles/tokens';
import styles from './LogStates.module.css';

/** Places listed at once; the field finds the others. */
const MOST_PLACES = 120;

/** `service_name` as words. */
const inWords = (label: string) => label.replace(/_name$/, '').replaceAll('_', ' ');

export interface PlacesProps {
  readonly ask: LogFieldsAsk;
  readonly labels: Names;
  /** The query that reads too much; empty while there is none. */
  readonly q: string;
  /** The query for everything, or why there is none. */
  readonly begin: Begin;
  /** Takes these values of a label out of the query, which are too much together with the others; null: none are known. */
  readonly leaveOut: { readonly values: string; readonly onPress: () => void } | null;
  readonly onChoose: (label: string, value: string) => void;
  readonly longer: Longer | null;
}

/** Values of a label to look in: when there is no query for everything, and when a query covers too many streams, whatever the time. */
export function Places(p: PlacesProps): JSX.Element {
  const { ask, labels, q, begin } = p;
  const [find, setFind] = useState('');
  const findId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const names = labels.values ?? [];
  const best = useMemo(() => placeLabel(labels.values ?? [], q), [labels.values, q]);
  const label = chosen !== null && names.includes(chosen) ? chosen : best;
  const values = useLogLabels(ask, label, '', label !== null);
  const typed = find.trim().toLowerCase();
  const found = (values.values ?? []).filter((v) => v !== '' && v.toLowerCase().includes(typed));
  const word = inWords(label ?? 'service');
  // Those of the query that was refused would be other numbers.
  const counts = usePlaceCounts(ask, label, q === '' && (values.values ?? []).length > 0);
  const timeZone = useTimeZone();
  const hint = useHint();
  const failed = labels.failed || values.failed;
  const loading = !failed && (labels.values === null || (label !== null && values.values === null));
  const refused = q !== '';
  const none = !failed && !loading && (label === null || (!refused && begin.why === 'no_labels'));
  const why = begin.why === 'refused' || begin.why === 'slow' ? begin.why : 'failed';
  return (
    <section
      className={cx(styles['places'])}
      data-log-places=""
      data-refused={refused ? '' : undefined}
    >
      <header className={cx(styles['head'])}>
        {refused && <Icon name="info" className={cx(styles['warn'])} />}
        <h2>{none ? tl('place.empty') : tl(refused ? 'place.refused' : `every.${why}`)}</h2>
        <p>
          {none
            ? tl('place.empty.detail')
            : refused
              ? tl('place.refused.detail', { label: word })
              : tl(why === 'refused' ? 'every.refused.detail' : 'every.failed.detail')}
        </p>
      </header>
      {(p.leaveOut !== null || (!refused && !none && why !== 'refused')) && (
        <div className={cx(styles['row'])}>
          {p.leaveOut !== null && (
            <Button variant="primary" onPress={p.leaveOut.onPress}>
              {tl('every.leaveOut', { values: p.leaveOut.values })}
            </Button>
          )}
          {!refused && why !== 'refused' && (
            <Button variant="primary" onPress={begin.retry}>
              {tl('every.again')}
            </Button>
          )}
        </div>
      )}
      {failed && (
        <p role="alert" className={cx(styles['row'])}>
          {tl('place.failed')}
          <Button
            onPress={() => {
              if (labels.failed) labels.retry();
              else values.retry();
            }}
          >
            {tl('fields.retry')}
          </Button>
        </p>
      )}
      {none && p.longer !== null && (
        <div className={cx(styles['row'])}>
          <Button onPress={p.longer.onPress}>{p.longer.label}</Button>
        </div>
      )}
      {loading && (
        <>
          <p role="status" className={cx(styles['srOnly'])}>
            {tl('place.loading')}
          </p>
          <div aria-hidden="true" className={cx(styles['grid'])} data-skeleton="">
            {Array.from({ length: 24 }, (_, k) => (
              <i key={k} className={cx(styles['ghost'])} />
            ))}
          </div>
        </>
      )}
      {!failed && !loading && !none && label !== null && (
        <>
          <div className={cx(styles['over'])}>
            {names.length > 1 && (
              <Select
                label={tl('place.label')}
                hideLabel
                value={label}
                options={names.map((id) => ({ id, label: id }))}
                onChange={(id) => {
                  setChosen(id);
                  setFind('');
                }}
              />
            )}
            {(values.values?.length ?? 0) > 12 && (
              <label htmlFor={findId} className={cx(styles['find'])}>
                <Icon name="filter" />
                <span className={cx(styles['srOnly'])}>{tl('place.find', { label: word })}</span>
                <input
                  id={findId}
                  type="search"
                  value={find}
                  placeholder={tl('place.find', { label: word })}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setFind(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    const [first] = found;
                    if (e.key === 'Enter' && typed !== '' && first !== undefined)
                      p.onChoose(label, first);
                  }}
                />
              </label>
            )}
            {(counts.places !== null || counts.failed || counts.tooLong) && (
              <p className={cx(styles['quiet'], styles['key'])}>
                {counts.oldAsOf !== null
                  ? tl('place.counts.old', {
                      time: formatMoment(counts.oldAsOf, ask.window.toMs, timeZone),
                    })
                  : tl(
                      counts.tooLong
                        ? 'place.counts.tooLong'
                        : counts.failed
                          ? 'place.counts.failed'
                          : 'place.counts',
                    )}
              </p>
            )}
          </div>
          {found.length === 0 ? (
            <p className={cx(styles['quiet'])}>{tl('place.none', { label: word, q: find })}</p>
          ) : (
            <ul className={cx(styles['grid'])} aria-label={tl('place.list', { label: word })}>
              {found.slice(0, MOST_PLACES).map((v) => (
                <li key={v}>
                  <button
                    type="button"
                    className={cx(styles['place'])}
                    {...(counts.places === null
                      ? {}
                      : hint.on(sayCount(counts.places.get(v)).whole))}
                    onClick={() => {
                      p.onChoose(label, v);
                    }}
                  >
                    <span className={cx(styles['name'])}>{v}</span>
                    {counts.places !== null && <Count of={counts.places.get(v)} />}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {found.length > MOST_PLACES && (
            <p className={cx(styles['quiet'])}>{tl('place.more', { n: MOST_PLACES })}</p>
          )}
          {hint.shown}
        </>
      )}
    </section>
  );
}

/** The count of a place in words: after its name for a screen reader, and `whole` as its hint. */
function sayCount(p: LogPlace | undefined): { readonly name: string; readonly whole: string } {
  const of = (id: 'zero' | 'tooBig' | 'not' | 'missing') => ({
    name: tl(`place.count.${id}`),
    whole: tl(`place.say.${id}`),
  });
  if (p === undefined) return of('missing');
  if (p.state !== 'counted') return of(p.state === 'too_big' ? 'tooBig' : 'not');
  const { lines = 0, errors = 0 } = p;
  if (lines === 0) return of('zero');
  const short = { lines: shortCount(lines), errors: shortCount(errors) };
  const whole = { lines: countText(lines), errors: countText(errors) };
  return errors > 0
    ? { name: tl('place.count.errors', short), whole: tl('place.say.errors', whole) }
    : { name: tl('place.count', short), whole: tl('place.say', whole) };
}

/** Errors, when there are some, and lines of a place, or why there is no number. They come after the names, and take no room of theirs. */
function Count({ of: p }: { readonly of: LogPlace | undefined }): JSX.Element {
  const errors = p?.errors ?? 0;
  return (
    <>
      <span className={cx(styles['srOnly'])}>{sayCount(p).name}</span>
      <span className={cx(styles['counts'])} aria-hidden="true">
        {errors > 0 && (
          <span className={cx(styles['errors'])}>
            <i />
            {shortCount(errors)}
          </span>
        )}
        <span>
          {p?.state === 'counted'
            ? shortCount(p.lines ?? 0)
            : tl(p?.state === 'too_big' ? 'place.short.tooBig' : 'place.short.not')}
        </span>
      </span>
    </>
  );
}

/** One hint for many buttons: beside that on which the mouse or the keyboard's focus rests. */
function useHint() {
  const [at, setAt] = useState<{ readonly text: string; readonly el: Element } | null>(null);
  const timer = useRef(0);
  const end = useCallback(() => {
    window.clearTimeout(timer.current);
    setAt(null);
  }, []);
  useEffect(() => end, [end]);
  const start = (text: string, el: Element) => {
    end();
    timer.current = window.setTimeout(() => {
      if (el.isConnected) setAt({ text, el });
    }, motion.standard);
  };
  return {
    on: (text: string) => ({
      onPointerEnter: (e: PointerEvent<HTMLElement>) => {
        if (e.pointerType === 'mouse') start(text, e.currentTarget);
      },
      onPointerLeave: end,
      onFocus: (e: FocusEvent<HTMLElement>) => {
        if (e.currentTarget.matches(':focus-visible')) start(text, e.currentTarget);
      },
      onBlur: end,
    }),
    shown: at !== null && at.el.isConnected && <AnchoredTooltip label={at.text} anchor={at.el} />,
  };
}

/** A centred message with things to do, in place of a result. */
export function Message({
  title,
  detail,
  children,
  alert = false,
}: {
  readonly title: string;
  readonly detail?: ReactNode;
  readonly children?: ReactNode;
  readonly alert?: boolean;
}): JSX.Element {
  return (
    <div
      className={cx(styles['message'])}
      data-log-message=""
      {...(alert ? { role: 'alert' } : {})}
    >
      <p className={cx(styles['messageTitle'])}>{title}</p>
      {detail !== undefined && <p>{detail}</p>}
      <div className={cx(styles['row'])}>{children}</div>
    </div>
  );
}

/** A longer range to look in, and its name. */
export interface Longer {
  readonly label: string;
  readonly onPress: () => void;
}

/** The words of a chip in quotes, unless they have some: contains “timeout”. */
const quoted = (words: string) => (words.includes('“') ? words : `“${words}”`);

/** Nothing found: the filter that leaves no lines, with a button to take it away, or else a longer range. */
export function NoLines({
  ask,
  onChange,
  longer,
}: {
  readonly ask: LogFieldsAsk;
  readonly onChange: (text: string) => void;
  readonly longer: Longer | null;
}): JSX.Element {
  const api = useApi();
  const filters = useMemo(() => filtersOf(ask.q), [ask.q]);
  const cut = isCut(ask.window);
  const { data } = useQuery({
    queryKey: ['logFields', 'way', ask.tenant, ask.q, ask.range, ask.epoch, ask.filters],
    enabled: filters.length > 0,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const way = await inTheWay(filters, (q) => readSample(api, { ...ask, q }, signal), signal);
      // Nobody looked at the days before.
      return way.is === 'none' && cut ? null : way;
    },
  });
  const wider = (primary: boolean) =>
    longer !== null && (
      <Button {...(primary ? { variant: 'primary' } : {})} onPress={longer.onPress}>
        {longer.label}
      </Button>
    );
  const [last] = filters;
  if (last === undefined) {
    return (
      <Message title={tl('none.title')} detail={tl('none.place')}>
        {wider(true)}
      </Message>
    );
  }
  const filter = data == null || data.is === 'none' ? null : data.filter;
  const words = quoted((filter ?? last).chip.words);
  const remove = (primary: boolean, f: Filter) => (
    <Button
      {...(primary ? { variant: 'primary' } : {})}
      className={cx(styles['long'])}
      onPress={() => {
        onChange(f.without);
      }}
    >
      <span>{tl('none.remove', { words: quoted(f.chip.words) })}</span>
    </Button>
  );
  const said = (): string => {
    if (data === undefined) return tl('none.looking');
    if (data === null || data.is === 'unknown') return tl('none.unknown');
    if (data.is === 'none') {
      if (filters.length === 1) return tl('none.without.none', { words });
      return data.tried === filters.length
        ? tl('none.without.any')
        : tl('none.without.last', { n: data.tried });
    }
    if (data.lines === null) return tl('none.without.some', { words });
    return data.lines === 1
      ? tl('none.without.one', { words })
      : tl('none.without', { words, n: countText(data.lines) });
  };
  const words31 = (s: string) =>
    cut && data?.is === 'filter' ? tl('none.last31', { said: s }) : s;
  return (
    // The buttons come together with the answer, so none of them changes under the pointer.
    <Message title={tl('none.title')} detail={<span role="status">{words31(said())}</span>}>
      {filter !== null && remove(true, filter)}
      {data !== undefined && wider(filter === null)}
      {data?.is === 'none' && longer === null && remove(false, last)}
    </Message>
  );
}

/** From here on a read is slow. */
export const SLOW_MS = 3_000;

/** A slow read says so, how long it takes, and offers less to read or to stop. Give it the read's key. */
export function SlowRead({
  onShorter,
  onStop,
}: {
  /** Null when the time is short already. */
  readonly onShorter: (() => void) | null;
  /** Null: nothing that could be stopped. */
  readonly onStop: (() => void) | null;
}): JSX.Element | null {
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
  if (seconds * 1000 < SLOW_MS) return null;
  return (
    <div className={cx(styles['bar'])} data-log-slow="">
      {/* Said once: a count that goes on is no news. */}
      <span aria-hidden="true">{tl('slow.text', { n: seconds })}</span>
      <span role="status" className={cx(styles['srOnly'])}>
        {tl('slow.text', { n: SLOW_MS / 1000 })}
      </span>
      {onShorter !== null && <Button onPress={onShorter}>{tl('time.last15')}</Button>}
      {onStop !== null && <Button onPress={onStop}>{tl('slow.stop')}</Button>}
    </div>
  );
}

export function Stopped({
  old,
  onAgain,
}: {
  readonly old: boolean;
  readonly onAgain: () => void;
}): JSX.Element {
  return (
    <div className={cx(styles['bar'])} data-log-stopped="">
      <span role="status">{tl(old ? 'stopped.old' : 'stopped.text')}</span>
      <Button onPress={onAgain}>{tl('stopped.again')}</Button>
    </div>
  );
}

const ROWS = [62, 48, 71, 55, 80, 44, 66, 58, 74, 50, 69, 41] as const;

/** Grey lines where the log lines will be. */
export function LinesSkeleton(): JSX.Element {
  return (
    <div aria-hidden="true" className={cx(styles['lines'])} data-skeleton="">
      {[...ROWS, ...ROWS].map((w, k) => (
        <i key={k} ref={cssVar('--w', `${String(w)}%`)} />
      ))}
    </div>
  );
}
