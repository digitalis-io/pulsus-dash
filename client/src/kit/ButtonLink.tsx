/** A button that leads to another page: a link, so it opens in a new tab too. */
import type { JSX } from 'react';
import { Link, type LinkProps } from 'react-router';
import styles from './Button.module.css';
import type { ButtonVariant } from './Button';
import { cx } from './cx';

export function ButtonLink({
  variant = 'secondary',
  ...link
}: Omit<LinkProps, 'className' | 'style'> & { readonly variant?: ButtonVariant }): JSX.Element {
  return <Link {...link} className={cx(styles['button'], styles[variant], styles['link'])} />;
}
