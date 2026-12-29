/**
 * Admin › Users (#60): the people who can sign in, the service accounts of programs, and everybody's access tokens. `?view=` says which.
 * Everything it offers the server checks again.
 */
import type { JSX } from 'react';
import { tk } from '../../i18n/messages.tokens';
import { tu } from '../../i18n/messages.users';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { usePageTitle } from '../../shell/PageTitle';
import { USERS_VIEWS, useUsersView } from '../../state/useUsersView';
import pages from '../pages.module.css';
import { AccountsView } from './AccountsView';
import { PeopleView } from './PeopleView';
import { TokensView } from './TokensView';
import styles from './Users.module.css';

const VIEW = { people: PeopleView, accounts: AccountsView, tokens: TokensView } as const;

export function UsersPage(): JSX.Element {
  usePageTitle(tu('users.title'));
  const [view, setView] = useUsersView();
  const View = VIEW[view];
  return (
    <div className={cx(pages['page'], styles['page'])}>
      {/* The switch stays where it is while the views load, and keeps the focus. */}
      <div className={cx(styles['views'])}>
        <SegmentedControl
          label={tk('view.label')}
          options={USERS_VIEWS.map((id) => ({ id, label: tk(`view.${id}`) }))}
          value={view}
          onChange={setView}
        />
        <View />
      </div>
    </div>
  );
}
