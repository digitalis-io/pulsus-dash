/**
 * What the Boards page shows (#877), in the address: `folder`, a folder's uid or `personal` (absent: the top
 * level of Shared), and `q`, what is searched for. Both are written only when set.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ROOT_FOLDER } from '../api/types';
import { contextSearchString, type ContextSearch, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

export interface BoardsParams {
  /** `ROOT_FOLDER`: the top level of Shared. */
  readonly folder: string;
  /** '': no search. */
  readonly q: string;
}

/** As long as the server takes. */
export const cutQuery = (text: string): string => Array.from(text.trim()).slice(0, 100).join('');

export function readBoardsParams(rest: readonly SearchParamPair[]): BoardsParams {
  const get = (k: string): string => rest.find(([key]) => key === k)?.[1] ?? '';
  return { folder: get('folder') || ROOT_FOLDER, q: cutQuery(get('q')) };
}

export function writeBoardsParams(
  rest: readonly SearchParamPair[],
  { folder, q }: BoardsParams,
): SearchParamPair[] {
  const out = rest.filter(([k]) => k !== 'folder' && k !== 'q');
  if (folder !== ROOT_FOLDER) out.push(['folder', folder]);
  if (q !== '') out.push(['q', q]);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** The search of a folder's address, with the time Context. */
export const folderSearch = (search: ContextSearch, folder: string): string =>
  contextSearchString(search, writeBoardsParams([], { folder, q: '' }));

/** Resolves once the address has it. */
export type SetBoardsParams = (
  p: Partial<BoardsParams>,
  o?: { readonly replace: boolean },
) => Promise<void>;

export function useBoardsParams(): {
  readonly params: BoardsParams;
  readonly set: SetBoardsParams;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const params = useMemo(() => readBoardsParams(rest), [rest]);
  const set = useCallback<SetBoardsParams>(
    async (p, o = { replace: false }) => {
      const next = writeBoardsParams(rest, { ...params, ...p });
      await navigate(pathname + contextSearchString(search, next), o);
    },
    [search, rest, params, navigate, pathname],
  );
  return useMemo(() => ({ params, set }), [params, set]);
}
