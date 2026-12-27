/** A user's tile and role, as the Users page and its dialogs draw them (#60). The hue says the role, never a state. */
import type { JSX } from 'react';
import type { User } from '../../api/users';
import type { Role } from '../../api/types';
import { cx } from '../../kit/cx';
import { initials } from '../../shell/UserMenu';
import { roleName } from './usersModel';
import styles from './Users.module.css';

export function Tile({ user }: { readonly user: User }): JSX.Element {
  return (
    <span className={cx(styles['tile'])} data-role={user.role} aria-hidden="true">
      {initials(user.name)}
    </span>
  );
}

export function RoleTag({ role }: { readonly role: Role }): JSX.Element {
  return (
    <span className={cx(styles['roleTag'])} data-role={role}>
      {roleName(role)}
    </span>
  );
}
