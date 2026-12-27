/**
 * A group's opening and closing (#877): it is in the page while open and until it has closed. The
 * style sheet draws the motion of `phase`; with `animate` false, or reduced motion, there is none.
 */
import { useEffect, useState } from 'react';
import { motion } from '../../styles/tokens';
import { reducedMotion } from '../../theme/motion';

export type UnfoldPhase = 'opening' | 'closing' | 'still';

export function useUnfold(
  open: boolean,
  animate: boolean,
): { readonly inPage: boolean; readonly phase: UnfoldPhase } {
  const [was, setWas] = useState(open);
  const [phase, setPhase] = useState<UnfoldPhase>('still');
  if (open !== was) {
    setWas(open);
    setPhase(!animate || reducedMotion() ? 'still' : open ? 'opening' : 'closing');
  }
  useEffect(() => {
    if (phase === 'still') return undefined;
    const id = window.setTimeout(() => {
      setPhase('still');
    }, motion.slide);
    return () => {
      window.clearTimeout(id);
    };
  }, [phase]);
  return { inPage: open || phase === 'closing', phase };
}
