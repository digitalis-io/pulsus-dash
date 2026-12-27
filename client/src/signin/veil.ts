/**
 * The sign-in card over an open page whose session has ended (#60). The page beneath stays as it is, with
 * its unsaved changes; what it has asked the server for waits in `api/sessionGate.ts`.
 */
import type { SessionEnd } from '../api/sessionGate';
import { signInFrame, type Frame } from './frame';
import { say, text } from './text';

export interface VeilOptions {
  /** Whose page it is. `local`: everybody's, from before sign-in was turned on. `null`: nobody's yet. */
  readonly page: 'local' | { readonly name: string; readonly email: string } | null;
  readonly why: SessionEnd;
  readonly onSignedIn: (user: string) => void;
  /** Sign-in is off: on as the local user. */
  readonly onOff: () => void;
  /** To another account; the changes on the page are lost. */
  readonly onLeave: () => void;
}

export function signInVeil(root: HTMLElement, o: VeilOptions): Frame {
  const { page, why, onSignedIn, onOff, onLeave } = o;
  if (page === null) return signInFrame(root, { onSignedIn, onOff });
  if (page === 'local') {
    return signInFrame(root, {
      title: text.onTitle,
      intro: text.on,
      offIntro: text.offKept,
      onSignedIn,
      onOff,
    });
  }
  const changed = why === 'user_changed';
  return signInFrame(root, {
    title: changed ? text.changedTitle : text.outTitle,
    intro: changed ? text.changed : text.out,
    email: page.email,
    offIntro: text.offKept,
    other: { loses: say(text.discard, { name: page.name }), go: onLeave },
    onSignedIn,
    onOff,
  });
}
