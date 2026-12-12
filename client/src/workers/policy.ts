/** Stub (#450 tests first): the `pulsus-app-workers` policy is not created yet. */
import type { AppWorkerName } from './urls';

export function spawnAppWorker(name: AppWorkerName): Worker {
  throw new Error(`not implemented: ${name}`);
}
