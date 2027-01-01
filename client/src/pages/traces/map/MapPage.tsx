/**
 * Who calls whom among the requests of a query (`query/traceql/map`, SRF-087, T23-047): what it is told apart by, its reads, and what stands
 * there until the map does. Nothing names a service: the attribute is chosen from the data, and can be another (SRF-085).
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { attributeText } from '../../../api/traces';
import { useApi } from '../../../app/providers';
import { PAGE_READS, ReadGate } from '../../../explore/query/readGate';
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
import { asked, uncounted } from '../find/asks';
import { splitsQuery, tagsQuery, type ReadScope } from '../reads';
import { attributeGroups, AttributeMenu } from './AttributeMenu';
import { isAll } from './asks';
import { Conditions } from './Head';
import { Map } from './Map';
import { useMap, type MapAnswer } from './useMap';
import { keepUsual, usualSplit } from './usual';
import styles from './MapPage.module.css';

const NAME: TraceAttribute = { intrinsic: 'name' };
const NO_DIAGNOSTICS = [] as const;
const SLOW_S = 2;
/** From so many requests what tells them apart is chosen when nothing is known of it yet. */
const CHOICE = 50;

export function MapPage(): JSX.Element {
  const { tenant } = useShellRoute();
  return <OneMap key={tenant} tenant={tenant} />;
}

