/** The map that was read: what is chosen, where the boxes stand, and all that shows them. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { tm } from '../../../i18n/messages.tracesMap';
import { usePoliteAnnouncer } from '../../../kit/announce';
import { cx } from '../../../kit/cx';
import { inTextField } from '../../../kit/inTextField';
import { useMapParams } from '../../../state/useMapParams';
import type { ContextSearch } from '../../../state/contextSearch';
import { valueWords } from '../../../traces/query/chips';
import { sameValue, type Value } from '../../../traces/query/value';
import { asked } from '../find/asks';
import type { ReadScope } from '../reads';
import { findHref, isAll } from './asks';
import { around, beside, type MapBox, type MapData } from './boxes';
import { fold, MOST_BOXES, part } from './fold';
import { Conditions, Head } from './Head';
import {
  columnsOf,
  NO_PLACES,
  orderOf,
  placesOf,
  withGone,
  type Column,
  type Places,
} from './layout';
import { MapTable } from './MapTable';
import { saidOf } from './said';
import { Side } from './Side';
import { Stage, type Chosen } from './Stage';
import type { MapAnswer } from './useMap';
import { keepView, keptView } from './view';
import { listWords, nameOf, rateWords, stateWords } from './words';
import styles from './MapPage.module.css';

/** What is drawn, and what the next one goes on from. */
interface Drawn {
  readonly answer: MapAnswer;
  /** Another one begins anew. */
  readonly of: string;
  readonly chosen: string | null;
  readonly data: MapData;
  readonly columns: readonly Column[];
  readonly places: Places;
}

function drawnOf(
  answer: MapAnswer,
  of: string,
  chosen: string | null,
  isNear: boolean,
  was: Drawn | null,
): Drawn {
  const before = was?.of === of ? was : null;
  const { data: all, second } = answer;
  const own = chosen === null ? [] : [chosen, ...beside(all.lines, chosen)];
  const singles = new Set(
    (before?.data.boxes ?? []).flatMap((b) => (b.of.length === 0 ? [b.key] : [])),
  );
  const some = isNear && chosen !== null ? part(all, around(all.lines, chosen)) : all;
  const folded = fold(some, second, own, singles);
  const isNew = before !== null && before.answer !== answer;
  // What the first one of few requests had wrong isn't kept: no column, and no box that isn't here.
  const isFirst = isNew && before.answer.isPart && !answer.isPart;
  const data = isFirst
    ? folded
    : isNew
      ? withGone(folded, before.data.boxes, MOST_BOXES, chosen)
      : { ...folded, boxes: [...folded.boxes, ...gone(before, folded)] };
  const stood = before?.places ?? NO_PLACES;
  const places = isFirst ? orderOf(data, stood) : stood;
  const columns = columnsOf(data, places, isNew);
  return { answer, of, chosen, data, columns, places: placesOf(columns, places, isNew) };
}

/** Those that were gone before stay while only what is chosen changes. */
function gone(before: Drawn | null, now: MapData): readonly MapBox[] {
  const here = new Set(now.boxes.map((b) => b.key));
  return (before?.data.boxes ?? []).filter((b) => b.gone && !here.has(b.key));
}

/** Whether the second can take the place of the first without moving a box: the lines above the map take their room from it. */
function standsAlike(a: Drawn, b: Drawn): boolean {
  const of = ({ columns, answer }: Drawn): string =>
    JSON.stringify([
      columns.map((c) => [c.tier, c.andMore, c.boxes.map((x) => x.key)]),
      answer.isCut,
      answer.warnings,
      answer.infos,
      answer.second?.failed === true,
    ]);
  return of(a) === of(b);
}

/** What can be read or pressed, on the map and beside it. */
const READ = 'button, a, input, canvas, [data-line], [role="row"]';

const EVENTS = ['pointerover', 'pointerout', 'focusin', 'focusout'] as const;

const valueOfBox = (b: MapBox | undefined): { readonly value: Value | null } | null =>
  b === undefined || b.joined !== null ? null : { value: b.value };

