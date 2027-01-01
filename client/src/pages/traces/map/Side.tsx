/**
 * Beside the map (SRF-087): all that is on it, what needs a look first and with a search; or what is known of the box or the line that
 * is chosen: its numbers, who calls it, whom it calls, and the ways to its traces and logs. It is always there, so that a
 * press moves nothing.
 */
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { Focusable } from 'react-aria-components';
import { Link } from 'react-router';
import type { TraceAttribute } from '../../../api/traces';
import { findNames, marked } from '../../../explore/prom/names';
import { count, tm, type MapMessageId } from '../../../i18n/messages.tracesMap';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Tooltip } from '../../../kit/Tooltip';
import type { ContextSearch } from '../../../state/contextSearch';
import { StateEncoding } from '../../../theme/stateEncoding';
import { took } from '../../../traces/draw/took';
import { Marked } from '../../explore/browse/TrayRow';
import { LEAST } from '../needs';
import type { ReadScope } from '../reads';
import { conditionOf, findHref, onlyThrough, through, throughBoth } from './asks';
import {
  byNeed,
  byRate,
  isBad,
  isHinted,
  isMaybe,
  usualRate,
  worstOf,
  type MapBox,
  type MapData,
  type MapLine,
  type Trouble,
} from './boxes';
import { MAYBE, type Chosen } from './Stage';
import { useBoxLogs } from './useBoxLogs';
import { nameOf, percent, rateWords, stateWords, subWords, waitWords } from './words';
import styles from './MapPage.module.css';

/** Rows that stand there at once. */
const SHOWN = 80;

export interface SideProps {
  readonly scope: ReadScope;
  readonly search: ContextSearch;
  /** The query as the address has it. */
  readonly q: string;
  readonly by: TraceAttribute;
  /** All there is, and what is drawn of it. */
  readonly all: MapData;
  readonly shown: MapData;
  readonly chosen: Chosen;
  /** Of the address, where nothing on the map is so. */
  readonly missing: string | null;
  readonly isNear: boolean;
  /** Not all calls are in the answer. */
  readonly isCut: boolean;
  readonly findRef: RefObject<HTMLInputElement | null>;
  readonly ownRef: RefObject<HTMLElement | null>;
  readonly onBox: (key: string | null) => void;
  readonly onLine: (from: string, to: string) => void;
  readonly onNear: (on: boolean) => void;
  readonly onQuery: (q: string) => void;
  /** The control that names what records nothing. */
  readonly naming: ReactNode;
}

/**
 * A press beside the map takes away what was pressed: the keys, and who has the page read, go on at what came for it, and back again.
 * `left`: what was chosen when somebody pressed there.
 */
function useFocusAfter(
  left: Chosen | null,
  { chosen, ownRef, findRef }: Pick<SideProps, 'chosen' | 'ownRef' | 'findRef'>,
): void {
  const before = useRef(chosen);
  useLayoutEffect(() => {
    const was = before.current;
    before.current = chosen;
    if (was === chosen || was !== left) return;
    const row =
      was.key === null
        ? null
        : ownRef.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(was.key)}"]`);
    const to =
      chosen.key === null
        ? (row ?? findRef.current)
        : ownRef.current?.querySelector<HTMLElement>('h3');
    to?.focus();
  }, [chosen, left, ownRef, findRef]);
}

export function Side(p: SideProps): JSX.Element {
  const { all, shown, chosen, ownRef } = p;
  const at = useMemo(
    () => new Map([...all.boxes, ...shown.boxes].map((b) => [b.key, b])),
    [all, shown],
  );
  const box = chosen.key === null ? undefined : at.get(chosen.key);
  const into = chosen.into === null ? undefined : at.get(chosen.into);
  const lineOf = (of: MapData): MapLine | undefined =>
    of.lines.find((l) => l.from === chosen.key && l.to === chosen.into);
  const line = lineOf(shown) ?? lineOf(all);
  const [left, setLeft] = useState<Chosen | null>(null);
  useFocusAfter(left, p);
  const q: SideProps = {
    ...p,
    onBox: (key) => {
      setLeft(chosen);
      p.onBox(key);
    },
    onLine: (from, to) => {
      setLeft(chosen);
      p.onLine(from, to);
    },
  };
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Esc is that of the button above
    <aside
      ref={ownRef}
      className={cx(styles['card'], styles['side'])}
      aria-label={tm('side.title')}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented || box === undefined) return;
        e.preventDefault();
        q.onBox(null);
      }}
    >
      {box === undefined ? (
        <List {...q} />
      ) : line !== undefined && into !== undefined ? (
        <LineFacts key={`${box.key}\n${into.key}`} {...q} line={line} a={box} b={into} />
      ) : (
        <BoxFacts key={box.key} {...q} box={box} at={at} />
      )}
    </aside>
  );
}

