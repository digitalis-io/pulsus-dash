/** The words around a scene of boxes, loaded with it (`tb`). */
import { fill } from './t';

export const boxMessages = {
  flat: '2D',
  stand: '3D',
  refused: 'This is more than 3D can show: {why}',
} as const;

export function tb(
  id: keyof typeof boxMessages,
  values?: Readonly<Record<string, string>>,
): string {
  return fill(boxMessages[id], values);
}
