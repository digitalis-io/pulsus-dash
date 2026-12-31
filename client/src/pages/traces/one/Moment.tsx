/** At a moment: who waited for whom down to the one that held the request, what else was at work, and the ways on. */
import { useMemo, useState, type JSX } from 'react';
import { Fragment } from 'react';
import { count, to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { StateEncoding } from '../../../theme/stateEncoding';
import { atWork, chainOf, stretchAt } from '../../../traces/draw/find';
import type { Scene } from '../../../traces/draw/scene';
import { moment, took } from '../../../traces/draw/took';
import type { SpanDetail } from '../../../traces/read/protocol';
import type { TraceRead } from '../../../traces/read/store';
import { hue } from './hue';
import { StepActions } from './StepActions';
import type { Logs } from './useLogs';
import { laneName, laneOfStep, stepName } from './words';
import styles from './OnePage.module.css';

/** Of a long chain its beginning and its end stand there. */
const FIRST = 2;
const LAST = 6;
/** And so many when it is opened. */
const MOST = 200;
/** Lanes that are named of those at work. */
const NAMED = 5;

interface MomentProps {
  readonly scene: Scene;
  /** Null: there is no path, and nothing was chosen. */
  readonly ns: number | null;
  readonly selected: number;
  readonly details: TraceRead['details'];
  readonly logs: Logs;
  readonly onSelect: (i: number) => void;
  readonly onOpen: () => void;
}

/** What the step said last by then, else the first it said. */
function eventAt(d: SpanDetail, ns: number): string {
  const by = d.events.filter((e) => e.at !== null && e.at <= ns).at(-1) ?? d.events[0];
  if (by === undefined) return '';
  return [by.name, ...by.attrs.map(([k, v]) => `${k} ${v}`)].join('  ');
}

export function Moment(p: MomentProps): JSX.Element {
  const { scene, ns, selected, details } = p;
  const { facts, cols } = scene;
  const k = ns === null ? -1 : stretchAt(facts, ns);
  const held = k < 0 ? -1 : (facts.path?.span[k] ?? -1);
  const last = held >= 0 ? held : selected;
  const chain = useMemo(() => (last < 0 ? [] : chainOf(scene, last)), [scene, last]);
  const work = useMemo(() => (ns === null ? null : atWork(scene, ns)), [scene, ns]);
  const stretch = k < 0 ? 0 : (facts.path?.to[k] ?? 0) - (facts.path?.from[k] ?? 0);
  const known = details.get(last);
  const detail = typeof known === 'object' ? known : null;
  const said = detail === null || ns === null ? '' : eventAt(detail, ns);
  const [opened, setOpened] = useState<number | null>(null);

  const between = chain.length - FIRST - LAST;
  const open = opened === last || between <= 0;
  const head = open ? chain.slice(0, Math.max(0, MOST - LAST)) : chain.slice(0, FIRST);
  const tail = open ? chain.slice(Math.max(head.length, chain.length - LAST)) : chain.slice(-LAST);
  const left = chain.length - head.length - tail.length;

  const button = (i: number): JSX.Element => {
    const holds = i === held;
    const words = holds
      ? to('moment.held', { ns: took(stretch) })
      : held >= 0
        ? to('moment.waited', { ns: took(Math.max(0, (ns ?? 0) - (cols.start[i] ?? 0))) })
        : to('moment.took', { ns: took((cols.end[i] ?? 0) - (cols.start[i] ?? 0)) });
    return (
      <button
        type="button"
        className={cx(styles['link'], hue(facts.laneOf[i] ?? 0))}
        data-holds={holds ? '' : undefined}
        aria-pressed={i === selected}
        onClick={() => {
          p.onSelect(i);
        }}
      >
        <b>{laneOfStep(scene, i)}</b>
        <span>{stepName(scene, i)}</span>
        <em>{words}</em>
      </button>
    );
  };
  const arrow = <Icon name="chevron-right" className={cx(styles['arrow'])} />;
  const links = [...head.map(button), ...(left > 0 ? [null] : []), ...tail.map(button)];

  return (
    <section className={cx(styles['moment'])} aria-label={to('moment.label')}>
      {chain.length > 0 && (
        <div className={cx(styles['chain'])}>
          {links.map((link, j) => (
            <Fragment key={j}>
              {j > 0 && arrow}
              {link ?? (
                <button
                  type="button"
                  className={cx(styles['between'])}
                  disabled={open}
                  aria-label={to(open ? 'moment.rest' : 'moment.more.label', { n: count(left) })}
                  onClick={() => {
                    setOpened(last);
                  }}
                >
                  {to('moment.more', { n: count(left) })}
                </button>
              )}
            </Fragment>
          ))}
        </div>
      )}
      <div className={cx(styles['foot'])}>
        {ns !== null && (
          <span>
            <AtWords ns={ns} step={cols.length / 500} />
          </span>
        )}
        {work !== null && <Work scene={scene} work={work} />}
        <span className={cx(styles['grow'])} />
        {detail !== null && detail.message !== '' && (
          <span className={cx(styles['bad'], StateEncoding.failing.className)}>
            {detail.message}
          </span>
        )}
        {said !== '' && <span className={cx(styles['event'])}>{said}</span>}
        <Button className={cx(styles['small'])} isDisabled={last < 0} onPress={p.onOpen}>
          {to('moment.open')}
        </Button>
        <StepActions logs={p.logs} />
      </div>
    </section>
  );
}

function AtWords({ ns, step }: { readonly ns: number; readonly step: number }): JSX.Element {
  const [front = '', back = ''] = to('moment.at').split('{time}');
  return (
    <>
      {front}
      <b>{moment(ns, step)}</b>
      {back}
    </>
  );
}

function Work({
  scene,
  work,
}: {
  readonly scene: Scene;
  readonly work: { readonly n: number; readonly lanes: Uint32Array };
}): JSX.Element {
  // One is the holder itself, which the chain shows.
  if (work.n === 0) return <span>{to('moment.nothing')}</span>;
  if (work.n === 1 && scene.facts.path !== null) return <span>{to('moment.alone')}</span>;
  const by = [...work.lanes]
    .map((n, l) => ({ n, l }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.l - b.l);
  return (
    <span className={cx(styles['work'])}>
      {to(work.n === 1 ? 'moment.work.one' : 'moment.work', { n: count(work.n) })}
      {by.slice(0, NAMED).map(({ n, l }) => (
        <span key={l}>
          <i className={cx(styles['swatch'], hue(l))} aria-hidden="true" />
          {laneName(scene, l)}
          {n > 1 && ` ${count(n)}`}
        </span>
      ))}
      {by.length > NAMED && <span>{to('lane.more', { n: count(by.length - NAMED) })}</span>}
    </span>
  );
}
