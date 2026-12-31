/** The mark that says in the header that alerts are silenced: a chunk of its own, and a page without it goes on. */
import { chunkLoader } from '../app/chunkLoader';

export const silenceMarkLoader = chunkLoader(() =>
  import('../pages/alerts/silences/SilenceMark').then((m) => m.SilenceMark),
);
