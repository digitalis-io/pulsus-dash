/**
 * What the page draws beside its queries (T09 §4.9), as rows among their functions: the same lines of an earlier time, and a
 * line at a limit. Neither is in the text, so neither changes what the query asks.
 */
import type { JSX, ReactNode } from 'react';
import { tq } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { cx } from '../../../kit/cx';
import { chipOf } from '../../../kit/FieldChip';
import { missedWords } from '../../../explore/prom/notes';
import { isOfSeveral } from '../../../explore/prom/nowDrawn';
import type { EarlierLines } from '../../../explore/prom/useSeveral';
import { agoMs, type PromAsks, type PromQuery } from '../../../state/promParams';
import type { VisKind } from '../../../vis/autovis';
import { takesLimit } from '../../../explore/prom/several';
import { SmallButton } from '../browse/TrayRow';
import { Choice, Typed } from './fields/fields';
import * as time from './fields/time';
import styles from './PromPage.module.css';

/** What is drawn beside the queries, and how it changes. */
export interface Beside {
  readonly cmp: PromAsks['cmp'];
  readonly line: PromAsks['line'];
  readonly set: (a: Partial<Pick<PromAsks, 'cmp' | 'line'>>) => void;
  /** The kind of chart that is drawn; null before the first. */
  readonly vis: VisKind | null;
  /** There are several queries, and it is for all of them. */
  readonly isForAll: boolean;
}

const badAgo = (v: string): string | null => {
  const no = time.badShift(v);
  return no ?? (agoMs(v) === null ? ts('own.bad.time') : null);
};

function Row(p: {
  readonly id: 'earlier' | 'limit';
  readonly children: ReactNode;
  /** Why it doesn't show; null: it does. */
  readonly no: string | null;
  readonly isForAll: boolean;
  readonly onOut: () => void;
}): JSX.Element {
  const name = tq(p.id);
  return (
    <li className={cx(chipOf, styles['step'])} data-step={p.id} data-row={p.id}>
      <div className={cx(styles['given'])}>
        <code>{name}</code>
        {p.children}
        {(p.no !== null || p.isForAll) && <small>{p.no ?? tq('for.all')}</small>}
      </div>
      <div className={cx(styles['stepTools'])}>
        <SmallButton icon="x" aria-label={tq('step.remove', { name })} onClick={p.onOut} />
      </div>
    </li>
  );
}

export function PageLines({ b }: { readonly b: Beside }): JSX.Element {
  const { cmp, line, set, vis } = b;
  return (
    <>
      {cmp !== null && (
        <Row
          id="earlier"
          no={vis === null || vis === 'line' ? null : tq('only.line')}
          isForAll={b.isForAll}
          onOut={() => {
            set({ cmp: null });
          }}
        >
          <Choice
            title={tq('earlier.how')}
            text={<b>{cmp}</b>}
            options={time.shifts}
            value={cmp}
            onSet={(v) => {
              set({ cmp: v });
            }}
            own={{
              value: '',
              placeholder: ts('own.time'),
              check: badAgo,
              onSet: (v) => {
                set({ cmp: v });
              },
            }}
          />
          <small>{tq('earlier.dashed')}</small>
        </Row>
      )}
      {line !== null && (
        <Row
          id="limit"
          no={vis === null || takesLimit(vis) ? null : tq('only.time')}
          isForAll={false}
          onOut={() => {
            set({ line: null });
          }}
        >
          <Typed
            label={tq('limit.value')}
            value={String(line)}
            check={(v) => (v.trim() !== '' && Number.isFinite(Number(v)) ? null : ts('bad.number'))}
            onSet={(v) => {
              set({ line: Number(v) });
            }}
          />
          <small>{tq('limit.line')}</small>
        </Row>
      )}
    </>
  );
}

/** What an earlier time hasn't, or that it couldn't be read. */
export function EarlierNote(p: {
  readonly cmp: string;
  readonly earlier: EarlierLines;
  readonly missing: Parameters<typeof missedWords>[0] | null;
  readonly queries: readonly PromQuery[];
}): JSX.Element | null {
  const { cmp, earlier, missing } = p;
  if (earlier.failed.length > 0)
    return (
      <p role="alert" data-earlier-note="">
        {isOfSeveral(p.queries)
          ? tq('earlier.failed.of', {
              cmp,
              letters: earlier.failed.map((i) => p.queries[i]?.letter).join(', '),
            })
          : tq('earlier.failed', { cmp })}{' '}
        <button type="button" className={cx(styles['undoWord'])} onClick={earlier.retry}>
          {tq('retry')}
        </button>
      </p>
    );
  // What a part of that time lacks isn't known to have been missing.
  const words =
    earlier.parts.length > 0
      ? isOfSeveral(p.queries)
        ? tq('earlier.part.of', {
            cmp,
            letters: earlier.parts.map((i) => p.queries[i]?.letter).join(', '),
          })
        : tq('earlier.part', { cmp })
      : missing === null
        ? ''
        : missedWords(missing, cmp);
  return words === '' ? null : (
    <p role="status" data-earlier-note="">
      {words}
    </p>
  );
}
