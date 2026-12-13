import type { JSX } from 'react';

export interface ImportDialogProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onImported: (n: number) => void;
}

/** The Rules room's import dialog (#682 §4.5): stub. */
export function ImportDialog(_props: ImportDialogProps): JSX.Element | null {
  return null;
}
