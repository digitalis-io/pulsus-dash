/**
 * How each value of one attribute does (SRF-040, T23-047): what needs a look first, then the rest. A press takes one, another
 * press takes it out again. What the list is by was chosen from the data, and is changed at its head (SRF-085).
 */
import { useMemo, useState, type JSX } from 'react';
import { DialogTrigger } from 'react-aria-components';
import { attributeText, type Splits, type TraceAttribute } from '../../../api/traces';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { Icon } from '../../../kit/Icon';
import { Popover } from '../../../kit/Popover';
import row from '../../../kit/row.module.css';
import { StateEncoding } from '../../../theme/stateEncoding';
import { chipsOf } from '../../../traces/query/chips';
import { readQuery } from '../../../traces/query/read';
import { sameValue, type Value } from '../../../traces/query/value';
import { took } from '../../../traces/draw/took';
import browse from '../../explore/browse/browse.module.css';
import frame from '../../explore/browse/frame.module.css';
import { HUES } from '../../explore/browse/hues';
import { ListSection } from '../../explore/browse/ListSection';
import { useOfAll } from '../../explore/browse/useOfAll';
import { MiniLine } from '../../explore/browse/MiniLine';
import { attributeWords } from '../one/words';
import { FieldTray, type FieldGroup } from './FieldTray';
import { listOf, type ListRow } from './needsLook';
import { Failed, Slow } from './Reading';
import { nameOf, notesWords, percent, rate } from './said';
import { notesOf, type Found } from './useFind';
import { goRows } from './useRow';
import { ANY, type Uncounted } from './asks';
import styles from './FindPage.module.css';

/** More rows than a person looks through; the rest comes when it is asked for. */
const SHOWN = 60;
const DAY = 86_400_000;

export interface GroupListProps {
  readonly found: Pick<Found, 'groups' | 'groupsState' | 'before' | 'beforeIs' | 'isLong'>;
  /** Null while it isn't known yet. */
  readonly by: TraceAttribute | null;
  /** The time as it is written. */
  readonly range: string;
  readonly splits: Splits | null;
  /** Attributes that steps or where they ran have. */
  readonly fields: readonly FieldGroup[] | null;
  /** The value that is asked for; undefined: none, or several. */
  readonly chosen: Value | null | undefined;
  /** The conditions of the query that aren't asked here, in words. */
  readonly leaves: readonly string[];
  /** Why the query can't take a value; null: it can. */
  readonly whyOff: (value: Value | null) => string | null;
  readonly uncounted: Uncounted | null;
  readonly span: { readonly from: number; readonly to: number };
  /** Its menu of attributes is open. */
  readonly onMenu: (isOpen: boolean) => void;
  readonly onBy: (by: TraceAttribute) => void;
  readonly onPress: (value: Value | null) => void;
  /** Counts a long time all the same. */
  readonly onLong: () => void;
}

