import { queryOptions } from '@tanstack/react-query';
import type { Api } from '../api/Api';

/** The read of one rule: the rule page's, and the one that a link of an alert message starts. */
export const alertRuleQuery = (api: Api, uid: string) =>
  queryOptions({
    queryKey: ['alertRule', uid],
    queryFn: ({ signal }) => api.getAlertRule(uid, signal),
    retry: false,
    staleTime: Infinity,
  });
