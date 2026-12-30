import type { PromPreview } from '../../api/promBrowse';

export type SendPreviews = (
  names: readonly string[],
  signal: AbortSignal,
) => Promise<readonly PromPreview[]>;

export const BATCH = 12;
export const STILL_MS = 200;

export class Previews {
  readonly subscribe = (l: () => void) => () => {
    l();
  };
  look(_source: string, _about: string, _send: SendPreviews): void {
    /* Not yet. */
  }
  want(_who: string, _names: readonly string[]): void {
    /* Not yet. */
  }
  show(_visible: boolean): void {
    /* Not yet. */
  }
  get(_name: string): PromPreview | null {
    return null;
  }
}
