/**
 * Who calls whom among the requests of a query (`query/traceql/map`, SRF-087, T23-047): what it is told apart by, its reads, and what stands
 * there until the map does. Nothing names a service: the attribute is chosen from the data, and can be another (SRF-085).
 */
import { useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { attributeText } from '../../../api/traces';
import { useApi } from '../../../app/providers';
import { errorView } from '../../../explore/statusText';
import { tr } from '../../../i18n/messages.traces';
import { count, tm } from '../../../i18n/messages.tracesMap';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { useMapParams } from '../../../state/useMapParams';
import { useTimeContext } from '../../../state/useTimeContext';
import { readQuery } from '../../../traces/query/read';
import { likedSplit, likeSplit } from '../one/liked';
import { attributeWords } from '../one/words';
import { attributeGroups, AttributeMenu } from './AttributeMenu';
import { askedOf, isAll, uncounted } from './asks';
import { Conditions } from './Head';
import { Map } from './Map';
import { useMap, useSplits, useTags, type MapAnswer, type MapScope } from './useMap';
import styles from './MapPage.module.css';

const NAME: TraceAttribute = { intrinsic: 'name' };
const NO_DIAGNOSTICS = [] as const;
const SLOW_S = 2;

export function MapPage(): JSX.Element {
  const { tenant } = useShellRoute();
  return <OneMap key={tenant} tenant={tenant} />;
}

/** The attribute somebody chose before, where a map can be made by it: the names of steps are no places. */
function likedPlace(): TraceAttribute | null {
  const by = likedSplit();
  return by === null || by === 'rows' || 'intrinsic' in by ? null : by;
}

function OneMap({ tenant }: { readonly tenant: string }): JSX.Element {
  usePageTitle(tr('title.map'));
  const api = useApi();
  const { window: win, search, timeZone, refreshEpoch } = useTimeContext();
  const { asks, set } = useMapParams();
  const range = `${search.from}|${search.to}|${timeZone}`;
  const scope = useMemo<MapScope>(
    () => ({ api, tenant, range, from: win.fromMs, to: win.toMs }),
    [api, tenant, range, win],
  );
  const query = askedOf(asks.q);
  const why = uncounted(readQuery(query));

  const [liked, setLiked] = useState(likedPlace);
  const [isMenuOpen, setMenuOpen] = useState(false);
  const own = asks.by ?? liked;
  const splits = useSplits(scope, query, why === null && (own === null || isMenuOpen));
  const tags = useTags(scope, isMenuOpen);
  // There may be nothing to tell apart by: the names of the steps are always there.
  const by =
    own ??
    splits.data?.items[0]?.attribute ??
    (splits.isError || splits.data !== undefined ? NAME : null);
  const read = useMap(
    scope,
    { query, by, outside: asks.outside },
    String(refreshEpoch),
    why === null,
  );
  const { answer } = read;
  // What was liked elsewhere may say nothing here.
  if (liked !== null && asks.by === null && answer !== null && !read.isOld) {
    const isOf = attributeText(answer.by) === attributeText(liked);
    if (isOf && answer.traces > 0 && answer.data.boxes.filter((b) => b.value !== null).length < 2)
      setLiked(null);
  }

  const onQuery = (q: string): void => {
    set({ q: isAll(q) ? '' : q, focus: null, into: null, near: false }, { replace: false });
  };
  const openMenu = (): void => {
    setMenuOpen(true);
  };
  const best = {
    title: 'by.best',
    of: (splits.data?.items ?? []).map((i) => ({
      attribute: i.attribute,
      note: tm('by.values', { n: count(i.values) }),
    })),
  } as const;
  const splitting = by !== null && (
    <AttributeMenu
      title={tm('by.title')}
      label={tm('fact.by', {
        by: attributeWords(by),
        n: count(answer?.data.boxes.length ?? 0),
      })}
      words={attributeWords(by)}
      groups={attributeGroups(best, tags.data?.tags ?? [], ['resource', 'span'])}
      isReading={tags.data === undefined && !tags.isError}
      chosen={by}
      onOpen={openMenu}
      onChoose={(to) => {
        likeSplit(to);
        set({ by: to, focus: null, into: null, near: false }, { replace: false });
      }}
      onAuto={null}
    />
  );
  const outside = asks.outside ?? answer?.outside[0] ?? null;
  const outsideWords = outside === null ? tm('fact.outside.none') : attributeWords(outside);
  const naming = (
    <AttributeMenu
      title={tm('outside.title')}
      label={tm('fact.outside.name', { by: outsideWords })}
      words={outsideWords}
      groups={attributeGroups(
        { title: 'by.found', of: (answer?.outside ?? []).map((attribute) => ({ attribute })) },
        tags.data?.tags ?? [],
        ['span'],
      )}
      isReading={tags.data === undefined && !tags.isError}
      chosen={outside}
      onOpen={openMenu}
      onChoose={(to) => {
        set({ outside: to, focus: null, into: null, near: false }, { replace: false });
      }}
      onAuto={
        asks.outside === null
          ? null
          : () => {
              set({ outside: null, focus: null, into: null, near: false }, { replace: false });
            }
      }
    />
  );

  const conditions = !isAll(asks.q) && <Conditions q={asks.q} onQuery={onQuery} />;
  const instead = (body: ReactNode): JSX.Element => (
    <div className={cx(styles['page'])} data-map-page="">
      {conditions}
      {body}
    </div>
  );
  if (why !== null)
    return instead(
      <EmptyState title={tm(`no.${why}`)}>
        <Button
          onPress={() => {
            onQuery('');
          }}
        >
          {tm('no.all')}
        </Button>
      </EmptyState>,
    );
  const error = read.error ?? (splits.isError && by === null ? splits.error : null);
  const errorText = error === null ? null : (errorView(error, NO_DIAGNOSTICS)?.text ?? '');
  if (answer === null || (read.isOld && errorText !== null)) {
    return instead(
      errorText === null ? (
        <Counting />
      ) : (
        <EmptyState title={tm('failed.title')}>
          <div className={cx(styles['trouble'])}>
            <p>{errorText}</p>
            <Button onPress={read.retry}>{tm('retry')}</Button>
          </div>
        </EmptyState>
      ),
    );
  }
  if (answer.data.boxes.length === 0)
    return instead(
      <>
        <EmptyState title={tm('none.title')}>
          <p>{tm('none.detail')}</p>
        </EmptyState>
        <Notes answer={answer} />
      </>,
    );
  return (
    <Map
      answer={answer}
      isOld={read.isOld}
      scope={scope}
      search={search}
      by={answer.by}
      splitting={splitting}
      naming={naming}
      onQuery={onQuery}
      notice={
        <>
          {errorText !== null && (
            <div role="alert" className={cx(styles['notice'])}>
              <span>
                <b>{tm('failed.again')}</b> {errorText}
              </span>
              <Button className={cx(styles['small'])} onPress={read.retry}>
                {tm('retry')}
              </Button>
            </div>
          )}
          <Notes answer={answer} />
        </>
      }
    />
  );
}

/** What is missing, and what there is to know of the numbers: in the server's words, where it is seen. */
function Notes({ answer: a }: { readonly answer: MapAnswer }): JSX.Element | null {
  const isPart = a.isCut || a.warnings.length > 0;
  const sentence = (x: string): string => `${x.charAt(0).toUpperCase()}${x.slice(1)}.`;
  if (!isPart && a.infos.length === 0) return null;
  return (
    <>
      {isPart && (
        <div role="status" className={cx(styles['notice'])} data-part="">
          <span>
            <b>{tm('cut')}.</b> {a.warnings.map(sentence).join(' ')}
          </span>
        </div>
      )}
      {a.infos.length > 0 && (
        <p className={cx(styles['infos'])}>{a.infos.map(sentence).join(' ')}</p>
      )}
    </>
  );
}

/** Says what is done, after a while also for how long already. */
function Counting(): JSX.Element {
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
  const isSlow = seconds >= SLOW_S;
  return (
    <div className={cx(styles['counting'])} aria-busy="true">
      {/* What is read aloud doesn't change by the second. */}
      <p role="status">{isSlow ? null : tm('reading')}</p>
      {isSlow && <p>{tm('slow', { n: seconds })}</p>}
    </div>
  );
}
