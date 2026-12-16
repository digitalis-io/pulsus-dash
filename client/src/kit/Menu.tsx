import {
  Menu as AriaMenu,
  MenuItem as AriaMenuItem,
  MenuSection as AriaMenuSection,
  Header,
  Text,
  type MenuItemProps as AriaMenuItemProps,
  type MenuProps as AriaMenuProps,
  type MenuSectionProps as AriaMenuSectionProps,
} from 'react-aria-components';
import type { ReactNode } from 'react';
import { Icon } from './Icon';
import styles from './Menu.module.css';
import { cx } from './cx';

export function Menu<T extends object>({
  className,
  ...props
}: Omit<AriaMenuProps<T>, 'className'> & { className?: string }) {
  return <AriaMenu {...props} className={cx(styles['menu'], className)} />;
}

export interface MenuItemProps<T> extends Omit<AriaMenuItemProps<T>, 'className' | 'children'> {
  children: ReactNode;
  icon?: ReactNode;
  /** The item's description for assistive technology only (its `aria-describedby`); a section's
   *  `note` shows it once. */
  description?: string;
}

/** A menu item; in a selectable menu or section it shows a check when selected. */
export function MenuItem<T extends object>({
  children,
  icon,
  description,
  ...props
}: MenuItemProps<T>) {
  const textValue = props.textValue ?? (typeof children === 'string' ? children : undefined);
  return (
    <AriaMenuItem
      {...props}
      {...(textValue === undefined ? {} : { textValue })}
      className={cx(styles['item'])}
    >
      {({ isSelected, selectionMode }) => (
        <>
          {selectionMode !== 'none' && (
            <span className={cx(styles['check'])}>{isSelected && <Icon name="check" />}</span>
          )}
          {icon}
          <span className={cx(styles['label'])}>{children}</span>
          {description !== undefined && (
            <Text slot="description" className={cx(styles['srOnly'])}>
              {description}
            </Text>
          )}
        </>
      )}
    </AriaMenuItem>
  );
}

export function MenuSection<T extends object>({
  title,
  note,
  children,
  ...props
}: Omit<AriaMenuSectionProps<T>, 'className' | 'children'> & {
  title?: string;
  /** A muted line under the title (why the items are disabled); hidden from assistive technology,
   *  which reads each item's `description`. */
  note?: string;
  children: ReactNode;
}) {
  return (
    <AriaMenuSection {...props} className={cx(styles['section'])}>
      {title !== undefined && (
        <Header className={cx(styles['header'])}>
          {title}
          {note !== undefined && (
            <span className={cx(styles['note'])} aria-hidden="true">
              {note}
            </span>
          )}
        </Header>
      )}
      {children}
    </AriaMenuSection>
  );
}
