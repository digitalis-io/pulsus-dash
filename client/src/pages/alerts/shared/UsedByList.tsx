/** The routes and rules that use a contact point (#763 §4.7, ALR-063); rules link to their editor. */
import { useState, type JSX } from 'react';
import { Link } from 'react-router';
import type { ContactPointUsedBy } from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import styles from './Shared.module.css';

export const routesText = (n: number): string =>
  n === 1 ? tc('contacts.routes.one') : tc('contacts.routes.many', { n });
export const rulesText = (n: number): string =>
  n === 1 ? tc('contacts.rules.one') : tc('contacts.rules.many', { n });

export function UsedByList(p: {
  readonly usedBy: ContactPointUsedBy;
  /** The rules shown before Show all. */
  readonly limit: number;
  readonly tenant: string;
  /** The time Context, kept on the rules' links. */
  readonly search: string;
}): JSX.Element {
  const [all, setAll] = useState(false);
  const { routes, rules, rulesTotal, scope } = p.usedBy;
  const shown = all ? rules : rules.slice(0, p.limit);
  return (
    <div className={cx(styles['usedBy'])}>
      <h3 className={cx(styles['usedByTitle'])}>{routesText(routes.length)}</h3>
      <ul className={cx(styles['usedByList'])}>
        {routes.map((r) => (
          <li key={r.routeId}>
            {r.name !== ''
              ? r.name
              : tc(r.path.length <= 1 ? 'contacts.usedBy.root' : 'contacts.usedBy.unnamed')}
          </li>
        ))}
      </ul>
      {rules.length > 0 && (
        <>
          <h3 className={cx(styles['usedByTitle'])}>{rulesText(rulesTotal)}</h3>
          <ul className={cx(styles['usedByList'])}>
            {shown.map((r) => (
              <li key={r.uid}>
                <Link
                  to={{ pathname: `/t/${p.tenant}/alerts/rules/${r.uid}`, search: p.search }}
                  className={cx(styles['link'])}
                >
                  {r.title}
                </Link>
                {r.basis === 'possible' && (
                  <span className={cx(styles['muted'])}> {tc('contacts.usedBy.possible')}</span>
                )}
              </li>
            ))}
          </ul>
          {shown.length < rules.length && (
            <Button
              variant="ghost"
              className={cx(styles['more'])}
              onPress={() => {
                setAll(true);
              }}
            >
              {tc('contacts.usedBy.showAll', { n: rules.length })}
            </Button>
          )}
        </>
      )}
      {scope === 'readable' && (
        <p className={cx(styles['muted'])}>{tc('contacts.usedBy.partial')}</p>
      )}
    </div>
  );
}
