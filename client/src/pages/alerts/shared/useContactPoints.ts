/** The organisation's contact points, under the query key the rule editor uses too (#763 §4.1). */
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { ContactPointPage } from '../../../api/types';
import { useApi } from '../../../app/providers';

export const CONTACT_POINTS_KEY = ['contactPoints'] as const;

export function useContactPoints(): UseQueryResult<ContactPointPage> {
  const api = useApi();
  return useQuery({
    queryKey: CONTACT_POINTS_KEY,
    queryFn: ({ signal }) => api.listContactPoints(signal),
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
}
