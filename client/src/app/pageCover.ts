/**
 * An opaque sheet over the whole page (#60): what is beneath stays mounted, and can't be seen, focused or
 * clicked. It is in the browser's top layer, above every dialog, and marked for React Aria, whose open
 * dialogs otherwise hide what comes after them and take the focus back.
 */
import { t } from '../i18n/start';
import styles from './pageCover.module.css';
import { cx } from '../kit/cx';

export interface PageCover {
  readonly el: HTMLElement;
  /** The page is back, and the focus where it was. */
  lift(): void;
}

export function coverPage(): PageCover {
  const back = document.activeElement;
  const el = document.createElement('div');
  el.className = cx(styles['cover']);
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-label', t('session.over'));
  el.dataset['reactAriaTopLayer'] = 'true';
  el.dataset['pageCover'] = '';
  // The page's window keys aren't for what is typed here.
  for (const type of ['keydown', 'keyup', 'paste'] as const) {
    el.addEventListener(type, (e) => {
      e.stopPropagation();
    });
  }
  // The tab doesn't name what is beneath either.
  let title = document.title;
  const untitle = (): void => {
    if (document.title === t('app.name')) return;
    title = document.title;
    document.title = t('app.name');
  };
  untitle();
  const titles = new MutationObserver(untitle);
  titles.observe(document.head, { childList: true, characterData: true, subtree: true });
  const below = new Set<Element>();
  const hide = (): void => {
    for (const x of document.body.children) {
      if (x === el || x.hasAttribute('inert')) continue;
      x.setAttribute('inert', '');
      below.add(x);
    }
  };
  document.body.append(el);
  hide();
  const later = new MutationObserver(hide);
  later.observe(document.body, { childList: true });
  if (typeof el.showPopover === 'function') {
    el.popover = 'manual';
    el.showPopover();
  }
  return {
    el,
    lift() {
      later.disconnect();
      titles.disconnect();
      document.title = title;
      for (const x of below) x.removeAttribute('inert');
      el.remove();
      if (back instanceof HTMLElement && back.isConnected) back.focus();
    },
  };
}
