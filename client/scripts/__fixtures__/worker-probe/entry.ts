// moduleGraph test probe (review r1): the main bundle is clean; the worker it starts is not.
// `unused.ts` is used only behind a constant that folds to false and renders no code (#752): no
// chunk of the graph lists it.
import { Unused } from './unused.ts';

document.body.addEventListener('click', () => {
  new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
});
if (import.meta.env.MODE === 'never') document.title = new Unused().name;
