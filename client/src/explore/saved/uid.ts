import { newCreateKey } from '../../alerts/createKey';

/**
 * The uid of a query that is about to be saved. The page makes it, so that a save sent again after its answer was lost can't
 * make a second one.
 */
export const newUid = (): string => newCreateKey();
