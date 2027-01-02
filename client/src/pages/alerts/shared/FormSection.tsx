/** A section of a form, or of the page of one thing: its fields one below the other, on the ground that charts have. */
import type { JSX } from 'react';
import { cx } from '../../../kit/cx';
import { Section, type SectionProps } from '../../../kit/Section';
import styles from './Shared.module.css';

export function FormSection({
  children,
  ...section
}: Omit<SectionProps, 'isPadded' | 'isFilled'>): JSX.Element {
  return (
    <Section {...section} isPadded>
      {children != null && children !== false && (
        <div className={cx(styles['stack'])}>{children}</div>
      )}
    </Section>
  );
}
