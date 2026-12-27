/**
 * The sign-in page's entry (#60), `signin.html`: the server sends it at whatever address was asked for,
 * so after signing in a reload opens that address, its search and fragment too.
 */
import '../styles/tokens.css';
import '../styles/fonts.css';
import '../styles/global.css';
import { installMotion } from '../theme/motion';
import { applyPlatform } from '../theme/platform';
import {
  applyTheme,
  prefersLightNow,
  readThemePref,
  resolveTheme,
  safeStorage,
} from '../theme/theme';
import { sessionChannel } from './channel';
import { signInFrame } from './frame';

applyTheme(resolveTheme(readThemePref(safeStorage()), prefersLightNow()));
installMotion();
applyPlatform(document.documentElement, navigator);

const reload = (): void => {
  location.reload();
};
// Signed in, in another tab: this one opens too.
const channel = sessionChannel((user) => {
  if (user !== null) reload();
});
const frame = signInFrame(document.body, {
  onSignedIn: (user) => {
    channel.tell(user);
    reload();
  },
  onOff: reload,
});
frame.focus();

// Back from the application by the browser's memory: somebody may be signed in by now.
addEventListener('pageshow', (e) => {
  if (e.persisted) reload();
});

/** The application's first files, named by the build, so that they are there once the form is sent. */
const preload = (): void => {
  const files = document.querySelector<HTMLMetaElement>('meta[name="pulsus-app"]')?.content;
  for (const href of files?.split(' ') ?? []) {
    const link = document.createElement('link');
    link.rel = href.endsWith('.js') ? 'modulepreload' : 'preload';
    if (link.rel === 'preload') link.as = 'style';
    link.crossOrigin = '';
    link.href = href;
    document.head.append(link);
  }
};
if (typeof requestIdleCallback === 'function') requestIdleCallback(preload, { timeout: 2000 });
else setTimeout(preload, 200);
