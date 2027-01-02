/**
 * What the menu remembers of the board tree (#877): whether Boards is open, the folders the user
 * opened, the areas they opened or closed (#879), how many rows it showed, so the menu can keep their space until they are in, and the height the user gave it. In
 * `localStorage`, guarded as the sidebar's state; a first visit has Boards open and folders closed.
 */
export const TREE_KEY = 'pulsus-dash.boardTree';

export interface TreeMemory {
  readonly open: boolean;
  readonly folders: readonly string[];
  /** Open or closed, by the area's key, `a:root` or `a:personal`; without one, as it is by default. */
  readonly areas: Readonly<Record<string, boolean>>;
  /** Null: never shown here. */
  readonly rows: number | null;
  /** The height the person gave the tree, in px (`BoardsHeight`); null: the usual one. */
  readonly height: number | null;
}

/** Blocked or broken storage reads as nothing: the first visit's state. */
function readRecord(storage: Storage | null): Partial<Record<keyof TreeMemory, unknown>> | null {
  try {
    return JSON.parse(storage?.getItem(TREE_KEY) ?? 'null') as ReturnType<typeof readRecord>;
  } catch {
    return null;
  }
}

export function readTreeMemory(storage: Storage | null): TreeMemory {
  const v = readRecord(storage);
  const folders: unknown[] = Array.isArray(v?.folders) ? v.folders : [];
  return {
    open: v?.open !== false,
    folders: folders.filter((x) => typeof x === 'string'),
    areas: Object.fromEntries(
      Object.entries(v?.areas ?? {}).filter(
        (e): e is [string, boolean] => typeof e[1] === 'boolean',
      ),
    ),
    rows: typeof v?.rows === 'number' && v.rows >= 0 ? v.rows : null,
    height: typeof v?.height === 'number' && v.height > 0 ? v.height : null,
  };
}

export function writeTreeMemory(storage: Storage | null, change: Partial<TreeMemory>): void {
  try {
    storage?.setItem(TREE_KEY, JSON.stringify({ ...readTreeMemory(storage), ...change }));
  } catch {
    // Storage unavailable: the state lives for this page only.
  }
}
