/** Above the map: what it says in a sentence, what it is counted from, and the controls of both. */
import type { JSX, ReactNode } from 'react';
import { Link } from 'react-router';
import type { TraceAttribute } from '../../../api/traces';
import { count, tm } from '../../../i18n/messages.tracesMap';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { StateEncoding } from '../../../theme/stateEncoding';
import { chipsOf } from '../../../traces/query/chips';
import { apply } from '../../../traces/query/edit';
import { readQuery } from '../../../traces/query/read';
import { ShareButton } from '../../alerts/history/ShareButton';
import { asked } from '../find/asks';
import type { MapData } from './boxes';
import type { Said } from './said';
import { MAYBE } from './Stage';
import type { MapAnswer } from './useMap';
import { saidWords } from './words';
import styles from './MapPage.module.css';

function tracesWords({ traces, isPart }: MapAnswer): string {
  if (traces === 1) return tm(isPart ? 'fact.traces.part.one' : 'fact.traces.one');
  return tm(isPart ? 'fact.traces.part' : 'fact.traces', { n: count(traces) });
}

export function Head(p: {
  readonly answer: MapAnswer;
  /** The map of all requests, while that of some is shown, so that nothing moves that is read; and what shows it. */
  readonly next: MapAnswer | null;
  readonly onNext: () => void;
  readonly said: Said;
  /** All, and what is drawn of it. */
  readonly all: MapData;
  readonly shown: MapData;
  readonly by: TraceAttribute;
  readonly isOld: boolean;
  /** The name of the one whose neighbours are the map. */
  readonly near: string | null;
  readonly findHref: string;
  readonly isTable: boolean;
  /** The control that says what the boxes are told apart by, and that which names what records nothing. */
  readonly splitting: ReactNode;
  readonly naming: ReactNode;
  /** Gets the place of the switch between 2D and 3D. */
  readonly onSwitch: (el: HTMLElement | null) => void;
  readonly onWhole: () => void;
  readonly onTable: () => void;
}): JSX.Element {
  const { answer, said, all, shown, onSwitch } = p;
  const state =
    said.t === 'nothing'
      ? null
      : said.t === 'look' && said.box.look === 'slow'
        ? 'degraded'
        : 'failing';
  const joined = shown.boxes.filter((b) => b.of.length > 0);
  const within = joined.reduce((n, b) => n + b.of.length, 0);
  const hasUsual = all.boxes.some((b) => b.usual !== null);
  const isSampled =
    all.boxes.some((b) => b.recorded) && all.boxes.every((b) => b.sampled || !b.recorded);
  const n = all.boxes.filter((b) => !b.gone).length;
  return (
    <div className={cx(styles['head'])}>
      <div className={cx(styles['said'])}>
        <h2 aria-live="polite">
          {state !== null && !p.isOld && (
            <i className={cx(styles['mark'], StateEncoding[state].className)} aria-hidden="true">
              {said.t === 'look' && said.box.look === 'untold' ? MAYBE : StateEncoding[state].glyph}
            </i>
          )}
          {p.isOld
            ? tm('said.old')
            : answer.isPart && p.next === null
              ? tm('said.part', { said: saidWords(said, p.by) })
              : saidWords(said, p.by)}
        </h2>
        <div className={cx(styles['about'])}>
          <span className={cx(styles['split'])}>
            <b>{count(n)}</b> {p.splitting}
          </span>
          <span>
            {all.lines.length === 1
              ? tm('fact.calls.one')
              : tm('fact.calls', { n: count(all.lines.length) })}
          </span>
          <span>{tm(hasUsual ? 'fact.usual' : 'fact.noUsual')}</span>
          <span className={p.next === null ? undefined : cx(styles['split'])}>
            <span>{tracesWords(answer)}</span>
            {p.next !== null && (
              <Button variant="ghost" className={cx(styles['by'])} onPress={p.onNext}>
                <b>{tm('fact.traces.show', { n: count(p.next.traces) })}</b>
              </Button>
            )}
          </span>
          {isSampled && <span>{tm('fact.sampled')}</span>}
          {joined.length > 0 && (
            <span>
              {tm(joined.length === 1 ? 'fact.folded.one' : 'fact.folded', {
                n: count(within),
                boxes: count(joined.length),
              })}
            </span>
          )}
          {p.naming !== null && (
            <span className={cx(styles['split'])}>
              {tm('fact.outside')} {p.naming}
            </span>
          )}
          {p.near !== null && (
            <span className={cx(styles['split'])}>
              {tm('fact.near', { who: p.near })}{' '}
              <Button variant="ghost" className={cx(styles['by'])} onPress={p.onWhole}>
                <b>{tm('fact.near.all')}</b>
              </Button>
            </span>
          )}
        </div>
      </div>
      <div className={cx(styles['tools'])}>
        <span ref={onSwitch} className={cx(styles['switch'])} />
        <Link to={p.findHref} className={cx(styles['go'])} title={tm('find.tip')}>
          {tm('find')}
        </Link>
        <Button
          className={cx(styles['small'])}
          onPress={p.onTable}
          aria-label={tm(p.isTable ? 'map.tip' : 'table.tip')}
        >
          <Icon name={p.isTable ? 'network' : 'list'} className={cx(styles['smallIcon'])} />
          {tm(p.isTable ? 'map' : 'table')}
        </Button>
        <ShareButton label={tm('link')} url={() => globalThis.location.href} />
      </div>
    </div>
  );
}

/** The conditions of the query, each with a way to take it out; nothing for all requests. */
export function Conditions({
  q,
  onQuery,
}: {
  readonly q: string;
  readonly onQuery: (q: string) => void;
}): JSX.Element {
  const reading = readQuery(asked(q));
  const { steps, hand } = chipsOf(reading);
  const chips = [...steps.flat().filter((c) => c.condition?.kind !== 'first')];
  return (
    <div className={cx(styles['conditions'])} role="group" aria-label={tm('fact.query')}>
      <span>{tm('fact.query')}</span>
      {chips.map((c) => (
        <span key={c.from} className={cx(styles['condition'])}>
          <span title={q.slice(c.from, c.to)}>{c.words}</span>
          {c.at !== null && (
            <Button
              variant="ghost"
              className={cx(styles['out'])}
              aria-label={tm('fact.query.out', { words: c.words })}
              onPress={() => {
                if (c.at !== null) onQuery(apply(reading, { do: 'remove', at: c.at }));
              }}
            >
              <Icon name="x" className={cx(styles['smallIcon'])} />
            </Button>
          )}
        </span>
      ))}
      {hand !== null && <code>{reading.text.slice(hand.from, hand.to)}</code>}
      <Button
        variant="ghost"
        className={cx(styles['small'])}
        onPress={() => {
          onQuery('');
        }}
      >
        {tm('fact.query.all')}
      </Button>
    </div>
  );
}
