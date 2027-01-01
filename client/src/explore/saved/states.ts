import { isLater } from '../../state/savedParam';

/** Changes that are remembered, over all queries: far more than a visit makes. */
const MOST = 500;

/**
 * What one's own changes have made of the states of saved queries (T09-022): `<uid>.<etag>` and the etag after it. Of many the
 * oldest is forgotten: then a change is refused that could have been made, and nothing is written over.
 */
export class States {
  readonly #after = new Map<string, string>();

  /** A change of `uid` that was sent with the state `sent` has made `got` of it. */
  became(uid: string, sent: string, got: string): void {
    if (sent === got) return;
    // An answer that comes late doesn't take back what a later one said.
    const known = this.#after.get(`${uid}.${sent}`);
    if (known !== undefined && isLater(known, got)) return;
    this.#after.set(`${uid}.${sent}`, got);
    for (const oldest of this.#after.keys()) {
      if (this.#after.size <= MOST) break;
      this.#after.delete(oldest);
    }
  }

  /** The state that one's own changes have made of `etag`, as far as it is known. */
  latest(uid: string, etag: string): string {
    let at = etag;
    let next: string | undefined = etag;
    while (next !== undefined) {
      at = next;
      next = this.#after.get(`${uid}.${at}`);
    }
    return at;
  }
}
