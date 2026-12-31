/** The notice before a silence ends (ALR-077): a one-off, a quarter of an hour before, while what it mutes still fires. */
import type { Silence } from '../../api/silences';
import { MIN } from './zoned';

export const SOON_MS = 15 * MIN;

export const isSoon = (s: Silence, now: number): boolean =>
  s.state === 'active' &&
  s.schedule?.repeat === undefined &&
  s.window !== undefined &&
  s.window.end - now < SOON_MS &&
  s.muting > 0;
