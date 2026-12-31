/** A picture that can stand up (ADR-0100). */
import type { ReactNode } from 'react';
import type { BoxesSpec, BoxFrame } from '../engine/boxes';

export interface BoxSceneProps {
  readonly spec: BoxesSpec;
  readonly frame: BoxFrame;
  /** The caller's 2D picture; it fills the same place. */
  readonly flat: ReactNode;
  /** The switch or `T` asks for the other pose. */
  readonly onPose: (pose: BoxesSpec['pose']) => void;
  /** The box under the pointer, with the pointer's place in the scene, CSS px. */
  readonly onHover?: (id: number | null, at: { readonly x: number; readonly y: number }) => void;
  readonly onSelect?: (id: number | null) => void;
  /** The engine put a picture on the canvas. */
  readonly onDrawn?: () => void;
  /** The id of what says the same in words. */
  readonly describedBy?: string;
}

export function BoxScene({ spec, flat }: BoxSceneProps) {
  return (
    <div role="group" aria-label={spec.title} data-box-scene="flat">
      {flat}
    </div>
  );
}
