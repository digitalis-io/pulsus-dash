/** The ways from a step to somewhere else, in one row: under the lanes and in the sheet of the step. */
import type { JSX } from 'react';
import { Focusable } from 'react-aria-components';
import { useNavigate } from 'react-router';
import { to } from '../../../i18n/messages.tracesOne';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Tooltip } from '../../../kit/Tooltip';
import type { Logs } from './useLogs';
import styles from './OnePage.module.css';

export function StepActions({ logs }: { readonly logs: Logs }): JSX.Element {
  const navigate = useNavigate();
  const label = to('moment.logs');
  if ('href' in logs)
    return (
      <Button
        className={cx(styles['small'])}
        onPress={() => {
          void navigate(logs.href);
        }}
      >
        {label}
      </Button>
    );
  return (
    <Tooltip label={logs.why} placement="bottom end" wide>
      <Focusable>
        {/* It stays reachable, so that its reason can be read. */}
        <span
          role="button"
          tabIndex={0}
          aria-disabled="true"
          aria-label={`${label}. ${logs.why}`}
          className={cx(styles['off'])}
        >
          {label}
        </span>
      </Focusable>
    </Tooltip>
  );
}