export function GroupList(p: GroupListProps): JSX.Element {
  const { found, by, uncounted } = p;
  const { groups, groupsState: state } = found;
  const [all, setAll] = useState(false);
  const [find, setFind] = useState('');
  const [at, setAt] = useState<string | null>(null);
  // The day before comes later and orders the rows anew: not under somebody's pointer.
  const [isOver, setOver] = useState(false);
  const [compared, setCompared] = useState({ before: found.before, is: found.beforeIs, groups });
  const isNew = compared.before !== found.before || compared.is !== found.beforeIs;
  if (compared.groups !== groups || (isNew && !(isOver && found.beforeIs === 'there')))
    setCompared({ before: found.before, is: found.beforeIs, groups });
  const { before, is: beforeIs } = compared;
  const whole = useMemo(
    () => listOf(groups?.rows ?? [], beforeIs === 'there' ? (before?.rows ?? null) : null),
    [groups, before, beforeIs],
  );
  const notes =
    groups === null
      ? ''
      : notesWords(tf('list.cut'), groups.completeness.truncated, notesOf(groups.completeness));
  const words = by === null ? '' : attributeWords(by);
  const sought = find.trim().toLowerCase();
  const [look, rest] = [whole.look, whole.rest].map((rows) =>
    sought === ''
      ? rows
      : rows.filter((r) => nameOf(r.value, words).toLowerCase().includes(sought)),
  ) as [readonly ListRow[], readonly ListRow[]];
  const n = look.length + rest.length;
  const [topRows, restRows] = all
    ? [look, rest]
    : [look.slice(0, SHOWN), rest.slice(0, Math.max(0, SHOWN - look.length))];
  const shown = [...topRows, ...restRows];
  const stop = shown.some((r) => r.key === at) ? at : (shown[0]?.key ?? null);
  // Of the time that they were counted in, which needn't be the one that is asked for by now.
  const seconds = (state.of.to - state.of.from) / 1000;
  const offs = new Map(shown.map((r) => [r.key, p.whyOff(r.value)]));
  const whyOff = [...offs.values()].find((x) => x !== null);
  const rowOf = (r: ListRow) => (
    <li key={r.key}>
      <Row
        row={r}
        whyOff={offs.get(r.key) ?? null}
        by={words}
        seconds={seconds}
        isChosen={p.chosen !== undefined && sameValue(p.chosen, r.value)}
        tab={r.key === stop ? 0 : -1}
        onPress={() => {
          p.onPress(r.value);
        }}
      />
    </li>
  );

  const keys = useMemo(
    () =>
      groups === null || groups.completeness.truncated
        ? null
        : groups.rows.flatMap((g) => (g.values[0] == null ? [] : [JSON.stringify(g.values[0])])),
    [groups],
  );
  const nValues = useOfAll({
    of: `${p.range}|${words}`,
    keys,
    isAll: groups?.asked === ANY && !state.isOld,
  });

  const title = (key: string, text: string, state?: string) => (
    <li key={key}>
      <h3
        className={cx(browse['headingName'], state)}
        data-look={state === undefined ? undefined : ''}
      >
        {text}
      </h3>
    </li>
  );
  const lookWords =
    look.length === 1 ? tf('list.look.one') : tf('list.look', { n: count(look.length) });
  const restWords =
    beforeIs === 'there' ? tf('list.usual') : tf(look.length > 0 ? 'list.others' : 'list.all');

  return (
    <ListSection
      isFirst
      isTitleCut
      hue={HUES.label}
      title={<ByMenu {...p} words={words} />}
      count={uncounted === null && !found.isLong ? nValues : null}
      aria-label={by === null ? tf('by.title') : tf('list.name', { by: words })}
      data-old={state.isOld ? '' : undefined}
      data-groups=""
      actions={
        groups !== null &&
        uncounted === null && (
          <Counted query={groups.query} asked={groups.asked} leaves={p.leaves} />
        )
      }
      search={{
        value: find,
        onChange: setFind,
        label: tf('list.find'),
        hint: tf('list.find'),
        count: sought === '' ? null : n,
        onDown: () => {
          document.querySelector<HTMLElement>('[data-groups] [data-row][tabindex="0"]')?.focus();
        },
      }}
    >
      {uncounted !== null ? (
        <p className={cx(styles['reading'])}>{tf(`no.${uncounted}`)}</p>
      ) : found.isLong ? (
        <div className={cx(styles['trouble'])}>
          <p>{tf('list.long', { days: Math.round((p.span.to - p.span.from) / DAY) })}</p>
          <Button className={cx(styles['small'])} onPress={p.onLong}>
            {tf('list.count')}
          </Button>
        </div>
      ) : (
        <>
          {state.error !== null && <Failed words={tf('list.failed')} state={state} />}
          {groups === null ? (
            state.isReading && <Slow words={tf('list.reading')} />
          ) : n === 0 ? (
            <p className={cx(styles['reading'])}>
              {tf(sought === '' ? 'list.none' : 'list.notFound')}
            </p>
          ) : (
            // The keys are those of its buttons.
            // eslint-disable-next-line jsx-a11y/no-static-element-interactions
            <div
              className={cx(frame['listBody'], styles['groupRows'])}
              onPointerEnter={() => {
                setOver(true);
              }}
              onPointerLeave={() => {
                setOver(false);
              }}
              data-scroll-fade=""
              onKeyDown={goRows}
              onFocus={(e) => {
                setAt(e.target.dataset['row'] ?? null);
              }}
            >
              {whyOff !== undefined && <small>{whyOff}</small>}
              {/* One list, so that a row that moves keeps the focus. */}
              <ul>
                {[
                  ...(look.length > 0 ? [title(' look', lookWords, stateOf(look[0]))] : []),
                  ...topRows.map(rowOf),
                  ...(restRows.length > 0 ? [title(' rest', restWords)] : []),
                  ...restRows.map(rowOf),
                ]}
              </ul>
              {n > shown.length && (
                <Button
                  variant="ghost"
                  className={cx(styles['small'])}
                  onPress={() => {
                    setAll(true);
                  }}
                >
                  {tf('list.more', { n: count(n) })}
                </Button>
              )}
              {notes !== '' && <small>{notes}</small>}
              {beforeIs === 'reading' && <small>{tf('list.comparing')}</small>}
              {beforeIs === 'none' && <small>{tf('list.noBefore')}</small>}
              {beforeIs === 'there' && before?.completeness.truncated === true && (
                <small>{tf('list.beforeCut')}</small>
              )}
              {beforeIs === 'failed' && <small>{tf('list.beforeFailed')}</small>}
            </div>
          )}
        </>
      )}
    </ListSection>
  );
}