export function Map(p: {
  readonly answer: MapAnswer;
  /** The map of all requests, while `answer` is that of some. */
  readonly next: MapAnswer | null;
  readonly onNext: () => void;
  readonly isOld: boolean;
  readonly scope: ReadScope;
  readonly search: ContextSearch;
  readonly by: TraceAttribute;
  readonly splitting: ReactNode;
  /** The control that names what records nothing. */
  readonly naming: ReactNode;
  readonly notice: ReactNode;
  readonly onQuery: (q: string) => void;
}): JSX.Element {
  const { answer, by, scope, search } = p;
  const { asks, set } = useMapParams();
  const { data: all } = answer;
  const { text: said, announce } = usePoliteAnnouncer();
  const find = useRef<HTMLInputElement>(null);
  const side = useRef<HTMLElement>(null);
  const [isTable, setTable] = useState(false);
  const [switchIn, setSwitchIn] = useState<HTMLElement | null>(null);
  const [can3d, setCan3d] = useState(true);

  // The address has values, and two boxes may have the same one, or a box none: what was pressed is kept here.
  const [pressed, setPressed] = useState<Chosen>({ key: null, into: null });
  const [kept, setKept] = useState<Drawn | null>(null);
  // One that isn't in this answer any more can be chosen all the same: it is still on the map.
  const there =
    kept?.answer.question === answer.question
      ? [...all.boxes, ...kept.data.boxes.filter((b) => b.of.length === 0)]
      : all.boxes;
  const keyOf = (
    v: { readonly value: Value | null } | null,
    hint: string | null,
  ): string | null => {
    if (v === null) return null;
    const fits = there.filter((b) => sameValue(b.value, v.value));
    const now = fits.filter((b) => all.boxes.includes(b));
    return (
      (fits.find((b) => b.key === hint) ?? now.find((b) => b.recorded) ?? now[0] ?? fits[0])?.key ??
      null
    );
  };
  const named = keyOf(asks.focus, pressed.key);
  // A box of several isn't in the address: it is a way to get to one.
  const isJoined = asks.focus === null && pressed.key?.startsWith('+') === true;
  const key = isJoined ? pressed.key : named;
  const into = isJoined
    ? pressed.into
    : named === null
      ? null
      : (keyOf(asks.into, pressed.into) ??
        (pressed.key === named && pressed.into?.startsWith('+') === true ? pressed.into : null));
  const isNear = asks.near && all.boxes.some((b) => b.key === named);

  const of = `${answer.question} ${isNear ? named : ''}`;
  const isSame = kept !== null && kept.answer === answer && kept.of === of && kept.chosen === named;
  const drawn = useMemo(
    () => (isSame ? kept : drawnOf(answer, of, named, isNear, kept)),
    [isSame, kept, answer, of, named, isNear],
  );
  if (drawn !== kept) setKept(drawn);
  const { data: shown, columns } = drawn;
  const { next, onNext } = p;
  const alike = useMemo(
    () => next !== null && !isTable && standsAlike(drawn, drawnOf(next, of, named, isNear, drawn)),
    [next, isTable, drawn, of, named, isNear],
  );
  const room = useRef<HTMLDivElement>(null);
  const under = useRef<Element | null>(null);
  // The map of all requests comes when nothing that it would move is pointed at, or has the focus by the keys: a press leaves it, too.
  useEffect(() => {
    if (next === null) return undefined;
    const look = (): void => {
      const focused = document.activeElement?.matches(':focus-visible')
        ? document.activeElement
        : null;
      const held = [under.current?.closest(READ) ?? null, focused].filter(
        (e) => e !== null && e !== room.current && room.current?.contains(e) === true,
      );
      const isBeside = held.some((e) => side.current?.contains(e) === true);
      if (alike ? !isBeside : held.length === 0) onNext();
    };
    look();
    const later = (): void => void window.setTimeout(look, 0);
    for (const e of EVENTS) window.addEventListener(e, later);
    return () => {
      for (const e of EVENTS) window.removeEventListener(e, later);
    };
  }, [next, onNext, alike]);
  const boxes = useMemo(
    () => new globalThis.Map([...all.boxes, ...shown.boxes].map((b) => [b.key, b])),
    [all, shown],
  );
  const chosen = useMemo<Chosen>(
    () => (key !== null && boxes.has(key) ? { key, into } : { key: null, into: null }),
    [key, into, boxes],
  );
  // What stands out in the whole map is said as soon as that is known.
  const told = (p.next ?? answer).data;
  const sentence = useMemo(() => saidOf(told), [told]);

  const say = useCallback(
    (k: string): void => {
      const b = boxes.get(k);
      if (b === undefined) return;
      const nameFor = (x: string): string => {
        const o = boxes.get(x);
        return o === undefined ? '' : nameOf(o, by);
      };
      const state = stateWords(b);
      const { lines } = shown;
      announce(
        tm('say.box', {
          name: nameOf(b, by),
          rate: rateWords(b.rate),
          state: state === '' ? '' : `, ${state}`,
          by: listWords(
            lines.filter((l) => l.to === k && l.from !== k).map((l) => nameFor(l.from)),
          ),
          to: listWords(lines.filter((l) => l.from === k && l.to !== k).map((l) => nameFor(l.to))),
        }),
      );
    },
    [boxes, by, shown, announce],
  );
  const choose = (k: string | null, to: string | null): void => {
    const [a, b] = [boxes.get(k ?? ''), boxes.get(to ?? '')];
    setPressed({ key: k, into: to });
    const focus = valueOfBox(a);
    // From one to the next while one is open, Back is still what closes it.
    const replace = asks.focus !== null && focus !== null;
    if (focus !== null || asks.focus !== null)
      set(
        {
          focus,
          into: focus === null ? null : valueOfBox(b),
          ...(focus === null ? { near: false } : {}),
        },
        { replace },
      );
    if (k === null) announce(tm('say.cleared'));
    else if (to === null) say(k);
  };
  const onBox = (k: string | null): void => {
    choose(k, null);
  };
  const onLine = (from: string, to: string): void => {
    choose(from, to);
  };

  const onStands = useCallback(
    (stands: boolean): void => {
      keepView(stands);
      set({ stands }, { replace: true });
    },
    [set],
  );
  // From the menu it opens as it was left, and the address says so from then on.
  const [left] = useState(keptView);
  const stands = asks.stands ?? left;
  useEffect(() => {
    if (asks.stands === null) set({ stands: left }, { replace: true });
  }, [asks.stands, left, set]);
  // The field is beside the map while nothing is chosen: what is, is let go first.
  const wants = useRef(false);
  const onFind = (): void => {
    if (find.current !== null) find.current.focus();
    else {
      wants.current = true;
      choose(null, null);
    }
  };
  const toFind = useRef(onFind);
  useLayoutEffect(() => {
    toFind.current = onFind;
    if (!wants.current || find.current === null) return;
    wants.current = false;
    find.current.focus();
  });

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || inTextField(e.target)) return;
      if (e.key.toLowerCase() === 't' && e.shiftKey) setTable((on) => !on);
      else if (e.key === 't' && !isTable && can3d) onStands(!stands);
      else if (e.key === '/') toFind.current();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [isTable, can3d, stands, onStands]);

  const hasOutside = all.boxes.some((b) => !b.recorded);
  const nearBox = isNear && named !== null ? boxes.get(named) : undefined;
  return (
    <div className={cx(styles['page'])} data-old={p.isOld ? '' : undefined} data-map-page="">
      <Head
        answer={answer}
        next={next}
        onNext={onNext}
        said={sentence}
        all={all}
        shown={shown}
        by={answer.by}
        isOld={p.isOld}
        near={nearBox === undefined ? null : nameOf(nearBox, by)}
        findHref={findHref(scope.tenant, search, asked(asks.q), by)}
        isTable={isTable}
        onSwitch={setSwitchIn}
        splitting={p.splitting}
        naming={hasOutside ? p.naming : null}
        onWhole={() => {
          set({ near: false }, { replace: false });
        }}
        onTable={() => {
          setTable((on) => !on);
        }}
      />
      {!isAll(asks.q) && <Conditions q={asks.q} onQuery={p.onQuery} />}
      {p.notice}
      <div
        ref={room}
        className={cx(styles['body'])}
        onPointerOver={(e) => {
          under.current = e.target instanceof Element ? e.target : null;
        }}
        onPointerLeave={() => {
          under.current = null;
        }}
      >
        <Side
          scope={scope}
          search={search}
          q={asks.q}
          by={answer.by}
          all={all}
          shown={shown}
          chosen={chosen}
          missing={
            asks.focus === null || chosen.key !== null || p.isOld || answer.isPart
              ? null
              : asks.focus.value === null
                ? tm('name.unnamed')
                : valueWords(asks.focus.value)
          }
          isNear={isNear}
          findRef={find}
          ownRef={side}
          onBox={onBox}
          onLine={onLine}
          isCut={answer.isCut || answer.isPart}
          onNear={(near) => {
            set({ near }, { replace: false });
          }}
          onQuery={p.onQuery}
          naming={p.naming}
        />
        {isTable ? (
          <MapTable
            data={all}
            part={answer.isPart ? answer.traces : null}
            by={answer.by}
            chosen={chosen}
            onBox={onBox}
            onLine={onLine}
            onClose={() => {
              setTable(false);
            }}
          />
        ) : (
          <Stage
            columns={columns}
            lines={shown.lines}
            by={answer.by}
            chosen={chosen}
            onBox={onBox}
            onLine={onLine}
            onFind={onFind}
            onFacts={() => {
              side.current?.scrollIntoView({ block: 'start' });
              side.current?.querySelector('h3')?.focus({ preventScroll: true });
            }}
            say={say}
            stands={stands}
            can3d={can3d}
            onCan3d={setCan3d}
            onStands={onStands}
            switchIn={switchIn}
          />
        )}
      </div>
      <p aria-live="polite" className={cx(styles['srOnly'])}>
        {said}
      </p>
    </div>
  );
}
