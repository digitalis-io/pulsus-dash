import { queryOptions, type Query } from '@tanstack/react-query';
import type { Api } from '../api/Api';

/** The read of one rule: the rule page's, and the one that a link of an alert message starts. */
export const alertRuleQuery = (api: Api, uid: string) =>
  queryOptions({
    queryKey: ['alertRule', uid],
    queryFn: ({ signal }) => api.getAlertRule(uid, signal),
    retry: false,
    staleTime: Infinity,
  });

/** How long a failed read stands for the page that opens on it. */
const FRESH_FAILURE_MS = 30_000;

/**
 * `retryOnMount` of the rule page (#795): a link of an alert message has just read the rule, so its
 * failure is shown at once and not waited for twice. A later visit reads again.
 */
export const rereadOnMount = (q: Pick<Query, 'state'>): boolean =>
  Date.now() - q.state.errorUpdatedAt > FRESH_FAILURE_MS;