function Mark({ box: b }: { readonly box: MapBox }): JSX.Element {
  const state = isIll(b) ? 'failing' : b.look === 'slow' ? 'degraded' : null;
  return state === null ? (
    <i
      className={cx(styles['mark'])}
      data-outside={b.recorded ? undefined : ''}
      aria-hidden="true"
    />
  ) : (
    <i
      className={cx(styles['mark'], StateEncoding[state].className)}
      data-state={isHinted(b) ? 'few' : ''}
      aria-hidden="true"
    >
      {isMaybe(b) ? MAYBE : StateEncoding[state].glyph}
    </i>
  );
}

function Row(p: {
  readonly box: MapBox;
  readonly name: string;
  readonly words?: string;
  readonly note: string;
  readonly isBad: boolean;
  readonly onPress: () => void;
}): JSX.Element {
  return (
    <li>
      <button type="button" className={cx(styles['row'])} data-row={p.box.key} onClick={p.onPress}>
        <Mark box={p.box} />
        <b title={p.name}>
          {p.words === undefined ? p.name : <Marked pieces={marked(p.name, p.words)} />}
        </b>
        <small
          className={cx(p.isBad && StateEncoding.failing.className)}
          data-bad={p.isBad ? '' : undefined}
        >
          {p.note}
        </small>
      </button>
    </li>
  );
}

const isIll = (b: MapBox): boolean => b.look === 'failed' || b.look === 'untold' || isHinted(b);

/** The parts of the list, each box in one of them: that of what weighs most. */
const PARTS: readonly (readonly [Trouble, MapMessageId])[] = [
  ['failed', 'side.look'],
  ['seen', 'side.seen'],
  ['few', 'side.few'],
  ['maybe', 'side.maybe'],
];
export const partOf = (b: MapBox): Trouble | null => (b.look !== null ? 'failed' : worstOf(b));

/** The first of many rows, and the others at a press. */
function Rows({
  title,
  of,
}: {
  readonly title: string;
  readonly of: readonly JSX.Element[];
}): JSX.Element | null {
  const [whole, setWhole] = useState(false);
  if (of.length === 0) return null;
  return (
    <section>
      <h3>{title}</h3>
      <ul>{whole ? of : of.slice(0, SHOWN)}</ul>
      {!whole && of.length > SHOWN && (
        <Button
          variant="ghost"
          className={cx(styles['small'])}
          onPress={() => {
            setWhole(true);
          }}
        >
          {tm('side.more', { n: count(of.length) })}
        </Button>
      )}
    </section>
  );
}

