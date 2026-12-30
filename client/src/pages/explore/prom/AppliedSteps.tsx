/**
 * The functions of the query in the order they work (T09 §4.9), each with what it was given. What nobody has a name for
 * stands as written by hand. Their values are changed in the text for now.
 */
import type { JSX } from 'react';
import type { AutoStep } from '../../../editor/lang/promql/edit';
import {
  isNumber,
  type PromNode,
  type PromReading,
  type Step,
} from '../../../editor/lang/promql/read';
import { isAuto } from '../../../explore/prom/asked';
import { tq } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import browse from '../browse/browse.module.css';
import { SmallButton } from '../browse/TrayRow';
import styles from './PromPage.module.css';

export interface AppliedStepsProps {
  readonly reading: PromReading;
  readonly auto: readonly AutoStep[];
  /** The server draws a bare counter as its rate: what turns that off; null when it doesn't. */
  readonly onServerRate: (() => void) | null;
  readonly onDrop: (step: number) => void;
  /** Goes to the text. */
  readonly onEdit: () => void;
}

/** Steps listed: a query with more is read as text. */
const MOST_STEPS = 40;

const windowWords = (w: string): string =>
  w === '$__rate_interval' || w === '$__interval' ? tq('step.window.auto') : w;

/** What a step was given, in words and names. */
function given(s: Step, text: string): readonly (readonly [word: string, value: string])[] {
  const { node: n } = s;
  const at = (x: { readonly from: number; readonly to: number }) => text.slice(x.from, x.to);
  const numbers = (all: readonly PromNode[]) =>
    all.filter(isNumber).map((x) => ['', at(x)] as const);
  if (n.kind === 'selector') {
    const span = s.what === 'offset' ? n.offset : n.at;
    const value = span === null ? '' : at(span).replace(/^(?:offset|@)\s*/i, '');
    return [[s.what === 'offset' && !value.startsWith('-') ? tq('step.ago') : '', value]];
  }
  switch (n.kind) {
    case 'range':
      return [
        ...numbers(n.args.filter((a) => a !== n.of)),
        [tq('step.over'), windowWords(at(n.window))],
      ];
    case 'aggregate': {
      const names = (n.grouping?.names ?? []).filter((l) => l !== 'le');
      const by = n.grouping?.how === 'without' ? tq('step.without') : tq('step.by');
      return [
        ...(n.param === null ? [] : [['', at(n.param)] as const]),
        ...(names.length === 0 ? [] : [[by, names.join(', ')] as const]),
      ];
    }
    case 'call':
      return numbers(n.args);
    case 'binary':
      return isNumber(n.left) && n.left.kind === 'call'
        ? []
        : numbers([n.left, n.right]).map(([, v]) => [n.bool === null ? '' : 'bool', v] as const);
    default:
      return [];
  }
}

/** The labels to group by were chosen, whoever put the step there. */
const isGrouped = (s: Step): boolean =>
  s.node.kind === 'aggregate' && s.node.grouping?.names.some((l) => l !== 'le') === true;

const nameOf = (s: Step): string =>
  s.node.kind === 'binary' &&
  s.node.fn === '-' &&
  s.node.left.kind === 'call' &&
  s.node.left.fn === 'time'
    ? 'time() -'
    : s.fn;

export function AppliedSteps(p: AppliedStepsProps): JSX.Element | null {
  const { reading, auto } = p;
  const { text } = reading;
  const steps = reading.steps.slice(0, MOST_STEPS);
  const more = reading.steps.length - steps.length;
  if (steps.length === 0 && p.onServerRate === null) return null;
  return (
    <ul
      className={cx(browse['pinned'], styles['steps'])}
      aria-label={tq('step.list')}
      data-steps=""
    >
      {p.onServerRate !== null && (
        <li className={cx(styles['step'])}>
          <code>rate</code>
          <span className={cx(styles['given'])}>
            <span>
              {tq('step.over')} <b>{tq('step.window.auto')}</b>
            </span>
            <small>{tq('step.server')}</small>
          </span>
          <SmallButton
            icon="x"
            aria-label={tq('step.remove', { name: 'rate' })}
            onClick={p.onServerRate}
          />
        </li>
      )}
      {steps.map((s, i) => {
        const mine = s.sides.join(' ');
        const isNew = mine !== '' && mine !== steps[i - 1]?.sides.join(' ');
        const last = s.sides.at(-1);
        const name = nameOf(s);
        const isHand = s.byHand || s.node.kind === 'hand';
        return (
          <li key={s.index} className={cx(styles['step'])} data-hand={isHand ? '' : undefined}>
            {isNew && last !== undefined && (
              <span className={cx(styles['side'])}>
                {tq(last === 'left' ? 'labels.left' : 'labels.right')}
              </span>
            )}
            {isHand && s.node.kind === 'hand' ? (
              <span className={cx(styles['given'])}>{tq('step.hand')}</span>
            ) : (
              <>
                <code>{name}</code>
                <span className={cx(styles['given'])}>
                  {given(s, text).map(([word, value], k) => (
                    <span key={k} data-tip={value} data-tip-cut="">
                      {word} <b>{value}</b>
                    </span>
                  ))}
                  {isAuto(s, auto) && !isGrouped(s) && <small>{tq('step.auto')}</small>}
                </span>
              </>
            )}
            {isHand && <SmallButton onClick={p.onEdit}>{tq('step.edit')}</SmallButton>}
            {s.node.kind !== 'hand' && (
              <SmallButton
                icon="x"
                aria-label={tq('step.remove', { name })}
                onClick={() => {
                  p.onDrop(s.index);
                }}
              />
            )}
          </li>
        );
      })}
      {more > 0 && (
        <li className={cx(styles['step'])}>
          <span className={cx(styles['given'])}>{tq('step.more', { n: more })}</span>
          <SmallButton onClick={p.onEdit}>{tq('step.edit')}</SmallButton>
        </li>
      )}
    </ul>
  );
}
