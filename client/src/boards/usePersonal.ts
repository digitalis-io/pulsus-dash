/**
 * Whether a board is in Personal (#879, IA-029), from what the menu has read: the tree says it for every
 * board it lists, else the row in Recent or Starred does. Undefined: not known (yet).
 */
import { PERSONAL_FOLDER } from '../api/types';
import { useBoardTree, useRecent, useStarred } from '../shell/SidebarBoards';

export function usePersonal(tenant: string, uid: string, read: boolean): boolean | undefined {
  // `read`: ask for the tree here, where a collapsed menu doesn't.
  const tree = useBoardTree(tenant, read).data;
  const recent = useRecent(tenant, false).data;
  const starred = useStarred(tenant, false).data;
  let at = tree?.boards.find((b) => b.uid === uid)?.folder;
  if (at !== undefined) {
    const parents = new Map(tree?.folders.map((f) => [f.uid, f.parent]));
    // A folder is read once: folders in a ring are Shared's, as in the menu.
    for (let up = parents.get(at); up !== undefined; up = parents.get(at)) {
      parents.delete(at);
      at = up;
    }
    return at === PERSONAL_FOLDER;
  }
  const row = [...(recent?.items ?? []), ...(starred?.items ?? [])].find((b) => b.uid === uid);
  return row === undefined ? undefined : row.personal === true;
}
