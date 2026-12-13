/**
 * The managed badge (#672 §4.3, ALR-103, T11-019): who manages a rule from its source, on the
 * Rules room row, the editor's banner and the pin dialog. A Git-managed rule also offers Propose
 * change, which arrives with Git sync (M-UI6): a button that stays in the Tab order
 * (`aria-disabled`, never `disabled`), does nothing when pressed and is described by its tooltip,
 * shown while it is hovered or focused.
 */
import { useId, useState, type JSX, type KeyboardEvent, type MouseEvent } from 'react';
import type { ManagedLabel } from '../../alerts/managed';
import { ta } from '../../alerts/t';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import styles from './Alerts.module.css';

/** A press of Propose change: kept from the row, the form and every other handler. */
function inert(e: MouseEvent | KeyboardEvent): void {
  e.preventDefault();
  e.stopPropagation();
}

export function ManagedBadge({ label }: { readonly label: ManagedLabel }): JSX.Element {
  const tipId = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <span className={cx(styles['managedBadge'])} data-managed-badge="">
      <span className={cx(styles['managedChip'])}>
        <Icon name={label.propose ? 'git-branch' : 'lock'} />
        {label.text}
      </span>
      {label.propose && (
        <>
          <span className={cx(styles['managedSep'])} aria-hidden="true">
            {' · '}
          </span>
          <span className={cx(styles['proposeWrap'])}>
            <button
              type="button"
              className={cx(styles['propose'])}
              aria-disabled="true"
              aria-describedby={tipId}
              onClick={inert}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') inert(e);
              }}
              onKeyUp={(e) => {
                if (e.key === 'Enter' || e.key === ' ') inert(e);
              }}
              onPointerEnter={() => {
                setHovered(true);
              }}
              onPointerLeave={() => {
                setHovered(false);
              }}
              onFocus={() => {
                setFocused(true);
              }}
              onBlur={() => {
                setFocused(false);
              }}
            >
              {ta('alerts.managed.propose')}
            </button>
            <span
              role="tooltip"
              id={tipId}
              className={cx(styles['proposeTip'])}
              hidden={!(hovered || focused)}
            >
              {ta('alerts.managed.proposeLater')}
            </span>
          </span>
        </>
      )}
    </span>
  );
}
