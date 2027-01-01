/**
 * The folders that one dialog makes again (SRF-092), at most one in each place. Each has a uid of the dialog's own, so a second
 * try, and what is said of them in the end, are about these and no others. They are never moved.
 */
import { isUnanswered } from '../../api/boardHistory';
import type { Api } from '../../api/Api';
import { isUidTaken } from '../../api/savedQueries';
import { isApiError } from '../../api/types';
import { newUid } from '../../explore/saved/uid';
import type { ParentNode } from '../../shell/tree/model';
import { td } from './deletedText';

interface Made {
  readonly uid: string;
  readonly title: string;
  /** The title of the place. */
  readonly to: string;
  /** False: no answer came, so it may be there or not. */
  isMade: boolean;
  /** No answer came when the board was to go into it. */
  mayHold: boolean;
}

export class MadeFolders {
  /** By the uid of the place. */
  readonly #all = new Map<string, Made>();
  readonly #api: Api;
  readonly #tenant: string;

  constructor(api: Api, tenant: string) {
    this.#api = api;
    this.#tenant = tenant;
  }

  /** The uid of the one in `place`, which is made if it isn't yet. */
  async make(title: string, place: ParentNode): Promise<string> {
    const was = this.#all.get(place.uid);
    if (was?.isMade === true) return was.uid;
    const f = was ?? { uid: newUid(), title, to: place.title, isMade: false, mayHold: false };
    this.#all.set(place.uid, f);
    try {
      await this.#api.createFolder(this.#tenant, title, place.uid, f.uid);
    } catch (e) {
      // Its own uid is in use: it was made before, and the answer was lost.
      if (!isUidTaken(e)) {
        // The server looks at the uid before the name: that the name is taken means that this one isn't there.
        const isNot =
          isApiError(e, 'invalid') && e.fields.some((x) => x.messageKey === 'folders.title.taken');
        if (isNot || (was === undefined && !isUnanswered(e))) this.#all.delete(place.uid);
        throw e;
      }
    }
    f.isMade = true;
    return f.uid;
  }

  #of(uid: string): [string, Made] | undefined {
    return [...this.#all].find(([, f]) => f.uid === uid);
  }

  /** It can't be used any more: the next try makes another. */
  forget(uid: string): void {
    const at = this.#of(uid);
    if (at !== undefined) this.#all.delete(at[0]);
  }

  mayHold(uid: string): void {
    const at = this.#of(uid);
    if (at !== undefined) at[1].mayHold = true;
  }

  /** The board is in `folder`, so in none of the others. */
  isIn(folder: string): void {
    this.forget(folder);
    for (const f of this.#all.values()) f.mayHold = false;
  }

  /** What to say of those that are left without the board, as they are now; '' for none. Each is told once. */
  async left(board: string): Promise<string> {
    const all = [...this.#all.values()];
    this.#all.clear();
    if (all.length === 0) return '';
    const tree = await this.#api.getBoardTree(this.#tenant).catch(() => null);
    return all
      .flatMap((f) => {
        const isThere = tree?.folders.some((x) => x.uid === f.uid) === true;
        // Somebody deleted it.
        if (f.isMade && tree !== null && !isThere) return [];
        const isUsed =
          tree?.boards.some((b) => b.folder === f.uid) === true ||
          tree?.folders.some((x) => x.parent === f.uid) === true;
        const isEmpty = tree !== null && !tree.truncated && !isUsed;
        const how =
          !f.isMade && !isThere
            ? 'made.maybe'
            : f.mayHold
              ? 'made.holds'
              : isEmpty
                ? 'made.empty'
                : 'made.in';
        return [td(how, { folder: f.title, to: f.to, title: board })];
      })
      .join('. ');
  }
}
