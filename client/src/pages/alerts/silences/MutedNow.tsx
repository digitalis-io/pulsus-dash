/**
 * What a silence would mute now, always in sight in its forms (ALR-077): the exact count, the alerts, and all that the numbers
 * don't say: rules that nobody can judge now, messages on their way, alerts of rules that the person can't see.
 */
import type { JSX, ReactNode } from 'react';
import type { SilencePreview, SilenceWarning } from '../../../api/silences';
import { severityHealth } from '../../../alerts/stateMarks';
import type { Counted } from '../../../alerts/silences/reads';
import { tn, ts } from '../../../alerts/silences/t';
import { longText } from '../../../alerts/silences/words';
import { partOf } from '../../../alerts/silences/wrong';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { StateEncoding } from '../../../theme/stateEncoding';
import { Pic } from './parts';
import styles from './Form.module.css';

type Item = SilencePreview['items'][number];

function groupsOf(items: readonly Item[]): (readonly [string, readonly Item[]])[] {
  const out = new Map<string, Item[]>();
  for (const i of items) {
    // Those that may start any minute are counted apart.
    if (i.state === 'pending') continue;
    out.set(i.rule, [...(out.get(i.rule) ?? []), i]);
  }
  return [...out];
}

const Note = (p: { readonly children: ReactNode }): JSX.Element => (
  <li className={cx(styles['note'])}>
    <Pic name="info" />
    <span>{p.children}</span>
  </li>
);

const PLAIN = ['ruleLevelNotCovered', 'otherRules', 'overlaps'] as const satisfies SilenceWarning[];

export function MutedNow(p: {
  readonly counted: Counted;
  readonly now: number;
  /** It begins later. */
  readonly later: boolean;
  /** In the page the card's title says what the number is. */
  readonly page: boolean;
}): JSX.Element {
  const { counted, now } = p;
  const { shown, fresh, wrong } = counted;
  // What is wrong with a part of the form is said there.
  const failed = wrong !== null && partOf(wrong) === null;
  if (shown === null) {
    return (
      <div className={cx(styles['muted'])}>
        <div className={cx(styles['nothing'])}>
          {failed ? (
            <Failed counted={counted} />
          ) : counted.wrong === null && !p.page ? (
            <span role="status">{ts('now.counting')}</span>
          ) : (
            <Pic name="bell-off" />
          )}
        </div>
      </div>
    );
  }
  const { covers, unsure } = shown;
  const n = covers.alerts;
  const items = shown.items.filter((i) => i.state !== 'pending');
  const what = p.page ? ts('now.page') : tn(p.later ? 'now.later' : 'now.alerts', n);
  return (
    <div className={cx(styles['muted'])} data-stale={fresh ? undefined : ''}>
      <p className={cx(styles['total'])} role="status">
        <b data-muted-count="">{n}</b>
        <span>{what}</span>
        <span className={cx(styles['ofRules'])}>{tn('now.rules', covers.rules)}</span>
      </p>
      {failed && <Failed counted={counted} />}
      <div className={cx(styles['scroll'])}>
        {unsure.count > 0 && (
          <div className={cx(styles['unsure'], StateEncoding.degraded.className)} data-unsure="">
            <p>
              <b>{tn('unsure.title', unsure.count)}.</b> {tn('unsure.text', unsure.count)}
            </p>
            <details>
              <summary>{ts('unsure.show')}</summary>
              <ul>
                {unsure.rules.map((r) => (
                  <li key={r.uid}>{r.title ?? r.uid}</li>
                ))}
                {unsure.count > unsure.rules.length && (
                  <li>{ts('now.more', { n: unsure.count - unsure.rules.length })}</li>
                )}
              </ul>
            </details>
          </div>
        )}
        <ul className={cx(styles['notes'])}>
          {n === 0 && <Note>{ts('now.nothing')}</Note>}
          {covers.pending > 0 && <Note>{tn('now.pending', covers.pending)}</Note>}
          {/* Null: they couldn't be counted, and nothing is said of them. */}
          {shown.onTheirWay !== null && shown.onTheirWay > 0 && (
            <Note>{tn('note.onTheirWay', shown.onTheirWay)}</Note>
          )}
          {shown.heldBack > 0 && <Note>{tn('note.heldBack', shown.heldBack)}</Note>}
          {PLAIN.filter((w) => shown.warnings.includes(w)).map((w) => (
            <Note key={w}>{w === 'overlaps' ? tn('note.overlaps', n) : ts(`note.${w}`)}</Note>
          ))}
        </ul>
        {groupsOf(shown.items).map(([uid, of]) => (
          <section key={uid} className={cx(styles['ruleOf'])}>
            <h4
              className={cx(
                StateEncoding[
                  of[0]?.state === 'firing' ? severityHealth(of[0].severity) : 'unknown'
                ].className,
              )}
            >
              <span className={cx(styles['mark'])} />
              <span>{of[0]?.ruleTitle}</span>
            </h4>
            <ul>
              {of.map((i) => (
                <li key={i.instance} title={titleOf(i)}>
                  <span className={cx(styles['values'])}>
                    {valuesOf(i, of, items).map(([name, value]) => (
                      <span key={name}>{value}</span>
                    ))}
                  </span>
                  <time dateTime={new Date(i.since).toISOString()}>{longText(now - i.since)}</time>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {n > items.length && (
          <p className={cx(styles['rest'])}>{ts('now.more', { n: n - items.length })}</p>
        )}
      </div>
    </div>
  );
}

/** So many labels stand in a line; all are in its title. */
const VALUES = 3;

/**
 * The values of its labels, first those that tell it from the others of its rule; without one that all alerts have, which tells
 * nothing.
 */
function valuesOf(
  i: Item,
  of: readonly Item[],
  all: readonly Item[],
): (readonly [string, string])[] {
  const isShared = (name: string, by: readonly Item[]): boolean =>
    by.length > 1 && by.every((o) => o.labels[name] === i.labels[name]);
  const names = Object.keys(i.labels).sort(
    (a, b) => Number(isShared(a, of)) - Number(isShared(b, of)) || (a < b ? -1 : 1),
  );
  const own = names.filter((n) => !isShared(n, all));
  const shown = (own.length > 0 ? own : names).slice(0, VALUES);
  return shown.length === 0
    ? [['', ts('now.wholeRule')]]
    : shown.map((n) => [n, i.labels[n] ?? '']);
}

const titleOf = (i: Item): string =>
  Object.entries(i.labels)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

function Failed({ counted }: { readonly counted: Counted }): JSX.Element {
  return (
    <div className={cx(styles['failed'])} role="alert">
      <p>{ts('now.failed')}</p>
      <Button onPress={counted.retry}>{ts('retry')}</Button>
    </div>
  );
}
