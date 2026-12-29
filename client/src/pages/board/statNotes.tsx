/** Stub. */
import { createContext, useRef, type JSX, type RefObject } from 'react';
import type { Coverage } from '../../data/frames';

export const StatNoteContext = createContext<object | null>(null);
export const useStatNote = (): object => useRef({}).current;
export const useSmallStack = (): [RefObject<HTMLDivElement | null>, boolean] => [useRef(null), false];
export function StatNotes(_: { coverage: Coverage; baselineFailed: boolean; small: boolean }): JSX.Element | null {
  return null;
}
export function StatNote(_: { store: object; title: string }): JSX.Element | null {
  return null;
}
