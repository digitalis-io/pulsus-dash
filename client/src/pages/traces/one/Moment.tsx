/** One line on a moment: who held the request, what else was at work, the last that step said, and the ways on. */
import { useMemo, type JSX } from 'react';
import { count, to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { StateEncoding } from '../../../theme/stateEncoding';
import { holderAt } from '../../../traces/draw/find';
import { hueOf, type Scene } from '../../../traces/draw/scene';
import { moment } from '../../../traces/draw/took';
import type { SpanDetail } from '../../../traces/read/protocol';
import type { TraceRead } from '../../../traces/read/store';
import { hue } from './hue';
import { StepActions } from './StepActions';
import type { Logs } from './useLogs';
import { placeOfStep, stepName, workWords, type WorkWords } from './words';
import styles from './OnePage.module.css';

/** Lanes that are named of those at work. */
const NAMED = 5;

interface MomentProps {
  readonly scene: Scene;
  /** Null: there is no path, and nothing was chosen. */
  readonly ns: number | null;
  readonly selected: number;
  readonly details: TraceRead['details'];
  readonly logs: Logs;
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
  const { cols } = scene;
  const held = ns === null ? -1 : holderAt(scene, ns);
  const last = held >= 0 ? held : selected;
  const place = held < 0 ? null : placeOfStep(scene, held);
  const work = useMemo(() => (ns === null ? null : workWords(scene, ns, held)), [scene, ns, held]);
  const known = details.get(last);
  const detail = typeof known === 'object' ? known : null;
  const said = detail === null || ns === null ? '' : eventAt(detail, ns);
  return (
    <section className={cx(styles['moment'])} aria-label={to('moment.label')}>
      <div className={cx(styles['foot'])}>
        {ns !== null && (
          <span>
            <AtWords ns={ns} step={cols.length / 500} />
          </span>
        )}
        {held >= 0 && (
          <span className={cx(styles['holds'])}>
            <i className={cx(styles['swatch'], hue(hueOf(scene.facts, held)))} aria-hidden="true" />
            <b>{place ?? stepName(scene, held)}</b>
            {place !== null && ` ${stepName(scene, held)}`}
          </span>
        )}
        {work !== null && <Work work={work} />}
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

function Work({ work }: { readonly work: WorkWords }): JSX.Element {
  const { before, text, lanes } = work;
  const said = before === '' ? text : `${before} ${text}`;
  if (lanes.length === 0) return <span>{said}</span>;
  return (
    <span className={cx(styles['work'])}>
      {said}
      {lanes.slice(0, NAMED).map(({ n, l, name, hue: of }) => (
        <span key={l}>
          <i className={cx(styles['swatch'], hue(of))} aria-hidden="true" />
          {name}
          {n > 1 && ` ${count(n)}`}
        </span>
      ))}
      {lanes.length > NAMED && <span>{to('lane.more', { n: count(lanes.length - NAMED) })}</span>}
    </span>
  );
}
