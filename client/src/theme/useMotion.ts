/** The Motion preference as React state (VL-016 as amended): the user menu's Motion section. */
import { useSyncExternalStore } from 'react';
import { motionPref, setMotionPref, subscribeMotion, type MotionPref } from './motion';

export function useMotion(): { pref: MotionPref; setPref: (p: MotionPref) => void } {
  const pref = useSyncExternalStore(subscribeMotion, motionPref);
  return { pref, setPref: setMotionPref };
}
