/** The words around a scene of boxes, loaded with it (`tb`). */
import { fill } from './t';

export const boxMessages = {
  flat: '2D',
  stand: '3D',
  many: 'This is more than 3D can show: more than {what}',
  wrong: '3D can’t show this: {what}',
  empty: 'There is nothing to show in 3D',
} as const;

export function tb(
  id: keyof typeof boxMessages,
  values?: Readonly<Record<string, string>>,
): string {
  return fill(boxMessages[id], values);
}
