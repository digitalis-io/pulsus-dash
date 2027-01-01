/**
 * The folders that one dialog makes again (SRF-092), at most one in each place. Each has a uid of the dialog's own, so a second
 * try, and what is said of them in the end, are about these and no others. They are never moved.
 */
import { isUnanswered } from '../../api/boardHistory';
import type { Api } from '../../api/Api';
import { isUidTaken } from '../../api/savedQueries';
import { isApiError } from '../../api/types';
import { newUid } from '../../explore/saved/uid';
import { buildModel, placeText, type ParentNode, type TreeModel } from '../../shell/tree/model';
import { td } from './deletedText';

interface Made {
  readonly uid: string;
  readonly title: string;
  /** The place. */
  readonly to: ParentNode;
  /** False: no answer came, so it may be there or not. */
  isMade: boolean;
  /** No answer came when the board was to go into it. */
  mayHold: boolean;
}

/** The folder made isn't where it was made; the message is for the dialog. */
export class MovedAway extends Error {}

export class MadeFolders {
  /** By the uid of the place. */
  readonly #all = new Map<string, Made>();
  /** Those that aren't used any more, and are told of. */
  #aside: Made[] = [];
  readonly #api: Api;
  readonly #tenant: string;

  constructor(api: Api, tenant: string) {
    this.#api = api;
    this.#tenant = tenant;
  }

  async #read(): Promise<TreeModel & { readonly isCut: boolean }> {
    const tree = await this.#api.getBoardTree(this.#tenant);
    return { ...buildModel(tree), isCut: tree.truncated };
  }

  /** The uid of the one in `place`, which is made if it isn't yet. `MovedAway`: somebody moved it from there. */
  async make(title: string, place: ParentNode): Promise<string> {
    const was = this.#all.get(place.uid);
    if (was?.isMade === true) return this.#again(was, place);
    const f = was ?? { uid: newUid(), title, to: place, isMade: false, mayHold: false };
    this.#all.set(place.uid, f);
    try {
      await this.#api.createFolder(this.#tenant, title, place.uid, f.uid);
    } catch (e) {
      // Its own uid is in use: it was made before, and the answer was lost.
      if (isUidTaken(e)) {
        f.isMade = true;
        return this.#again(f, place);
      }
      // The server looks at the uid before the name: that the name is taken means that this one isn't there.
      const isNot =
        isApiError(e, 'invalid') && e.fields.some((x) => x.messageKey === 'folders.title.taken');
      if (isNot || (was === undefined && !isUnanswered(e))) this.#all.delete(place.uid);
      throw e;
    }
    f.isMade = true;
    return f.uid;
  }

  /** One that was made before, if it is still where it was made. */
  async #again(f: Made, place: ParentNode): Promise<string> {
    // Without the tree it is taken as it is: the answer says where the board came back to.
    const tree = await this.#read().catch(() => null);
    if (tree === null) return f.uid;
    const now = tree.folders.get(f.uid);
    if (now === undefined) {
      // Somebody deleted it.
      this.#all.delete(place.uid);
      return this.make(f.title, place);
    }
    if (now.parent.uid === f.to.uid) return f.uid;
    this.setAside(f.uid);
    throw new MovedAway(
      td('made.away', { folder: f.title, to: f.to.title, now: placeText(now.parent) }),
    );
  }

  #of(uid: string): Made | undefined {
    return [...this.#all.values(), ...this.#aside].find((f) => f.uid === uid);
  }

  /** It isn't there any more, or has the board. */
  forget(uid: string): void {
    this.setAside(uid);
    this.#aside = this.#aside.filter((f) => f.uid !== uid);
  }

  /** It is there, but not for its place: the next try there makes another. */
  setAside(uid: string): void {
    for (const [place, f] of this.#all)
      if (f.uid === uid) {
        this.#all.delete(place);
        this.#aside.push(f);
      }
  }

  mayHold(uid: string): void {
    const f = this.#of(uid);
    if (f !== undefined) f.mayHold = true;
  }

  /** The board is in `folder`, so in none of the others. */
  isIn(folder: string): void {
    this.forget(folder);
    for (const f of [...this.#all.values(), ...this.#aside]) f.mayHold = false;
  }

  /** What to say of those that are left without the board, as they are now; '' for none. Each is told once. */
  async left(board: string): Promise<string> {
    const all = [...this.#aside, ...this.#all.values()];
    this.#all.clear();
    this.#aside = [];
    if (all.length === 0) return '';
    const tree = await this.#read().catch(() => null);
    return all
      .flatMap((f) => {
        const now = tree?.folders.get(f.uid);
        // Somebody deleted it.
        if (f.isMade && tree !== null && now === undefined) return [];
        const how =
          !f.isMade && now === undefined
            ? 'made.maybe'
            : f.mayHold
              ? 'made.holds'
              : now !== undefined && now.parent.uid !== f.to.uid
                ? 'made.moved'
                : now?.items.length === 0 && tree?.isCut === false
                  ? 'made.empty'
                  : 'made.in';
        const at = now === undefined ? '' : placeText(now.parent);
        return [td(how, { folder: f.title, to: f.to.title, title: board, now: at })];
      })
      .join('. ');
  }
}
