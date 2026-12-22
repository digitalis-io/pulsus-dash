/** Before you save (#764 §4.3): the rules a change moves, those that will reach nobody first. */
import type { JSX } from 'react';
import { isApiError, type RoutingDestinations, type RuleDestination } from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { placeText } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import type { Answer } from '../../../alerts/routing/useAnswer';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { StateEncoding } from '../../../theme/stateEncoding';
import base from '../contacts/Contacts.module.css';
import { rulesText } from '../shared/UsedByList';
import styles from './Routing.module.css';

const places = (ds: RuleDestination['now'] = []): string =>
  [...new Set(ds.map(placeText))].sort().join(', ');

/** A rule that surely moves depends on nothing. */
const sure = (r: RuleDestination): boolean => r.depends.length === 0;

export function Impact(p: Answer<RoutingDestinations>): JSX.Element {
  const { data: d, busy, error } = p;
  const note = isApiError(error, 'invalid')
    ? 'impact.fix'
    : error !== null
      ? 'unchecked'
      : d === null
        ? 'impact.asking'
        : d.moved + d.mayMove === 0
          ? 'impact.none'
          : null;
  const group = (
    title: 'nobody' | 'mayNobody' | 'moved' | 'may',
    n: number,
    rules: readonly RuleDestination[],
  ): JSX.Element | false =>
    n > 0 && (
      <section className={cx(base['field'])} data-moves={title}>
        <h4
          className={cx(
            base['sideTitle'],
            title.endsWith('obody') && StateEncoding.degraded.className,
            title.endsWith('obody') && styles['nobody'],
          )}
        >
          {tr(`impact.${title}`, {
            rules: rulesText(n),
            labels: [...new Set(rules.flatMap((r) => r.depends))].join(', '),
          })}
        </h4>
        <ul className={cx(styles['list'])}>
          {rules.map((r) => {
            const [from, to] = [places(r.now), places(r.next)];
            return (
              <li key={r.uid}>
                {r.title}
                <span className={cx(base['hint'])}>
                  {from === to ? tr('impact.which') : `${from} → ${to}`}
                </span>
              </li>
            );
          })}
          {n > rules.length && <li>{tr('impact.more', { n: n - rules.length })}</li>}
        </ul>
      </section>
    );
  // The server lists those that reach nobody first.
  const nobody = d?.rules.slice(0, d.nobody) ?? [];
  const rest = d?.rules.slice(d.nobody) ?? [];
  const lost = nobody.filter(sure).length;
  return (
    <div className={cx(styles['impact'])} role="status" data-impact="" aria-busy={busy}>
      <h3 className={cx(base['sideTitle'])}>
        {tr('impact')}{' '}
        {busy && d !== null && <span className={cx(base['hint'])}>{tr('updating')}</span>}
      </h3>
      {note !== null && (
        <p className={cx(base['line'], base['hint'])}>
          {tr(note)}
          {note === 'unchecked' && (
            <Button className={cx(base['quiet'])} onPress={p.retry}>
              {tc('contacts.list.retry')}
            </Button>
          )}
        </p>
      )}
      {note === null && d !== null && (
        <>
          {group(nobody.every(sure) ? 'nobody' : 'mayNobody', d.nobody, nobody)}
          {group('moved', d.moved - lost, rest.filter(sure))}
          {group(
            'may',
            d.mayMove - (d.nobody - lost),
            rest.filter((r) => !sure(r)),
          )}
        </>
      )}
      {d?.scope === 'readable' && <p className={cx(base['hint'])}>{tr('partial')}</p>}
    </div>
  );
}
