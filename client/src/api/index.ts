import type { Api } from './Api';
import { HttpApi } from './HttpApi';
import type { SessionGate } from './sessionGate';
import { StubApi } from './StubApi';

export type { Api } from './Api';
export { HttpApi } from './HttpApi';
export { StubApi, type StubBoard, type StubSeed } from './StubApi';
export * from './types';

/**
 * The build's API. The test is on the build-time constant itself (#752), so the `http` build folds
 * it and tree-shakes the StubApi and its fixtures out of the production bundle.
 */
export function createApi(gate: SessionGate): Api {
  return import.meta.env.VITE_API_MODE === 'http' ? new HttpApi(undefined, gate) : new StubApi();
}
