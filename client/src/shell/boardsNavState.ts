/**
 * What the menu remembers of the board tree (#877): whether Boards is open, the folders the user
 * opened, and how many rows it showed, so the menu can keep their space until they are in. In
 * `localStorage`, guarded as the sidebar's state; a first visit has Boards open and folders closed.
 */
export const TREE_KEY = 'pulsus-dash.boardTree';

export interface TreeMemory {
  readonly open: boolean;
  readonly folders: readonly string[];
  /** Null: never shown here. */
  readonly rows: number | null;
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
    rows: typeof v?.rows === 'number' && v.rows >= 0 ? v.rows : null,
  };
}

export function writeTreeMemory(storage: Storage | null, change: Partial<TreeMemory>): void {
  try {
    storage?.setItem(TREE_KEY, JSON.stringify({ ...readTreeMemory(storage), ...change }));
  } catch {
    // Storage unavailable: the state lives for this page only.
  }
}
