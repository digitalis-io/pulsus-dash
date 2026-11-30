/** Motion preference (stub: tests first). */
export type MotionPref = 'system' | 'full' | 'reduced';
export type ResolvedMotion = 'full' | 'reduced';

export const MOTION_KEY = 'pulsus-dash.motion';
export const MOTION_PREFS: readonly MotionPref[] = ['system', 'full', 'reduced'];

export function readMotionPref(_storage: Storage | null): MotionPref {
  return 'full';
}

export function writeMotionPref(_storage: Storage | null, _p: MotionPref): void {
  // stub
}

export function resolveMotion(_p: MotionPref, _systemReduces: boolean): ResolvedMotion {
  return 'full';
}

export function applyMotion(
  _r: ResolvedMotion,
  _root: HTMLElement = document.documentElement,
): void {
  // stub
}

export function motionPref(): MotionPref {
  return 'system';
}

export function setMotionPref(_p: MotionPref): void {
  // stub
}

export function subscribeMotion(_cb: () => void): () => void {
  return () => undefined;
}

export function reducedMotion(_media?: (query: string) => boolean): boolean {
  return false;
}

export function installMotion(_root: HTMLElement = document.documentElement): () => void {
  return () => undefined;
}
