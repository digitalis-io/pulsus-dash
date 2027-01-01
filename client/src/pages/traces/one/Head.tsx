/** Above the lanes: the sentence, the facts with what splits the trace, and what stands out. */
import { useMemo, useState, type JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { formatMoment, formatTime } from '../../../i18n/format';
import { count, to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';
import { useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import type { ShownRows } from '../../../traces/draw/rows';
import { hueOf } from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import {
  FAILED,
  FLAG,
  type Found,
  type TraceColumns,
  type TraceFacts,
  type TraceSplit,
} from '../../../traces/read/protocol';
import type { TraceRead } from '../../../traces/read/store';
import { ShareButton } from '../../alerts/history/ShareButton';
import type { Counts } from './lanesView';
import { startMs, type Before } from './useBefore';
import { splitText } from './liked';
import { attributeWords, findWords, isPart, legendOf, sentenceWords, stepName } from './words';
import { hue } from './hue';
import styles from './OnePage.module.css';

/** Findings that stand there; the rest is behind a press. */
const SHOWN = 3;
/** What every trace can be shown by. */
const STEP_NAME = { intrinsic: 'name' } as const;

interface HeadProps {
  readonly read: TraceRead;
  readonly cols: TraceColumns;
  readonly facts: TraceFacts;
  readonly before: Before;
  readonly counts: Counts;
  /** Null: lanes, or the table. */
  readonly shown: ShownRows | null;
  readonly onSplit: (by: TraceSplit) => void;
  /** To a step of a finding. */
  readonly onGo: (i: number) => void;
  /** Reads the trace again: one that still runs has grown. */
  readonly onAgain: () => void;
}

export function Head(p: HeadProps): JSX.Element {
  const said = sentenceWords(p);
  return (
    <>
      <div className={cx(styles['head'])}>
        <div className={cx(styles['said'])}>
          <h2>
            {said.i >= 0 && (
              <span
                className={cx(styles['swatch'], hue(hueOf(p.facts, said.i)))}
                aria-hidden="true"
              />
            )}
            {said.text}
          </h2>
          <Facts {...p} />
        </div>
        <div className={cx(styles['hint'])}>
          <span>
            {to(p.facts.rows === null ? 'hint' : 'hint.rows')} &nbsp;<kbd>←</kbd> <kbd>→</kbd>{' '}
            {to('hint.keys')}
          </span>
          <ShareButton label={to('link')} url={() => globalThis.location.href} />
        </div>
      </div>
      <Finds {...p} />
      <Colours {...p} />
    </>
  );
}

function Facts({
  read,
  cols,
  facts,
  before,
  counts,
  shown,
  onSplit,
  onAgain,
}: HeadProps): JSX.Element {
  const { timeZone, anchorMs } = useTimeContext();
  const at = startMs(cols);
  const today = formatMoment(at, anchorMs, timeZone);
  // Of another day the day stands before the time.
  const time =
    today.length > 5
      ? `${today.slice(0, -5)}${formatTime(at, timeZone)}`
      : formatTime(at, timeZone);
  const usual = before.usual(0);
  const steps = cols.n - (cols.madeUp ? 1 : 0);
  const failed = cols.status[0] === FAILED;
  const why = read.details.get(0);
  const message = typeof why === 'object' ? why.message : '';
  const runs = cols.flags.some((f) => (f & FLAG.running) !== 0);
  const [form, words] =
    cols.cut !== null
      ? (['fact.cut', { n: count(steps), all: count(cols.total) }] as const)
      : cols.total > steps
        ? (['fact.some', { n: count(steps), all: count(cols.total) }] as const)
        : ([steps === 1 ? 'fact.steps.one' : 'fact.steps', { n: count(steps) }] as const);
  // The control stands where the number of lanes is, or what the rows are.
  const id = facts.rows === null ? form : (`${form}.rows` as const);
  const [front = '', back = ''] = to(id, words).split('{lanes}');
  return (
    <div className={cx(styles['facts'])}>
      {isPart({ cols }) && <span>{to('fact.part')}</span>}
      <span>
        <b>{stepName({ cols }, 0)}</b> {to('fact.at', { time })}
      </span>
      {usual !== null && (
        <span>
          {to('fact.usual')} <b>{took(usual)}</b>
        </span>
      )}
      <span className={cx(styles['steps'])}>
        {front}
        <SplitMenu read={read} facts={facts} onSplit={onSplit} />
        {back}
      </span>
      {failed ? (
        <span className={cx(styles['bad'], StateEncoding.failing.className)}>
          {message === '' ? to('fact.failed') : to('fact.failed.why', { why: message })}
        </span>
      ) : runs ? (
        <span>{to('fact.running', { ns: took(cols.length) })}</span>
      ) : cols.madeUp || cols.cut !== null || isPart({ cols }) ? null : (
        <span>{to('fact.ok')}</span>
      )}
      {runs && (
        <span>
          {/* While it reads it stays, off, with the focus. */}
          <Button
            variant="ghost"
            className={cx(styles['split'])}
            isPending={read.phase === 'reading'}
            onPress={onAgain}
          >
            {to(read.phase === 'reading' ? 'step.loading' : 'again')}
          </Button>
        </span>
      )}
      {before.live !== null && (
        <span>{to('fact.live', { text: before.live.text, when: before.live.when })}</span>
      )}
      {shown !== null && shown.folds > 0 && (
        <span>
          {to(shown.folds === 1 ? 'fact.folded.one' : 'fact.folded', {
            n: count(shown.folded),
            rows: count(shown.folds),
          })}
        </span>
      )}
      {counts.heaped > 0 && <span>{to('fact.heaped', { n: count(counts.heaped) })}</span>}
      {counts.joined > 0 && (
        <span>
          {to(counts.joined === 1 ? 'fact.joined.one' : 'fact.joined', { n: count(counts.joined) })}
        </span>
      )}
      {/* Each says itself what is missing, or what was odd. */}
      {read.lost.length > 0 && <span>{read.lost.join('; ')}</span>}
    </div>
  );
}

/** What the colours of the rows say. */
function Colours({ cols, facts }: HeadProps): JSX.Element | null {
  const legend = useMemo(() => legendOf({ cols, facts }), [cols, facts]);
  if (legend === null) return null;
  return (
    <div className={cx(styles['legend'])}>
      <span aria-hidden="true">{legend.title}</span>
      <ul aria-label={legend.title}>
        {legend.of.map((x) => (
          <li key={x.hue}>
            <i className={cx(styles['swatch'], hue(x.hue))} aria-hidden="true" />
            {x.name}
          </li>
        ))}
        {legend.more > 0 && <li>{to('lane.more', { n: count(legend.more) })}</li>}
      </ul>
    </div>
  );
}

/** "8 service.name ▾": how many lanes, of what, and another choice. */
function SplitMenu(p: {
  readonly read: TraceRead;
  readonly facts: TraceFacts;
  readonly onSplit: (by: TraceSplit) => void;
}): JSX.Element {
  const { facts, read } = p;
  const { rows } = facts;
  const last = facts.lanes.at(-1);
  const n = facts.lanes.length - 1 + Math.max(1, last?.more ?? 0);
  const by = splitText(facts.by);
  const now = rows === null ? by : splitText('rows');
  const own = read.splits.map((s) => ({ by: s.by, values: s.values }));
  const all: { by: TraceSplit; values: number | null }[] = own.some((s) => splitText(s.by) === by)
    ? [...own]
    : by === splitText(STEP_NAME)
      ? [...own]
      : [{ by: facts.by, values: n }, ...own];
  all.push({ by: STEP_NAME, values: null }, { by: 'rows', values: null });
  const words = (of: TraceSplit): string => (of === 'rows' ? to('split.rows') : attributeWords(of));
  return (
    <MenuTrigger>
      <Button
        variant="ghost"
        className={cx(styles['split'])}
        aria-label={
          rows === null
            ? to('split.name', { by: attributeWords(facts.by), n: count(n) })
            : to('split.rows.name')
        }
        data-trace-split=""
      >
        {rows === null ? (
          <>
            {count(n)} <b>{attributeWords(facts.by)}</b>
          </>
        ) : (
          <b>{to('split.rows')}</b>
        )}
        <Icon name="chevron-down" className={cx(styles['smallIcon'])} />
      </Button>
      <Popover placement="bottom start">
        <Menu
          aria-label={to(rows === null ? 'split.title' : 'split.rows.title')}
          selectionMode="single"
          selectedKeys={[now]}
          onAction={(key) => {
            const to = all.find((x) => splitText(x.by) === key);
            if (to !== undefined && key !== now) p.onSplit(to.by);
          }}
        >
          {all.map(({ by, values }) => (
            <MenuItem key={splitText(by)} id={splitText(by)} textValue={words(by)}>
              <span className={cx(styles['choice'])}>
                <span>{words(by)}</span>
                {values !== null && <small>{to('split.values', { n: count(values) })}</small>}
              </span>
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

function Finds(p: HeadProps): JSX.Element | null {
  const { facts, onGo } = p;
  const [all, setAll] = useState(false);
  const { findings } = facts;
  if (findings.length === 0) return null;
  // The most telling ones, in the order in which they happened; errors last, as they come of the others.
  const late = (f: Found): number => (f.t === 'errors' ? 1 : 0);
  const shown = (all ? [...findings] : findings.slice(0, SHOWN)).sort(
    (a, b) => late(a) - late(b) || a.from - b.from,
  );
  const more = findings.length - shown.length;
  return (
    <div className={cx(styles['finds'])} role="group" aria-label={to('find.label')}>
      {shown.map((f) => {
        const { strong, plain, failed } = findWords(p, f);
        return (
          <button
            key={`${f.t} ${String(f.i)}`}
            type="button"
            className={cx(
              styles['find'],
              failed
                ? cx(styles['ofState'], StateEncoding.failing.className)
                : hue(hueOf(facts, f.i)),
            )}
            onClick={() => {
              onGo(f.i);
            }}
          >
            <i aria-hidden="true" />
            <b>{strong}</b>
            <span>{plain}</span>
          </button>
        );
      })}
      {more > 0 && (
        <button
          type="button"
          className={cx(styles['find'], styles['more'])}
          onClick={() => {
            setAll(true);
          }}
        >
          {to('find.more', { n: count(more) })}
        </button>
      )}
    </div>
  );
}
