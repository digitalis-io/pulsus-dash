/** The board tree as the server has it now, for a decision that an older one must not make (#879). */
import { useQueryClient } from '@tanstack/react-query';
import { useApi } from '../../app/providers';
import { buildModel, type TreeModel } from './model';

export function useFreshModel(
  tenant: string,
): () => Promise<{ readonly model: TreeModel; readonly truncated: boolean }> {
  const api = useApi();
  const queryClient = useQueryClient();
  return async () => {
    const tree = await queryClient.query({
      queryKey: ['boardTree', tenant],
      queryFn: ({ signal }) => api.getBoardTree(tenant, signal),
      staleTime: 0,
    });
    return { model: buildModel(tree), truncated: tree.truncated };
  };
}
