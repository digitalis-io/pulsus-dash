import {
  Tooltip as AriaTooltip,
  TooltipTrigger,
  TooltipTriggerStateContext,
} from 'react-aria-components';
import { useRef, type ReactElement } from 'react';
import { motion, space } from '../styles/measures';
import styles from './Tooltip.module.css';
import { cx } from './cx';

export interface TooltipProps {
  label: string;
  /** Show the tooltip only when true (for example, only in the collapsed sidebar). */
  isEnabled?: boolean;
  /** Where it stands: to the right of the trigger, or below it, their ends in line. */
  placement?: 'end' | 'bottom end';
  /** For a text of a sentence or more: at most 320 px wide, on several lines. */
  wide?: boolean;
  children: ReactElement;
}

/** A label shown on hover and keyboard focus, to the right of the trigger unless `placement` says otherwise. */
export function Tooltip({
  label,
  isEnabled = true,
  placement = 'end',
  wide = false,
  children,
}: TooltipProps) {
  if (!isEnabled) return children;
  return (
    <TooltipTrigger delay={motion.standard} closeDelay={motion.fast}>
      {children}
      <AriaTooltip
        placement={placement}
        offset={space['2']}
        {...(wide ? { containerPadding: space['3'] } : {})}
        className={cx(styles['tooltip'], wide ? styles['wide'] : undefined)}
      >
        {label}
      </AriaTooltip>
    </TooltipTrigger>
  );
}

const OPEN = {
  isOpen: true,
  shouldSkipAnimation: false,
  open: () => undefined,
  close: () => undefined,
};

/** A label beside `anchor`, shown while it is rendered: for a list that times its own hints (#877).
 * `instant` leaves out the fade, for hints that follow the pointer from row to row. */
export function AnchoredTooltip({
  label,
  anchor,
  instant = false,
}: {
  label: string;
  anchor: Element;
  instant?: boolean;
}) {
  const ref = useRef<Element>(anchor);
  return (
    <TooltipTriggerStateContext value={OPEN}>
      <AriaTooltip
        triggerRef={ref}
        placement="end"
        offset={space['4']}
        className={cx(styles['tooltip'], styles['beside'], instant && styles['instant'])}
      >
        {label}
      </AriaTooltip>
    </TooltipTriggerStateContext>
  );
}
