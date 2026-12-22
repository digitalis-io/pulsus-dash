import type { JSX } from 'react';
import { Link } from 'react-router';
import { ta } from '../../alerts/t';
import { isApiError } from '../../api/types';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import pages from '../pages.module.css';

/**
 * The rule page without its rule (#795): what most links of alert messages lead to once a rule is
 * gone. A deleted rule and one that the reader may not see give the same text, so the page tells
 * nobody that a rule exists (T16-036); any other failure can be tried again.
 */
export function RuleUnavailable({
  error,
  retry,
}: {
  readonly error: unknown;
  readonly retry: () => void;
}): JSX.Element {
  const { tenant } = useShellRoute();
  const { search } = useTimeContext();
  const out = isApiError(error, 'notFound') || isApiError(error, 'scopeDenied');
  return (
    <EmptyState title={ta(out ? 'alerts.editor.notFound' : 'alerts.editor.loadFailed')}>
      {out && <p className={cx(pages['muted'])}>{ta('alerts.editor.notFoundBody')}</p>}
      {!out && <Button onPress={retry}>{ta('alerts.rules.retry')}</Button>}
      <p>
        <Link
          to={{ pathname: `/t/${tenant}/alerts/rules`, search: contextSearchString(search) }}
          className={cx(pages['link'])}
        >
          {ta('alerts.editor.allRules')}
        </Link>
      </p>
    </EmptyState>
  );
}