/** The server answers attributes without their scopes, and refuses two with one key. */
const isSameKey = (a: TraceAttribute | null, b: TraceAttribute | null): boolean =>
  a !== null && b !== null && 'key' in a && 'key' in b && a.key === b.key;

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
  const [gate] = useState(() => new ReadGate(PAGE_READS));
  const scope = useMemo<ReadScope>(
    () => ({ api, gate, tenant, range, from: win.fromMs, to: win.toMs }),
    [api, gate, tenant, range, win],
  );
  const query = asked(asks.q);
  const why = uncounted(readQuery(query));

  const [liked, setLiked] = useState(likedPlace);
  const [isMenuOpen, setMenuOpen] = useState(false);
  const own = asks.by ?? liked;
  // The map doesn't wait for what tells best apart: it begins with what did the last time, or a choice from few requests. All are asked
  // when the map is there, so that they keep nothing from it.
  const [usual] = useState(() => usualSplit(tenant));
  // By query, what was found in this visit, the last one at the end; the names of steps are only for want of anything else.
  const [found, setFound] = useState<readonly (readonly [string, TraceAttribute])[]>([]);
  const known = (found.find(([q]) => q === query) ?? found.at(-1))?.[1] ?? usual;
  const here = `${range}|${query}`;
  const [mapped, setMapped] = useState('');
  const splits = useQuery({
    ...splitsQuery(scope, query),
    enabled: why === null && (isMenuOpen || (own === null && mapped === here)),
  });
  const choice = useQuery({
    ...splitsQuery(scope, query, CHOICE),
    enabled: why === null && own === null && known === null && splits.data === undefined,
  });
  const tags = useQuery({ ...tagsQuery(scope), enabled: isMenuOpen });
  // There may be nothing to tell apart by: the names of the steps are always there. That it can't be read is another thing.
  const begin =
    known ?? choice.data?.items[0]?.attribute ?? (choice.data === undefined ? null : NAME);
  const best = splits.data?.items;
  // What it began with stays while it tells these apart at all, so that the map isn't made anew under the eyes of who reads it.
  const stays =
    begin !== null && best?.some((i) => attributeText(i.attribute) === attributeText(begin));
  const by = own ?? (best === undefined || stays ? begin : (best[0]?.attribute ?? NAME));
  const isFound =
    by === null ||
    'intrinsic' in by ||
    found.some(([q, x]) => q === query && attributeText(x) === attributeText(by));
  if (own === null && best !== undefined && !isFound)
    setFound([...found.filter(([q]) => q !== query), [query, by]]);
  const top = isAll(asks.q) ? best?.[0]?.attribute : undefined;
  useEffect(() => {
    if (top !== undefined && 'key' in top) keepUsual(tenant, top);
  }, [tenant, top]);
  // One that tells apart can't name, too.
  const named = isSameKey(asks.outside, by) ? null : asks.outside;
  const read = useMap(scope, { query, by, outside: named }, String(refreshEpoch), why === null);
  const { answer } = read;
  // What was liked elsewhere may say nothing here.
  const isWhole = answer !== null && !answer.isPart && !read.isOld;
  if (isWhole && mapped !== here) setMapped(here);
  if (liked !== null && asks.by === null && isWhole) {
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
  const bestGroup = {
    title: 'by.best',
    of: (best ?? choice.data?.items ?? []).map((i) => ({
      attribute: i.attribute,
      note: tm('by.values', { n: count(i.values) }),
    })),
  } as const;
  // What was read of them is offered all the same.
  const failed = tags.isError || splits.isError ? tm('by.failed') : null;
  const splitting = (
    <AttributeMenu
      title={tm('by.title')}
      label={
        by === null
          ? tm('by.choose')
          : tm('fact.by', {
              by: attributeWords(by),
              n: count(answer?.data.boxes.length ?? 0),
            })
      }
      words={by === null ? tm('by.choose') : attributeWords(by)}
      groups={attributeGroups(bestGroup, tags.data?.tags ?? [], ['resource', 'span'], named)}
      failed={failed}
      isReading={tags.data === undefined && !tags.isError}
      chosen={by}
      onOpen={openMenu}
      onChoose={(to) => {
        likeSplit(to);
        set({ by: to, outside: named, focus: null, into: null, near: false }, { replace: false });
      }}
      onAuto={null}
    />
  );
  const outside = named ?? answer?.outside[0] ?? null;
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
        by,
      )}
      failed={tags.isError ? failed : null}
      isReading={tags.data === undefined && !tags.isError}
      chosen={outside}
      onOpen={openMenu}
      onChoose={(to) => {
        set({ outside: to, focus: null, into: null, near: false }, { replace: false });
      }}
      onAuto={
        named === null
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
  const isLost = by === null && choice.isError;
  const error = isLost ? choice.error : read.error;
  const retry = isLost ? () => void choice.refetch() : read.retry;
  const errorText = error === null ? null : (errorView(error, NO_DIAGNOSTICS)?.text ?? '');
  if (answer === null || (read.isOld && errorText !== null)) {
    return instead(
      errorText === null ? (
        <Counting />
      ) : (
        <EmptyState title={tm(isLost ? 'failed.splits' : 'failed.title')}>
          <div className={cx(styles['trouble'])}>
            <p>{errorText}</p>
            <Button onPress={retry}>{tm('retry')}</Button>
          </div>
          {/* Another one may be read. */}
          <p className={cx(styles['ways'])}>
            {tm('failed.by')} {splitting}
          </p>
          {named !== null && (
            <p className={cx(styles['ways'])}>
              {tm('fact.outside')} {naming}
            </p>
          )}
        </EmptyState>
      ),
    );
  }
  const notice = (
    <>
      {errorText !== null && (
        <div role="alert" className={cx(styles['notice'])}>
          <span>
            <b>
              {answer.isPart ? tm('failed.part', { n: count(answer.traces) }) : tm('failed.again')}
            </b>{' '}
            {errorText}
          </span>
          <Button className={cx(styles['small'])} onPress={retry}>
            {tm('retry')}
          </Button>
        </div>
      )}
      {errorText === null && !read.isOld && answer.second?.failed === true && (
        <div role="status" className={cx(styles['notice'])}>
          <span>{tm(answer.second.by === null ? 'failed.joins' : 'failed.joins.some')}</span>
          <Button className={cx(styles['small'])} onPress={retry}>
            {tm('retry')}
          </Button>
        </div>
      )}
      <Notes answer={answer} />
    </>
  );
  if (answer.data.boxes.length === 0)
    return instead(
      <>
        <EmptyState title={tm('none.title')}>
          <p>{tm('none.detail')}</p>
        </EmptyState>
        {notice}
      </>,
    );
  return (
    <Map
      answer={answer}
      next={read.next}
      onNext={read.take}
      isOld={read.isOld}
      scope={scope}
      search={search}
      by={answer.by}
      splitting={splitting}
      naming={naming}
      onQuery={onQuery}
      notice={notice}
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
