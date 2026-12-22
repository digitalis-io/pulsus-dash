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
  const unchecked = error !== null && !isApiError(error, 'invalid');
  const note =
    d !== null
      ? d.moved + d.mayMove === 0 && 'impact.none'
      : error === null
        ? 'impact.asking'
        : !unchecked && 'impact.fix';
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
            ...(title.endsWith('obody')
              ? [StateEncoding.degraded.className, styles['nobody']]
              : []),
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
  // The list is cut at 200: past it, which of them surely move is not known.
  const cut = d !== null && d.nobody > nobody.length;
  /** Surely nobody: not where the owner of the origin may be. */
  const never =
    !(cut && d.mayMove > 0) &&
    nobody.every((r) => sure(r) && r.next?.some((x) => x.ownerOfOrigin) !== true);
  return (
    <div className={cx(styles['impact'])} role="status" data-impact="" aria-busy={busy}>
      <h3 className={cx(base['sideTitle'])}>
        {tr('impact')}{' '}
        {busy && d !== null && <span className={cx(base['hint'])}>{tr('updating')}</span>}
      </h3>
      {unchecked && (
        <p className={cx(base['line'], base['hint'])}>
          {tr('unchecked')}
          <Button className={cx(base['quiet'])} onPress={p.retry}>
            {tc('contacts.list.retry')}
          </Button>
        </p>
      )}
      {note !== false && <p className={cx(base['line'], base['hint'])}>{tr(note)}</p>}
      {note === false && d !== null && (
        <>
          {group(never ? 'nobody' : 'mayNobody', d.nobody, nobody)}
          {cut && d.moved + d.mayMove > d.nobody && (
            <h4 className={cx(base['sideTitle'])}>
              {tr('impact.cut', { rules: rulesText(d.moved + d.mayMove - d.nobody) })}
            </h4>
          )}
          {group('moved', cut ? 0 : d.moved - lost, rest.filter(sure))}
          {group(
            'may',
            cut ? 0 : d.mayMove - (d.nobody - lost),
            rest.filter((r) => !sure(r)),
          )}
        </>
      )}
      {d?.scope === 'readable' && <p className={cx(base['hint'])}>{tr('partial')}</p>}
    </div>
  );
}
