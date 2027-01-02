/** The routes (#764 §4.2): what each takes, where it sends, how many rules, and its menu. */
import { Fragment, type JSX, type ReactNode } from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { PolicyRoute, RoutingDestinations } from '../../../api/types';
import { tc } from '../../../alerts/contacts/t';
import { effectiveIn, type Effective } from '../../../alerts/routing/form';
import { matchersText, numberOf, onePer, whyText, type Point } from '../../../alerts/routing/text';
import { tr } from '../../../alerts/routing/t';
import { cx } from '../../../kit/cx';
import { IconButton } from '../../../kit/IconButton';
import { Menu, MenuItem } from '../../../kit/Menu';
import { panelCard } from '../../../kit/panelCard';
import { Popover } from '../../../kit/Popover';
import { StateEncoding } from '../../../theme/stateEncoding';
import base from '../contacts/Contacts.module.css';
import { KindIcon } from '../shared/KindIcon';
import { rulesText } from '../shared/UsedByList';
import styles from './Routing.module.css';

export type Verb = 'edit' | 'inside' | 'up' | 'down' | 'delete';

/** What every row needs of the page. */
export interface ListProps {
  /** The user's role can look at routes, not change them (#60). */
  readonly fixed: boolean;
  /** The answer's routes: the rules at each. */
  readonly counts: RoutingDestinations['routes'];
  readonly point: (receiver: string | null) => Point;
  /** The route being changed (`replace`: by its form) and its panel; the other rows only show. */
  readonly pending: string | null;
  readonly replace: boolean;
  readonly panel: ReactNode;
  /** Try it's path: whether each route it reached took the alert; null while it has no answer. */
  readonly lit: ReadonlyMap<string, boolean> | null;
  readonly onVerb: (verb: Verb, id: string, at: readonly number[]) => void;
}

/** A route that is not saved yet has no id. */
export const NEW = 'new';

/** "12 rules, maybe 3 more" */
export function countText(d: RoutingDestinations['routes'][number] | undefined): string {
  if (d === undefined) return '';
  if (d.possible === 0) return rulesText(d.certain);
  if (d.certain === 0) return tr('maybeOnly', { rules: rulesText(d.possible) });
  return `${rulesText(d.certain)}, ${tr('maybe', { n: d.possible })}`;
}

export function Nobody(p: {
  readonly why: Point['why'];
  readonly name?: string | undefined;
  readonly owner?: boolean;
}): JSX.Element | null {
  if (p.why === undefined) return null;
  const { className, glyph } = StateEncoding.degraded;
  return (
    <span className={cx(styles['nobody'], className)} data-nobody={p.why}>
      <span aria-hidden="true">{glyph}</span>
      {tr(p.owner === true ? 'nobody.owner' : 'nobody', {
        why: whyText(p.why, p.name),
      })}
    </span>
  );
}

/** A panel: its head, then where alerts go from here. */
export function RouteCard(p: {
  readonly id: string;
  readonly to: Point;
  readonly owner: boolean;
  /** Whether Try it's alert came this way; absent without an answer. */
  readonly lit?: boolean | undefined;
  /** How alerts are sent from here. */
  readonly how: readonly string[];
  readonly children?: ReactNode;
}): JSX.Element {
  const { name, kind, why } = p.to;
  return (
    <div className={cx(panelCard, styles['row'])} data-route={p.id} data-lit={p.lit}>
      {p.children}
      <div className={cx(styles['target'])}>
        <span aria-hidden="true">→</span>
        <KindIcon kind={kind} small off={why !== undefined} />
        <strong>{p.owner ? tr('owner', { name }) : name}</strong>
        <span className={cx(base['hint'])}>{p.how.join(' · ')}</span>
        <Nobody why={why} name={name} owner={p.owner} />
      </div>
    </div>
  );
}

export function RouteList(p: {
  readonly list: ListProps;
  readonly routes: readonly PolicyRoute[];
  readonly at: readonly number[];
  readonly above: Effective;
}): JSX.Element {
  const { list, routes } = p;
  const blocked = list.pending !== null;
  return (
    <ol
      className={cx(styles['routes'], p.at.length > 0 && styles['inside'])}
      {...(p.at.length === 0 ? { 'aria-label': tr('routes') } : {})}
    >
      {routes.map((r, i) => {
        const id = r.id ?? NEW;
        const at = [...p.at, i];
        const n = numberOf(at);
        const e = effectiveIn(p.above, r);
        const mine = list.pending === id;
        const verb = (v: Verb) => () => {
          list.onVerb(v, id, at);
        };
        return (
          // One key while its form is open: a new route gets its id under it, and the focus stays.
          <li key={mine && list.replace ? NEW : id}>
            {!(mine && list.replace) && (
              <RouteCard
                id={id}
                to={list.point(e.receiver)}
                owner={e.ownerOfOrigin}
                lit={list.lit ? list.lit.get(id) === true : undefined}
                how={[onePer(e.groupBy), ...(r.continue === true ? [tr('continues')] : [])]}
              >
                <span className={cx(base['meta'])}>{n}</span>
                <button
                  type="button"
                  className={cx(styles['open'])}
                  // All that it shows, as who speaks to the page says what they see.
                  aria-label={tr('route', {
                    n,
                    what: [r.name, matchersText(r.matchers)].filter(Boolean).join(', '),
                  })}
                  disabled={blocked || list.fixed}
                  onClick={verb('edit')}
                >
                  {r.name && (
                    <>
                      <strong>{r.name}</strong>{' '}
                    </>
                  )}
                  {(r.matchers?.length ? r.matchers : [undefined]).map((m, j) => (
                    <Fragment key={j}>
                      {j > 0 && ' '}
                      <code className={cx(base['chip'])}>{matchersText(m && [m])}</code>
                    </Fragment>
                  ))}
                </button>
                <span className={cx(base['meta'])}>
                  {countText(list.counts.find((x) => x.routeId === id))}
                </span>
                {!list.fixed && (
                  <MenuTrigger>
                    <IconButton
                      icon="ellipsis"
                      isDisabled={blocked}
                      aria-label={tr('actions', { n })}
                    />
                    <Popover placement="bottom end">
                      <Menu
                        disabledKeys={[
                          ...(i === 0 ? ['up'] : []),
                          ...(i === routes.length - 1 ? ['down'] : []),
                        ]}
                      >
                        {(['edit', 'inside', 'up', 'down', 'delete'] as const).map((v) => (
                          <MenuItem key={v} id={v} onAction={verb(v)}>
                            {v === 'delete' ? tc('contacts.editor.delete') : tr(v)}
                          </MenuItem>
                        ))}
                      </Menu>
                    </Popover>
                  </MenuTrigger>
                )}
              </RouteCard>
            )}
            {mine && list.panel}
            {(r.routes?.length ?? 0) > 0 && (
              <RouteList list={list} routes={r.routes ?? []} at={at} above={e} />
            )}
          </li>
        );
      })}
    </ol>
  );
}