function List(p: SideProps): JSX.Element {
  const { all, by, missing, findRef } = p;
  const [words, setWords] = useState('');
  const named = useMemo(
    () =>
      all.boxes
        .filter((b) => !b.gone)
        .sort((a, b) => byNeed(a, b) || byRate(a, b))
        .map((box) => ({ box, name: nameOf(box, by) })),
    [all, by],
  );
  const found = useMemo(() => findNames(named, words), [named, words]);
  const isSearch = words.trim() !== '';
  const row = ({ box, name }: (typeof named)[number]): JSX.Element => (
    <Row
      key={box.key}
      box={box}
      name={name}
      words={words}
      note={subWords(box)}
      isBad={isIll(box)}
      onPress={() => {
        p.onBox(box.key);
      }}
    />
  );
  const part = (id: MapMessageId, of: readonly (typeof named)[number][]): JSX.Element => (
    <Rows key={id} title={tm(id, { n: count(of.length) })} of={of.map(row)} />
  );
  const rest = isSearch ? found : found.filter((x) => partOf(x.box) === null);
  const [first] = found;
  return (
    <>
      <input
        ref={findRef}
        type="text"
        className={cx(styles['find'])}
        aria-label={tm('side.find')}
        placeholder={tm('side.find')}
        value={words}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setWords(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape' && words !== '') setWords('');
          else if (e.key === 'Enter' && isSearch && first !== undefined) p.onBox(first.box.key);
          else return;
          e.preventDefault();
        }}
      />
      {missing !== null && (
        <p role="status" className={cx(styles['note'])}>
          {tm('side.missing', { who: missing })}
        </p>
      )}
      <div className={cx(styles['rows'])} data-scroll-fade="">
        {!isSearch &&
          PARTS.map(([t, id]) =>
            part(
              id,
              found.filter((x) => partOf(x.box) === t),
            ),
          )}
        {part(
          isSearch ? 'side.found' : rest.length < found.length ? 'side.others' : 'side.all',
          rest,
        )}
        {found.length === 0 && <p className={cx(styles['note'])}>{tm('side.none')}</p>}
      </div>
    </>
  );
}

function Back({ onBox }: Pick<SideProps, 'onBox'>): JSX.Element {
  return (
    <Button
      variant="ghost"
      className={cx(styles['small'], styles['back'])}
      onPress={() => {
        onBox(null);
      }}
    >
      <Icon name="chevron-right" className={cx(styles['smallIcon'])} />
      {tm('side.back')}
    </Button>
  );
}

function Title({ box: b, name }: { readonly box: MapBox; readonly name: string }): JSX.Element {
  const state = stateWords(b);
  return (
    <header className={cx(styles['title'])}>
      <Mark box={b} />
      <h3 tabIndex={-1}>{name}</h3>
      {state !== '' && (
        <span
          className={cx(
            styles['state'],
            (isIll(b) || b.look === 'slow') &&
              StateEncoding[isIll(b) ? 'failing' : 'degraded'].className,
          )}
        >
          {state}
        </span>
      )}
    </header>
  );
}

