/** The pager's open rows (T26-007): stub. */
export interface RowOpen {
  readonly open: ReadonlySet<string>;
  readonly shown: ReadonlyMap<string, number>;
}

export class ExpandState {
  version = 0;
  openCount = 0;
  subscribe(_fn: (changed: readonly number[]) => void): () => void {
    return () => undefined;
  }
  rowOf(_ord: number): RowOpen | undefined {
    return undefined;
  }
  isOpen(_ord: number): boolean {
    return false;
  }
  setRow(_ord: number, _open: boolean): void {}
  toggleNode(_ord: number, _path: string): void {}
  showMore(_ord: number, _path: string): void {}
  retain(_from: number, _to: number): void {}
}

export function expandOf(_pager: object): ExpandState {
  return new ExpandState();
}
