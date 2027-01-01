/** What one's own changes have made of the states of saved queries (T09-022): `<uid>.<etag>` and the etag after it. */
export class States {
  readonly #after = new Map<string, string>();

  /** A change of `uid` that was sent with the state `sent` has made `got` of it. */
  became(uid: string, sent: string, got: string): void {
    if (sent !== got) this.#after.set(`${uid}.${sent}`, got);
  }

  /** The state that one's own changes have made of `etag`, as far as it is known. */
  latest(uid: string, etag: string): string {
    let at = etag;
    for (let next: string | undefined = at; next !== undefined; ) {
      at = next;
      next = this.#after.get(`${uid}.${at}`);
    }
    return at;
  }
}
