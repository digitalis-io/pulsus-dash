/** Metrics, logs and traces beside each other, in the header in place of the page's title (SRF-093). The time goes along. */
import { useEffect, useRef, type JSX } from 'react';
import { Link } from 'react-router';
import { preloadRoute } from '../../../app/routeModules';
import { tw } from '../../../i18n/messages.queryFrame';
import { cx } from '../../../kit/cx';
import { Icon } from '../../../kit/Icon';
import { InTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString } from '../../../state/contextSearch';
import { useTimeContext } from '../../../state/useTimeContext';
import styles from './frame.module.css';

const PAGES = [
  { id: 'metrics', path: 'promql', icon: 'chart-line' },
  { id: 'logs', path: 'logql', icon: 'scroll-text' },
  { id: 'traces', path: 'traceql', icon: 'list-tree' },
] as const;

export type QueryPage = (typeof PAGES)[number]['id'];

/** A link of the switch was followed: the next page has a switch of its own, which takes the focus over. */
let isFollowed = false;

export function PageSwitch(p: { readonly page: QueryPage }): JSX.Element {
  return (
    <InTitle>
      <Pages {...p} />
    </InTitle>
  );
}

function Pages({ page }: { readonly page: QueryPage }): JSX.Element {
  const { tenant } = useShellRoute();
  const { search } = useTimeContext();
  const here = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (isFollowed && document.activeElement === document.body) here.current?.focus();
    isFollowed = false;
  }, []);
  return (
    <nav className={cx(styles['switch'])} aria-label={tw('switch')}>
      {PAGES.map(({ id, path, icon }) => (
        <Link
          key={id}
          ref={id === page ? here : undefined}
          to={{ pathname: `/t/${tenant}/query/${path}`, search: contextSearchString(search) }}
          // The menu's entry is the one that is the page.
          aria-current={id === page ? 'true' : undefined}
          onPointerEnter={() => {
            preloadRoute(id);
          }}
          onFocus={() => {
            preloadRoute(id);
          }}
          onClick={() => {
            isFollowed = id !== page;
          }}
        >
          <Icon name={icon} />
          <b>{tw(`switch.${id}`)}</b> <small>{tw(`lang.${id}`)}</small>
        </Link>
      ))}
    </nav>
  );
}
