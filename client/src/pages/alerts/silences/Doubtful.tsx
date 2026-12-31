/** In the forms: that nobody knows what is silenced now, or since when what they show is old (ALR-077). */
import type { JSX } from 'react';
import { doubtOf, type useSilences } from '../../../alerts/silences/reads';
import { useAhead } from '../../../alerts/silences/serverClock';
import { ts } from '../../../alerts/silences/t';
import { momentText } from '../../../alerts/silences/words';
import { cx } from '../../../kit/cx';
import styles from './Form.module.css';

export function Doubtful(p: {
  readonly read: ReturnType<typeof useSilences>;
  readonly now: number;
  readonly zone: string;
}): JSX.Element | null {
  const ahead = useAhead();
  const doubt = doubtOf(p.read);
  if (doubt === null) return null;
  return (
    <p className={cx(styles['doubt'])} role="status" data-silences-doubt="">
      {doubt.kind === 'unknown'
        ? ts('mark.unknown.why')
        : ts('mark.old.why', { time: momentText(doubt.at - ahead, p.now, p.zone) })}
    </p>
  );
}
