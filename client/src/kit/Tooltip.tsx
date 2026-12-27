import {
  Tooltip as AriaTooltip,
  TooltipTrigger,
  TooltipTriggerStateContext,
} from 'react-aria-components';
import { useRef, type ReactElement } from 'react';
import { motion, space } from '../styles/tokens';
import styles from './Tooltip.module.css';
import { cx } from './cx';

export interface TooltipProps {
  label: string;
  /** Show the tooltip only when true (for example, only in the collapsed sidebar). */
  isEnabled?: boolean;
  children: ReactElement;
}

/** A label shown on hover and keyboard focus, to the right of the trigger. */
export function Tooltip({ label, isEnabled = true, children }: TooltipProps) {
  if (!isEnabled) return children;
  return (
    <TooltipTrigger delay={motion.standard} closeDelay={motion.fast}>
      {children}
      <AriaTooltip placement="end" offset={space['2']} className={cx(styles['tooltip'])}>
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

/** A label beside `anchor`, shown while it is rendered: for a list that times its own hints (#877). */
export function AnchoredTooltip({ label, anchor }: { label: string; anchor: Element }) {
  const ref = useRef<Element>(anchor);
  return (
    <TooltipTriggerStateContext value={OPEN}>
      <AriaTooltip
        triggerRef={ref}
        placement="end"
        offset={space['4']}
        className={cx(styles['tooltip'], styles['beside'])}
      >
        {label}
      </AriaTooltip>
    </TooltipTriggerStateContext>
  );
}
