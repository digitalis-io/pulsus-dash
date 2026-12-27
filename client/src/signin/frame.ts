/** The page around the sign-in card: the scene, the product's name, the card. */
import { cx } from '../kit/cx';
import { signInCard, type CardOptions } from './card';
import { startScene } from './scene';
import styles from './signin.module.css';
import { text } from './text';

export interface Frame {
  focus(): void;
  destroy(): void;
}

export function signInFrame(root: HTMLElement, o: CardOptions): Frame {
  const page = document.createElement('div');
  page.className = cx(styles['page']);
  const canvas = document.createElement('canvas');
  canvas.className = cx(styles['scene']);
  canvas.setAttribute('aria-hidden', 'true');
  const brand = document.createElement('p');
  brand.className = cx(styles['brand']);
  brand.textContent = text.product;
  page.append(canvas, brand);
  root.append(page);
  const scene = startScene(canvas);
  const card = signInCard({
    ...o,
    onTyping: () => {
      scene.hold();
    },
  });
  // Over an open page there is a main beneath already.
  const main = document.createElement(root === document.body ? 'main' : 'div');
  main.className = cx(styles['main']);
  main.append(card.el);
  page.append(main);
  return {
    focus: card.focus,
    destroy() {
      scene.destroy();
      card.destroy();
      page.remove();
    },
  };
}