/** Which steps the numbers are of, and which conditions aren't asked of them, behind a button for the hand and the keys. */
function Counted({
  query,
  asked,
  leaves,
}: {
  readonly query: string;
  readonly asked: string;
  readonly leaves: readonly string[];
}): JSX.Element {
  const conditions = chipsOf(readQuery(asked)).steps.flatMap((s) => s.map((c) => c.words));
  const what = tf(query === asked ? 'list.ofSteps' : 'list.ofAnswers');
  const said =
    conditions.length === 0 ? what : tf('list.with', { what, conditions: conditions.join(', ') });
  return (
    <DialogTrigger>
      <Button
        variant="ghost"
        className={cx(styles['icon'])}
        aria-label={tf('list.about')}
        data-about=""
      >
        <Icon name="info" />
      </Button>
      <Popover placement="bottom end">
        <Dialog aria-label={tf('list.about')} className={cx(styles['aboutBox'])}>
          <p>{said}.</p>
          {leaves.length > 0 && (
            <>
              <p>{tf('list.leaves', { conditions: leaves.join(', ') })}</p>
              <p>{tf('list.leaves.why')}</p>
            </>
          )}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

function ByMenu({
  by,
  words,
  splits,
  fields,
  onMenu,
  onBy,
}: GroupListProps & { readonly words: string }): JSX.Element | null {
  const [isOpen, setOpen] = useState(false);
  if (by === null) return null;
  const about =
    splits === null
      ? ''
      : notesWords(tf('by.cut'), splits.completeness.truncated, notesOf(splits.completeness));
  const best = (splits?.items ?? []).map((i) => ({
    field: i.attribute,
    note: tf('by.values', { n: count(i.values) }),
  }));
  const known = new Set(best.map((b) => attributeText(b.field)));
  const groups: FieldGroup[] = [
    ...(best.length === 0 ? [] : [{ title: tf('group.best'), fields: best }]),
    ...(fields ?? []).map((g) => ({
      ...g,
      fields: g.fields.filter((f) => !known.has(attributeText(f.field as TraceAttribute))),
    })),
  ];
  return (
    <DialogTrigger
      isOpen={isOpen}
      onOpenChange={(to) => {
        setOpen(to);
        onMenu(to);
      }}
    >
      <Button
        variant="ghost"
        className={cx(styles['by'])}
        aria-label={tf('by.label', { by: words })}
        data-by=""
      >
        <b title={words}>{words}</b>
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom start">
        <Dialog aria-label={tf('by.title')} className={cx(styles['byBox'])}>
          <FieldTray
            groups={groups}
            isReading={fields === null}
            chosen={by}
            onChoose={(f) => {
              setOpen(false);
              onMenu(false);
              onBy(f as TraceAttribute);
            }}
          />
          {about !== '' && <p className={cx(styles['said'])}>{about}</p>}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

/** The state that a row is lit with. */
const stateOf = (r: ListRow | undefined): string | undefined =>
  r === undefined || r.why === null
    ? undefined
    : StateEncoding[r.why === 'failed' ? 'failing' : 'degraded'].className;

function Row(p: {
  readonly row: ListRow;
  readonly by: string;
  readonly seconds: number;
  readonly whyOff: string | null;
  readonly isChosen: boolean;
  readonly tab: 0 | -1;
  readonly onPress: () => void;
}): JSX.Element {
  const { row: r } = p;
  const name = nameOf(r.value, p.by);
  const often = rate(r.count, p.seconds);
  const failed = r.failed > 0 ? tf('row.failed', { n: percent(r.failed) }) : '';
  const long = r.p95 === null ? '' : tf('row.p95', { ns: took(r.p95) });
  const times =
    r.times === null
      ? ''
      : r.isUsual
        ? tf('row.usual')
        : tf('row.times', { n: r.times >= 10 ? count(Math.round(r.times)) : r.times.toFixed(1) });
  return (
    <button
      type="button"
      className={cx(browse['row'], styles['group'], stateOf(r), r.why !== null && row['lit'])}
      data-state={p.isChosen ? 'on' : undefined}
      data-look={r.why === null ? undefined : ''}
      data-row={r.key}
      tabIndex={p.tab}
      aria-pressed={p.isChosen}
      aria-disabled={p.whyOff === null ? undefined : true}
      title={`${p.whyOff ?? tf(p.isChosen ? 'row.release' : 'row.press', { name })}. ${long}`}
      onClick={p.whyOff === null ? p.onPress : undefined}
    >
      <b className={cx(browse['name'])}>{name}</b>
      <span className={cx(styles['spark'])} aria-hidden="true">
        <MiniLine points={r.line} isCalm filled />
      </span>
      <span className={cx(styles['num'])}>
        {r.p95 === null ? '' : <span aria-hidden="true">{took(r.p95)}</span>}
        <span className={cx(styles['srOnly'])}>{long}</span>
      </span>
      <small>
        {often}
        {failed !== '' && (
          <>
            {', '}
            <span
              className={cx(
                r.why === 'failed' && cx(styles['bad'], StateEncoding.failing.className),
              )}
            >
              {failed}
            </span>
          </>
        )}
      </small>
      <small
        className={cx(
          styles['num'],
          r.isSlow && cx(styles['bad'], StateEncoding.degraded.className),
        )}
      >
        {times}
      </small>
    </button>
  );
}
