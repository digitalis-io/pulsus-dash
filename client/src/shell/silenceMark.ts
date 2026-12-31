/** The mark that says in the header that alerts are silenced: a chunk of its own. A page goes on without it, and says so. */
import { chunkLoader } from '../app/chunkLoader';

export const silenceMarkLoader = chunkLoader(() =>
  import('../pages/alerts/silences/SilenceMark').then((m) => m.SilenceMark),
);
