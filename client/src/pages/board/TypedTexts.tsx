/**
 * Which text a new rule watches, for each text variable of the panel's queries (#888 D5; ALR-098). Shared by the
 * panel's alert window and the promote dialog.
 */
import type { JSX } from 'react';
import { typedSentence, type TypedText } from '../../alerts/typedText';
import { cx } from '../../kit/cx';
import styles from './AlertAuthoring.module.css';

export function TypedTexts({ texts }: { readonly texts: readonly TypedText[] }): JSX.Element {
  return (
    <>
      {texts.map((x) => (
        <p key={x.name} className={cx(styles['message'])} data-typed-text={x.name}>
          {typedSentence(x)}
        </p>
      ))}
    </>
  );
}