/** The numbers of now beside those of the day before. */
function Numbers(p: { readonly box: MapBox; readonly name: string }): JSX.Element {
  const { box: b, name } = p;
  const { usual } = b;
  const before = usualRate(b);
  const often = before === null ? null : rateWords(before);
  const rows: (readonly [string, string, string | null])[] = [
    [tm('facts.calls'), rateWords(b.rate), often],
    [tm('facts.failed'), `${percent(b.failed)} %`, usual && `${percent(usual.failed)} %`],
    ...(b.p95 === null
      ? []
      : [
          [
            tm('facts.p95'),
            took(b.p95),
            usual === null || usual.p95 === null ? null : took(usual.p95),
          ] as const,
        ]),
  ];
  return (
    <table className={cx(styles['numbers'])} aria-label={tm('facts.caption', { who: name })}>
      {usual !== null && (
        <thead>
          <tr>
            <td />
            <th scope="col">{tm('facts.now')}</th>
            <th scope="col">{tm('facts.usual')}</th>
          </tr>
        </thead>
      )}
      <tbody>
        {rows.map(([what, now, was]) => (
          <tr key={what}>
            <th scope="row">{what}</th>
            <td>{now}</td>
            {usual !== null && <td>{was ?? ''}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Go({ href, children }: { readonly href: string; readonly children: string }): JSX.Element {
  return (
    <Link to={href} className={cx(styles['go'])}>
      {children}
    </Link>
  );
}

/** One that can't be done now stays reachable, so that its reason can be read. */
function NoWay({
  why,
  children,
}: {
  readonly why: string;
  readonly children: string;
}): JSX.Element {
  return (
    <Tooltip label={why} placement="bottom end" wide>
      <Focusable>
        <span
          role="button"
          tabIndex={0}
          aria-disabled="true"
          aria-label={`${children}. ${why}`}
          className={cx(styles['go'], styles['off'])}
        >
          {children}
        </span>
      </Focusable>
    </Tooltip>
  );
}

/** Of two steps of a request calls can't be counted, so the map can't always be of fewer. */
function Only({
  to,
  onQuery,
}: {
  readonly to: ReturnType<typeof onlyThrough>;
  readonly onQuery: (q: string) => void;
}): JSX.Element {
  if ('why' in to) return <NoWay why={tm(`act.only.${to.why}`)}>{tm('act.only')}</NoWay>;
  return (
    <Button
      variant="ghost"
      className={cx(styles['go'])}
      onPress={() => {
        onQuery(to.q);
      }}
    >
      {tm('act.only')}
    </Button>
  );
}

const untoldWords = (u: NonNullable<MapBox['untold']>): string =>
  u.count === 1
    ? tm('facts.untold.one')
    : tm('facts.untold', { n: count(u.count), failed: percent(u.failed) });

function aboutWords(b: MapBox): readonly string[] {
  if (b.gone) return [tm('facts.gone')];
  const n = count(b.count);
  // Calls of the sample and all there were can't be told as one number.
  const isMixed = b.of.some((x) => x.sampled) && b.of.some((x) => !x.sampled);
  return [
    ...(b.of.length > 0
      ? [tm('facts.joined')]
      : b.recorded
        ? []
        : [tm(b.value === null ? 'facts.unnamed' : 'facts.outside')]),
    ...(b.tier === null && b.of.length === 0 ? [tm('facts.uncalled')] : []),
    ...(b.seen === null
      ? []
      : [
          tm('facts.seen', { n: percent(b.seen.share), own: percent(b.failed) }),
          ...(b.seen.count < LEAST ? [tm('facts.seen.few', { n: count(b.seen.count) })] : []),
        ]),
    ...(b.untold === null ? [] : [untoldWords(b.untold)]),
    ...(isMixed
      ? []
      : [
          b.few && b.of.length === 0
            ? tm('facts.few', { n })
            : tm(b.sampled || !b.recorded ? 'facts.sampled' : 'facts.counted', { n }),
        ]),
  ];
}

function BoxFacts(
  p: SideProps & { readonly box: MapBox; readonly at: ReadonlyMap<string, MapBox> },
): JSX.Element {
  const { box: b, by, q, scope, search, at } = p;
  const name = nameOf(b, by);
  const logs = useBoxLogs(scope, search, by, b);
  const condition = conditionOf(b, by);
  // Of a box by itself all its calls are told, whatever those beside it are joined in.
  const { lines } = b.joined === null ? p.all : p.shown;
  const most = (x: MapLine, y: MapLine): number => y.count - x.count;
  const callers = lines.filter((l) => l.to === b.key && l.from !== b.key).sort(most);
  const called = lines.filter((l) => l.from === b.key).sort(most);
  const row = (l: MapLine, other: string): JSX.Element | null => {
    const o = at.get(other);
    if (o === undefined) return null;
    const waits = waitWords(l);
    const failed = l.failed > 0 ? tm('box.failed', { n: percent(l.failed) }) : '';
    return (
      <Row
        key={other}
        box={o}
        name={other === b.key ? tm('facts.itself') : nameOf(o, by)}
        note={[rateWords(l.rate), failed, waits].filter((x) => x !== '').join(', ')}
        isBad={isBad(l)}
        onPress={() => {
          p.onLine(l.from, l.to);
        }}
      />
    );
  };
  return (
    <>
      <Back onBox={p.onBox} />
      <div className={cx(styles['rows'], styles['facts'])} data-scroll-fade="">
        <Title box={b} name={name} />
        {!b.gone && <Numbers box={b} name={name} />}
        {aboutWords(b).map((x) => (
          <p key={x} className={cx(styles['note'])}>
            {x}
          </p>
        ))}
        {!b.recorded && b.of.length === 0 && p.naming}
        <div className={cx(styles['acts'])}>
          {condition !== null && !b.gone && (
            <Go href={findHref(scope.tenant, search, through(q, condition, false), by)}>
              {tm('act.traces')}
            </Go>
          )}
          {condition !== null && b.failed > 0 && (
            <Go href={findHref(scope.tenant, search, through(q, condition, true), by)}>
              {tm('act.failed')}
            </Go>
          )}
          {logs !== null &&
            ('href' in logs ? (
              <Go href={logs.href}>{tm('act.logs')}</Go>
            ) : (
              <NoWay why={logs.why}>{tm('act.logs')}</NoWay>
            ))}
          {b.of.length === 0 && !b.gone && (
            <Button
              variant="ghost"
              className={cx(styles['go'])}
              onPress={() => {
                p.onNear(!p.isNear);
              }}
            >
              {tm(p.isNear ? 'act.far' : 'act.near')}
            </Button>
          )}
          {condition !== null && !b.gone && (
            <Only to={onlyThrough(q, condition)} onQuery={p.onQuery} />
          )}
        </div>
        <Rows
          title={tm('facts.members')}
          of={b.of.map((m) => (
            <Row
              key={m.key}
              box={m}
              name={nameOf(m, by)}
              note={subWords(m)}
              isBad={isIll(m)}
              onPress={() => {
                p.onBox(m.key);
              }}
            />
          ))}
        />
        {!b.gone && (
          <>
            <section>
              <h3>{tm('facts.by')}</h3>
              <ul>{callers.map((l) => row(l, l.from))}</ul>
              {callers.length === 0 && (
                <p className={cx(styles['note'])}>
                  {tm(
                    b.tier === null
                      ? 'col.none'
                      : b.tier === 0 && !p.isCut
                        ? 'facts.by.none'
                        : 'facts.by.unsure',
                  )}
                </p>
              )}
            </section>
            <section>
              <h3>{tm('facts.to')}</h3>
              <ul>{called.map((l) => row(l, l.to))}</ul>
              {called.length === 0 && <p className={cx(styles['note'])}>{tm('facts.to.none')}</p>}
            </section>
          </>
        )}
      </div>
    </>
  );
}

const waited = (l: MapLine): string =>
  l.waited === null
    ? tm('line.unknown')
    : l.waited === 0
      ? tm('line.sent')
      : l.waited > 0.995
        ? tm('line.waited')
        : tm('line.some', { n: percent(l.waited) });

function LineFacts(
  p: SideProps & { readonly line: MapLine; readonly a: MapBox; readonly b: MapBox },
): JSX.Element {
  const { line: l, a, b, by, q, scope, search } = p;
  const [from, to] = [nameOf(a, by), nameOf(b, by)];
  const [one, other] = [conditionOf(a, by), conditionOf(b, by)];
  const isItself = a === b;
  const bad = isBad(l);
  const go = (x: MapBox, name: string): JSX.Element => (
    <Row
      box={x}
      name={name}
      note={subWords(x)}
      isBad={isIll(x)}
      onPress={() => {
        p.onBox(x.key);
      }}
    />
  );
  return (
    <>
      <Back onBox={p.onBox} />
      <div className={cx(styles['rows'], styles['facts'])} data-scroll-fade="">
        <header className={cx(styles['title'])}>
          <h3 tabIndex={-1}>
            {isItself ? tm('line.itself', { a: from }) : tm('line.title', { a: from, b: to })}
          </h3>
        </header>
        <table className={cx(styles['numbers'])} aria-label={tm('line.title', { a: from, b: to })}>
          <tbody>
            <tr>
              <th scope="row">{tm('facts.calls')}</th>
              <td>{rateWords(l.rate)}</td>
            </tr>
            <tr className={cx(bad && StateEncoding.failing.className)}>
              <th scope="row">{tm('facts.failed')}</th>
              <td data-bad={bad ? '' : undefined}>{percent(l.failed)} %</td>
            </tr>
          </tbody>
        </table>
        <p className={cx(styles['note'])}>{waited(l)}</p>
        <p className={cx(styles['note'])}>{tm('line.count', { n: count(l.count) })}</p>
        {one !== null && other !== null && !isItself && (
          <div className={cx(styles['acts'])}>
            <Go href={findHref(scope.tenant, search, throughBoth(q, one, other), by)}>
              {tm('act.calls')}
            </Go>
          </div>
        )}
        <section>
          <h3>{tm('facts.by')}</h3>
          <ul>{go(a, from)}</ul>
        </section>
        {!isItself && (
          <section>
            <h3>{tm('facts.to')}</h3>
            <ul>{go(b, to)}</ul>
          </section>
        )}
      </div>
    </>
  );
}
