/**
 * The loader of the decoder of log answers (`http/logs.ts`): one import at a time, kept once it is
 * in, forgotten when it failed so that the next use imports again.
 */
import { chunkLoader } from '../../app/chunkLoader';

export const logDecoder = chunkLoader(() => import('./logs'));
