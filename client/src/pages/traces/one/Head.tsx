/** Above the lanes: the sentence, the facts with what splits the trace, and what stands out. */
import { useState, type JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { TraceAttribute } from '../../../api/traces';
import { attributeText } from '../../../api/traces';
import { formatMoment, formatTime } from '../../../i18n/format';
import { count, to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { Menu, MenuItem } from '../../../kit/Menu';
import { Popover } from '../../../kit/Popover';
import { useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import { took } from '../../../traces/draw/took';
import {
  FAILED,
  FLAG,
  type Found,
  type TraceColumns,
  type TraceFacts,
} from '../../../traces/read/protocol';
import type { TraceRead } from '../../../traces/read/store';
import { ShareButton } from '../../alerts/history/ShareButton';
import type { Counts } from './lanesView';
import { startMs, type Before } from './useBefore';
import { attributeWords, findWords, isPart, sentenceWords, stepName } from './words';
import { hue } from './hue';
import styles from './OnePage.module.css';

/** Findings that stand there; the rest is behind a press. */
const SHOWN = 3;
const STEP_NAME: TraceAttribute = { intrinsic: 'name' };

interface HeadProps {
  readonly read: TraceRead;
  readonly cols: TraceColumns;
  readonly facts: TraceFacts;
  readonly before: Before;
  readonly counts: Counts;
  readonly onSplit: (by: TraceAttribute) => void;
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
            {said.lane >= 0 && (
              <span className={cx(styles['swatch'], hue(said.lane))} aria-hidden="true" />
            )}
            {said.text}
          </h2>
          <Facts {...p} />
        </div>
        <div className={cx(styles['hint'])}>
          <span>
            {to('hint')} &nbsp;<kbd>←</kbd> <kbd>→</kbd> {to('hint.keys')}
          </span>
          <ShareButton label={to('link')} url={() => globalThis.location.href} />
        </div>
      </div>
      <Finds {...p} />
    </>
  );
}

function Facts({ read, cols, facts, before, counts, onSplit, onAgain }: HeadProps): JSX.Element {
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
  // The control stands where the number of lanes is.
  const [front = '', back = ''] = to(form, words).split('{lanes}');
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

/** "8 service.name ▾": how many lanes, of what, and another choice. */
function SplitMenu(p: {
  readonly read: TraceRead;
  readonly facts: TraceFacts;
  readonly onSplit: (by: TraceAttribute) => void;
}): JSX.Element {
  const { facts, read } = p;
  const last = facts.lanes.at(-1);
  const n = facts.lanes.length - 1 + Math.max(1, last?.more ?? 0);
  const now = attributeText(facts.by);
  const own = read.splits.map((s) => ({ by: s.by, values: s.values }));
  const all: { by: TraceAttribute; values: number | null }[] = own.some(
    (s) => attributeText(s.by) === now,
  )
    ? [...own]
    : now === attributeText(STEP_NAME)
      ? [...own]
      : [{ by: facts.by, values: n }, ...own];
  all.push({ by: STEP_NAME, values: null });
  return (
    <MenuTrigger>
      <Button
        variant="ghost"
        className={cx(styles['split'])}
        aria-label={to('split.name', { by: attributeWords(facts.by), n: count(n) })}
        data-trace-split=""
      >
        {count(n)} <b>{attributeWords(facts.by)}</b>
        <Icon name="chevron-down" className={cx(styles['smallIcon'])} />
      </Button>
      <Popover placement="bottom start">
        <Menu
          aria-label={to('split.title')}
          selectionMode="single"
          selectedKeys={[now]}
          onAction={(key) => {
            const to = all.find((x) => attributeText(x.by) === key);
            if (to !== undefined && key !== now) p.onSplit(to.by);
          }}
        >
          {all.map(({ by, values }) => (
            <MenuItem key={attributeText(by)} id={attributeText(by)} textValue={attributeWords(by)}>
              <span className={cx(styles['choice'])}>
                <span>{attributeWords(by)}</span>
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
        const lane = facts.laneOf[f.i] ?? 0;
        return (
          <button
            key={`${f.t} ${String(f.i)}`}
            type="button"
            className={cx(
              styles['find'],
              failed ? cx(styles['ofState'], StateEncoding.failing.className) : hue(lane),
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
