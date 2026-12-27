/** The newest import of a board with its report (#888; `GET /boards/{uid}/import`), or null when it has none. */
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../app/providers';
import { ApiError } from '../api/types';
import type { ImportReport } from '../import/report';

export interface BoardImport {
  /** The board's version that the import wrote. */
  readonly version: number;
  /** The file's name. */
  readonly name: string;
  readonly created_at: string;
  readonly report: ImportReport;
}

export function useBoardImport(uid: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: ['boardImport', uid],
    queryFn: async ({ signal }): Promise<BoardImport | null> => {
      const at = `${location.origin}/api/dash/v1/boards/${uid}/import`;
      const r = await api.raw(new Request(at, { signal }));
      if (r.status === 404) return null;
      if (r.status !== 200) throw new ApiError('unknown', `status ${String(r.status)}`);
      return (await r.json()) as BoardImport;
    },
    enabled,
  });
}
